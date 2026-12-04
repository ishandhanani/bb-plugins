package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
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
	cr     creds
	region string
}

type ObjectInfo struct {
	Key          string
	Size         int64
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
	return &Bucket{s3: cl, name: c.Bucket, prefix: strings.Trim(c.Prefix, "/"), cr: cr, region: c.Region}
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
	out, err := b.s3.GetObject(ctx, &s3.GetObjectInput{Bucket: &b.name, Key: aws.String(b.key(rel))})
	if err != nil {
		return nil, "", classify(err)
	}
	return out.Body, aws.ToString(out.ETag), nil
}

// GetRange fetches the inclusive byte range [start, end] of rel.
func (b *Bucket) GetRange(ctx context.Context, rel string, start, end int64) ([]byte, error) {
	rng := fmt.Sprintf("bytes=%d-%d", start, end)
	out, err := b.s3.GetObject(ctx, &s3.GetObjectInput{
		Bucket: &b.name,
		Key:    aws.String(b.key(rel)),
		Range:  aws.String(rng),
	})
	if err != nil {
		return nil, classify(err)
	}
	defer out.Body.Close()
	return io.ReadAll(out.Body)
}

func (b *Bucket) GetJSON(ctx context.Context, rel string, v any) (etag string, err error) {
	r, etag, err := b.Open(ctx, rel)
	if err != nil {
		return "", err
	}
	defer r.Close()
	return etag, json.NewDecoder(r).Decode(v)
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
	return b.Put(ctx, rel, strings.NewReader(string(j)), int64(len(j)), ifMatch, create)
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
			out = append(out, ObjectInfo{Key: k, Size: aws.ToInt64(o.Size), LastModified: aws.ToTime(o.LastModified)})
		}
	}
	return out, nil
}

// List returns keys under rel, relative to our prefix.
func (b *Bucket) List(ctx context.Context, rel string) ([]string, error) {
	objs, err := b.ListObjects(ctx, rel)
	if err != nil {
		return nil, err
	}
	keys := make([]string, len(objs))
	for i, o := range objs {
		keys[i] = o.Key
	}
	return keys, nil
}

func (b *Bucket) DeletePrefix(ctx context.Context, rel string) error {
	keys, err := b.List(ctx, path.Clean(rel)+"/")
	if err != nil {
		return err
	}
	for _, k := range keys {
		if err := b.Delete(ctx, k); err != nil && !errors.Is(err, errNotFound) {
			return err
		}
	}
	return nil
}
