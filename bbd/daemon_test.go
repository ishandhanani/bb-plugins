package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// newTestBox is one fake box on the shared bucket: its own HOME and state
// dir, a seeded bb.db, and a stub systemctl that remembers in bb.state
// whether "bb-app" runs and reports the bb-app version in bbapp/package.json.
func newTestBox(t *testing.T, b *Bucket, host string) *Daemon {
	t.Helper()
	home := t.TempDir()
	seedBBDB(t, home)
	mustWrite(t, filepath.Join(home, "bbapp", "package.json"), `{"name":"bb-app","version":"0.46.1"}`)
	stub := filepath.Join(home, "systemctl")
	mustWrite(t, stub, fmt.Sprintf(`#!/bin/sh
shift # --user
case "$1" in
  cat) printf '[Service]\nExecStart=/usr/bin/node %[1]s/bbapp/dist/bb-app.js\n' ;;
  start) echo active >%[1]s/bb.state ;;
  stop) echo inactive >%[1]s/bb.state ;;
  is-active) [ "$(cat %[1]s/bb.state 2>/dev/null)" = active ] ;;
esac
`, home))
	if err := os.Chmod(stub, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &Config{
		Home: home, Host: host, State: filepath.Join(home, "state"),
		Systemctl: stub, Unit: "bb-app.service",
		Renew: 20 * time.Millisecond, Poll: 20 * time.Millisecond, UploadEvery: time.Millisecond,
		TakeWait: 5 * time.Second, Stale: time.Minute,
	}
	takePoll = 10 * time.Millisecond
	return newDaemon(cfg, b, slog.Default())
}

// initOwner runs `init` on d and loads the lease it wrote, as the first owner
// tick would.
func initOwner(t *testing.T, d *Daemon) {
	t.Helper()
	ctx := context.Background()
	if err := d.Init(ctx); err != nil {
		t.Fatal(err)
	}
	var err error
	if d.lease, d.etag, err = d.getLease(ctx); err != nil {
		t.Fatal(err)
	}
	d.owned = true
}

func manifestETag(t *testing.T, ms *memS3) string {
	t.Helper()
	ms.mu.Lock()
	defer ms.mu.Unlock()
	return ms.objs["bbd/"+manifestKey].etag
}

// The pack PUT is one request that can outlast BBD_STALE. The lease must be
// renewed while it is in flight, or a waiting `take` reads the owner as dead.
func TestLeaseRenewedDuringSlowPackPut(t *testing.T) {
	b, ms := newTestBucket(t)
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "new.txt"), "something to upload")

	var inPack atomic.Bool
	var renewals atomic.Int32
	ms.onPut = func(key string) (int, bool) {
		switch {
		case strings.HasPrefix(key, "bbd/packs/"):
			inPack.Store(true)
			time.Sleep(10 * a.cfg.Renew)
			inPack.Store(false)
		case key == "bbd/"+leaseKey && inPack.Load():
			renewals.Add(1)
		}
		return 0, true
	}
	if err := a.uploadPass(context.Background(), actOwn); err != nil {
		t.Fatal(err)
	}
	if n := renewals.Load(); n < 3 {
		t.Fatalf("lease renewed %d times during the pack PUT, want several", n)
	}
}

// When the lease moves during a pass, the old owner must stop and must not
// write the manifest: the new owner restored the one that is there.
func TestUploadPassStopsWhenLeaseMoves(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "new.txt"), "something to upload")
	before := manifestETag(t, ms)

	ms.onPut = func(key string) (int, bool) {
		if strings.HasPrefix(key, "bbd/packs/") {
			// A forced take from box b lands while the pack is uploading.
			taken := &Lease{Owner: "b", Epoch: 2, State: stateHeld, RenewedAt: time.Now().UTC()}
			if _, err := b.PutJSON(ctx, leaseKey, taken, "", false); err != nil {
				t.Error(err)
			}
			time.Sleep(10 * a.cfg.Renew)
		}
		return 0, true
	}
	if err := a.uploadPass(ctx, actOwn); !errors.Is(err, errStop) {
		t.Fatalf("uploadPass = %v, want errStop", err)
	}
	if after := manifestETag(t, ms); after != before {
		t.Fatalf("the old owner wrote the manifest after losing the lease (%s -> %s)", before, after)
	}
}

// A lease request that stalls must not hold the tick: the owner could neither
// renew nor see a takeover for as long as TCP takes to give up.
func TestLeaseCallsHaveADeadline(t *testing.T) {
	b, ms := newTestBucket(t)
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	defer func(d time.Duration) { leaseTimeout = d }(leaseTimeout)
	leaseTimeout = 50 * time.Millisecond

	ms.onPut = func(key string) (int, bool) {
		if key == "bbd/"+leaseKey {
			time.Sleep(500 * time.Millisecond)
		}
		return 0, true
	}
	start := time.Now()
	if err := a.renew(context.Background()); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("renew against a stalled bucket = %v, want a deadline error", err)
	}
	if d := time.Since(start); d > 300*time.Millisecond {
		t.Fatalf("renew blocked for %s", d)
	}
}

// Every lease write is a compare-and-swap. With no ETag to match it would be
// a plain overwrite of whatever another box wrote.
func TestLeaseWriteNeedsETag(t *testing.T) {
	b, ms := newTestBucket(t)
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	before := ms.putReqs
	stolen := *a.lease
	stolen.Owner = "b"
	if _, err := a.putLease(context.Background(), &stolen, "", false); err == nil {
		t.Fatal("unconditional lease write was accepted")
	}
	if ms.putReqs != before {
		t.Fatal("unconditional lease write reached the bucket")
	}
}

// A take that stops waiting for any reason must take its request back. If it
// stays in the lease, the owner stops bb-app and releases to a box that has
// already left, and bb is down on both.
func TestTakeWithdrawsRequestWhenInterrupted(t *testing.T) {
	b, _ := newTestBucket(t)
	a := newTestBox(t, b, "a")
	initOwner(t, a) // a holds the lease and never answers
	bx := newTestBox(t, b, "b")

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if err := bx.Take(ctx, false); err == nil {
		t.Fatal("take succeeded against an owner that never released")
	}
	l, _, err := a.getLease(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if l.TakeoverBy != "" {
		t.Fatalf("takeover request by %q left in the lease", l.TakeoverBy)
	}
	if l.Owner != "a" || l.Epoch != 1 || l.State != stateHeld {
		t.Fatalf("lease changed: %+v", l)
	}
}
