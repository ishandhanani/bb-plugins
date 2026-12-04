package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsmiddleware "github.com/aws/aws-sdk-go-v2/aws/middleware"
	"github.com/aws/aws-sdk-go-v2/aws/retry"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"
)

var (
	errNotFound     = errors.New("not found")
	errPrecondition = errors.New("precondition failed")
)

type creds struct{ keyID, secret, endpoint string }

// loadCreds reads R2 credentials from 1Password at startup. They live only
// in memory and in the SDK clients; nothing here logs them.
func loadCreds(c *Config) (creds, error) {
	// Tests (and anyone without op) can pass them straight in.
	if id, sec, ep := os.Getenv("BBD_S3_ACCESS_KEY_ID"), os.Getenv("BBD_S3_SECRET_ACCESS_KEY"), os.Getenv("BBD_S3_ENDPOINT"); id != "" && sec != "" && ep != "" {
		return creds{id, sec, ep}, nil
	}
	tok, err := os.ReadFile(c.OpTokenFile)
	if err != nil {
		return creds{}, fmt.Errorf("op token: %w", err)
	}
	env := append(os.Environ(), "OP_SERVICE_ACCOUNT_TOKEN="+strings.TrimSpace(string(tok)))
	read := func(field string) (string, error) {
		ref := c.OpItem + "/" + field
		cmd := exec.Command(c.Op, "read", "--no-newline", ref)
		cmd.Env = env
		out, err := cmd.Output()
		if err != nil {
			// op's stderr names the ref, never the value.
			var ee *exec.ExitError
			if errors.As(err, &ee) {
				return "", fmt.Errorf("op read %s: %s", ref, strings.TrimSpace(string(ee.Stderr)))
			}
			return "", fmt.Errorf("op read %s: %w", ref, err)
		}
		return strings.TrimSpace(string(out)), nil
	}
	var cr creds
	if cr.keyID, err = read(c.OpFieldKeyID); err != nil {
		return cr, err
	}
	if cr.secret, err = read(c.OpFieldSecret); err != nil {
		return cr, err
	}
	if cr.endpoint, err = read(c.OpFieldEndpoint); err != nil {
		return cr, err
	}
	return cr, nil
}

// Bucket is our small S3/R2 view for the lease, manifest, and immutable packs.
type Bucket struct {
	s3     *s3.Client
	name   string
	prefix string
}

type ObjectInfo struct {
	Key          string
	LastModified time.Time
}

// responseHeaderTimeout is how long the bucket may take to answer once a
// request is fully sent. The SDK's default client has no such limit, so a
// connection that stalls there would block the caller until TCP gives up.
const responseHeaderTimeout = time.Minute

func newBucket(c *Config, cr creds) *Bucket {
	cfg := aws.Config{
		Region:      c.Region,
		Credentials: credentials.NewStaticCredentialsProvider(cr.keyID, cr.secret, ""),
		Retryer:     func() aws.Retryer { return retry.NewStandard() },
		HTTPClient: awshttp.NewBuildableClient().WithTransportOptions(func(tr *http.Transport) {
			tr.ResponseHeaderTimeout = responseHeaderTimeout
		}),
	}
	cl := s3.NewFromConfig(cfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(cr.endpoint)
		o.UsePathStyle = true
		// R2 and most S3 stand-ins reject the SDK's default aws-chunked
		// checksums; Litestream turns them off for the same reason.
		o.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
		o.ResponseChecksumValidation = aws.ResponseChecksumValidationWhenRequired
	})
	return &Bucket{s3: cl, name: c.Bucket, prefix: strings.Trim(c.Prefix, "/")}
}

func (b *Bucket) key(rel string) string {
	if b.prefix == "" {
		return rel
	}
	return b.prefix + "/" + rel
}

func classify(err error) error {
	if err == nil {
		return nil
	}
	var re interface{ HTTPStatusCode() int }
	if errors.As(err, &re) {
		switch re.HTTPStatusCode() {
		case http.StatusNotFound:
			return fmt.Errorf("%w: %v", errNotFound, err)
		case http.StatusPreconditionFailed, http.StatusConflict:
			// R2 answers a lost If-None-Match race with 409 on some paths.
			return fmt.Errorf("%w: %v", errPrecondition, err)
		}
	}
	var ae smithy.APIError
	if errors.As(err, &ae) {
		switch ae.ErrorCode() {
		case "NoSuchKey", "NotFound":
			return fmt.Errorf("%w: %v", errNotFound, err)
		case "PreconditionFailed", "ConditionalRequestConflict":
			return fmt.Errorf("%w: %v", errPrecondition, err)
		}
	}
	return err
}

func (b *Bucket) Open(ctx context.Context, rel string) (io.ReadCloser, string, error) {
	r, etag, _, err := b.open(ctx, rel)
	return r, etag, err
}

// open also returns the object's age by the bucket's own clock: the Date of
// the response minus the object's Last-Modified. It is -1 when the bucket
// did not send both.
func (b *Bucket) open(ctx context.Context, rel string) (r io.ReadCloser, etag string, age time.Duration, err error) {
	out, body, err := b.get(ctx, &s3.GetObjectInput{Bucket: &b.name, Key: aws.String(b.key(rel))})
	if err != nil {
		return nil, "", 0, err
	}
	age = -1
	if now, ok := awsmiddleware.GetServerTime(out.ResultMetadata); ok && out.LastModified != nil {
		age = max(now.Sub(*out.LastModified), 0)
	}
	return body, aws.ToString(out.ETag), age, nil
}

// GetRange fetches the inclusive byte range [start, end] of rel.
func (b *Bucket) GetRange(ctx context.Context, rel string, start, end int64) ([]byte, error) {
	_, body, err := b.get(ctx, &s3.GetObjectInput{
		Bucket: &b.name,
		Key:    aws.String(b.key(rel)),
		Range:  aws.String(fmt.Sprintf("bytes=%d-%d", start, end)),
	})
	if err != nil {
		return nil, err
	}
	defer body.Close()
	return io.ReadAll(body)
}

// stallTimeout is how long a response body may go without a byte. The
// client's header timeout ends when the response begins, and the calls here
// run on contexts with no deadline. A body that stopped arriving on a
// connection that stayed open would block its reader for good: a take with
// bb-app already stopped on both boxes, or a daemon that keeps renewing its
// lease and never uploads again.
var stallTimeout = time.Minute

var errStalled = errors.New("the bucket stopped sending")

// get is GetObject with a body that fails when it stalls. A body of any
// length is fine as long as it keeps arriving.
func (b *Bucket) get(ctx context.Context, in *s3.GetObjectInput) (*s3.GetObjectOutput, io.ReadCloser, error) {
	ctx, cancel := context.WithCancelCause(ctx)
	out, err := b.s3.GetObject(ctx, in)
	if err != nil {
		cancel(nil)
		return nil, nil, classify(err)
	}
	body := &stallBody{ReadCloser: out.Body, ctx: ctx, cancel: cancel}
	body.timer = time.AfterFunc(stallTimeout, func() { cancel(errStalled) })
	return out, body, nil
}

type stallBody struct {
	io.ReadCloser
	ctx    context.Context
	cancel context.CancelCauseFunc
	timer  *time.Timer
}

func (s *stallBody) Read(p []byte) (int, error) {
	n, err := s.ReadCloser.Read(p)
	if n > 0 {
		s.timer.Reset(stallTimeout)
	}
	if err != nil && errors.Is(context.Cause(s.ctx), errStalled) {
		err = fmt.Errorf("%w for %s", errStalled, stallTimeout)
	}
	return n, err
}

func (s *stallBody) Close() error {
	s.timer.Stop()
	s.cancel(nil)
	return s.ReadCloser.Close()
}

func (b *Bucket) GetJSON(ctx context.Context, rel string, v any) (etag string, err error) {
	etag, _, err = b.GetJSONAge(ctx, rel, v)
	return etag, err
}

// GetJSONAge is GetJSON plus the object's age as open reports it.
func (b *Bucket) GetJSONAge(ctx context.Context, rel string, v any) (etag string, age time.Duration, err error) {
	r, etag, age, err := b.open(ctx, rel)
	if err != nil {
		return "", 0, err
	}
	defer r.Close()
	return etag, age, json.NewDecoder(r).Decode(v)
}

// Put uploads body. ifMatch makes it a compare-and-swap on that ETag;
// create makes it fail if the object exists. Either failure is errPrecondition.
func (b *Bucket) Put(ctx context.Context, rel string, body io.ReadSeeker, size int64, ifMatch string, create bool) (string, error) {
	in := &s3.PutObjectInput{Bucket: &b.name, Key: aws.String(b.key(rel)), Body: body, ContentLength: aws.Int64(size)}
	if ifMatch != "" {
		in.IfMatch = aws.String(ifMatch)
	}
	if create {
		in.IfNoneMatch = aws.String("*")
	}
	out, err := b.s3.PutObject(ctx, in)
	if err != nil {
		return "", classify(err)
	}
	return aws.ToString(out.ETag), nil
}

func (b *Bucket) PutJSON(ctx context.Context, rel string, v any, ifMatch string, create bool) (string, error) {
	j, _ := json.MarshalIndent(v, "", " ")
	return b.Put(ctx, rel, bytes.NewReader(j), int64(len(j)), ifMatch, create)
}

func (b *Bucket) Delete(ctx context.Context, rel string) error {
	_, err := b.s3.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &b.name, Key: aws.String(b.key(rel))})
	return classify(err)
}

// ListObjects returns object metadata under rel, with keys relative to our prefix.
func (b *Bucket) ListObjects(ctx context.Context, rel string) ([]ObjectInfo, error) {
	var out []ObjectInfo
	p := s3.NewListObjectsV2Paginator(b.s3, &s3.ListObjectsV2Input{Bucket: &b.name, Prefix: aws.String(b.key(rel))})
	for p.HasMorePages() {
		page, err := p.NextPage(ctx)
		if err != nil {
			return nil, classify(err)
		}
		for _, o := range page.Contents {
			k := aws.ToString(o.Key)
			if b.prefix != "" {
				k = strings.TrimPrefix(k, b.prefix+"/")
			}
			out = append(out, ObjectInfo{Key: k, LastModified: aws.ToTime(o.LastModified)})
		}
	}
	return out, nil
}
