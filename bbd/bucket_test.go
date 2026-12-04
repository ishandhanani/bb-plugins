package main

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
)

// TestBucketConditional checks that the store really enforces If-Match and
// If-None-Match; the lease is only safe if it does. It runs against the
// endpoint in BBD_S3_* (the e2e script points it at MinIO).
func TestBucketConditional(t *testing.T) {
	if os.Getenv("BBD_S3_ENDPOINT") == "" {
		t.Skip("BBD_S3_ENDPOINT not set")
	}
	cfg := loadConfig()
	cfg.Prefix = "conditional-test"
	cr, err := loadCreds(cfg)
	if err != nil {
		t.Fatal(err)
	}
	b := newBucket(cfg, cr)
	ctx := context.Background()
	b.Delete(ctx, "x")
	put := func(body, ifMatch string, create bool) (string, error) {
		return b.Put(ctx, "x", strings.NewReader(body), int64(len(body)), ifMatch, create)
	}
	e1, err := put("1", "", true)
	if err != nil {
		t.Fatal("create:", err)
	}
	if _, err := put("2", "", true); !errors.Is(err, errPrecondition) {
		t.Fatal("second create must fail with precondition, got", err)
	}
	e2, err := put("2", e1, false)
	if err != nil {
		t.Fatal("update with current etag:", err)
	}
	if _, err := put("3", e1, false); !errors.Is(err, errPrecondition) {
		t.Fatal("update with stale etag must fail with precondition, got", err)
	}
	if _, err := put("3", e2, false); err != nil {
		t.Fatal("update with fresh etag:", err)
	}
	if _, _, _, err := b.open(ctx, "missing"); !errors.Is(err, errNotFound) {
		t.Fatal("missing key must be errNotFound, got", err)
	}
	b.Delete(ctx, "x")
}
