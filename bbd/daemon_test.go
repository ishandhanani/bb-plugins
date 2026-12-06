package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// newTestBox is one fake box on the shared bucket: its own HOME and state
// dir, a seeded bb.db, and a stub systemctl that remembers in bb.state
// whether "bb-app" runs and reports the bb-app version in bbapp/package.json.
// An executable on-stop in the home runs at the end of every stop, one named
// on-is-active before is-active answers, and every start adds a line to
// bb.starts there.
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
  start) echo active >%[1]s/bb.state; echo start >>%[1]s/bb.starts ;;
  stop) echo inactive >%[1]s/bb.state; [ ! -x %[1]s/on-stop ] || %[1]s/on-stop ;;
  is-active) [ ! -x %[1]s/on-is-active ] || %[1]s/on-is-active; [ "$(cat %[1]s/bb.state 2>/dev/null)" = active ] ;;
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
	d := newDaemon(cfg, b, slog.Default())
	t.Cleanup(d.disarmFence) // or it fires into a home that is gone
	return d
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
	if err := a.uploadPass(context.Background()); err != nil {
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
	if err := a.uploadPass(ctx); !errors.Is(err, errStop) {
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

func setBBVersion(t *testing.T, d *Daemon, v string) {
	t.Helper()
	mustWrite(t, filepath.Join(d.cfg.Home, "bbapp", "package.json"), `{"name":"bb-app","version":"`+v+`"}`)
	time.Sleep(2 * d.cfg.UploadEvery) // let the cached reading expire
}

// runTicks drives d the way Run does until ctx ends.
func runTicks(ctx context.Context, d *Daemon) {
	for ctx.Err() == nil {
		wait := d.tick(ctx)
		select {
		case <-ctx.Done():
		case <-time.After(min(wait, d.cfg.Renew)):
		}
	}
}

func bbState(d *Daemon) string {
	b, _ := os.ReadFile(filepath.Join(d.cfg.Home, "bb.state"))
	return strings.TrimSpace(string(b))
}

// The lease must name the bb-app version the owner runs now. When it kept
// the version from the start of the tenure, an upgrade of both boxes made
// every take fail for good, and an upgrade of the owner alone let an old
// bb-app start on a bb.db the new one had migrated.
func TestLeaseFollowsOwnerBBVersion(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	bx := newTestBox(t, b, "b")

	// The owner upgrades; the other box has not yet.
	setBBVersion(t, a, "0.47.0")
	if err := a.renew(ctx); err != nil {
		t.Fatal(err)
	}
	if l, _, _ := a.getLease(ctx); l.BBVersion != "0.47.0" {
		t.Fatalf("lease says bb %s after the owner upgraded to 0.47.0", l.BBVersion)
	}
	if err := bx.Take(ctx, false); err == nil || !strings.Contains(err.Error(), "version differs") {
		t.Fatalf("take with an older bb-app = %v, want a version refusal", err)
	}

	// Both upgraded: the handoff goes through.
	setBBVersion(t, bx, "0.47.0")
	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "note.txt"), "from a")
	done := make(chan struct{})
	go func() { defer close(done); runTicks(ctx, a) }()
	if err := bx.Take(ctx, false); err != nil {
		t.Fatalf("take after both boxes upgraded: %v", err)
	}
	stop()
	<-done
	l, _, err := bx.getLease(context.Background())
	if err != nil || l.Owner != "b" || l.Epoch != 2 || l.BBVersion != "0.47.0" {
		t.Fatalf("lease after take: %+v (%v)", l, err)
	}
	if got, _ := os.ReadFile(filepath.Join(bx.cfg.Home, ".bb", "note.txt")); string(got) != "from a" {
		t.Errorf("file from a on b = %q", got)
	}
	if bbState(bx) != "active" || bbState(a) != "inactive" {
		t.Errorf("bb-app: a %s, b %s; want a inactive, b active", bbState(a), bbState(bx))
	}
}

// --force is for an owner that will not release. It may go ahead with items
// that could not be put in place, but not when the files were never fetched:
// the new owner's first upload would then publish its old tree over the
// bucket's.
func TestForcedTakeAndRestoreErrors(t *testing.T) {
	ctx := context.Background()
	setup := func(t *testing.T) (a, bx *Daemon, ms *memS3) {
		b, ms := newTestBucket(t)
		a = newTestBox(t, b, "a")
		initOwner(t, a)
		// A second pass, so this file's blob is in a pack of its own. The
		// pass also writes file-table chunks; a 1-byte cap closes a pack
		// after every blob so deleting this one does not take them along.
		mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "later.txt"), "second pack")
		defer func(n int64) { packMaxBytes = n }(packMaxBytes)
		packMaxBytes = 1
		if err := a.uploadPass(ctx); err != nil {
			t.Fatal(err)
		}
		return a, newTestBox(t, b, "b"), ms
	}
	owner := func(t *testing.T, d *Daemon) string {
		l, _, err := d.getLease(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%s/%d/%s", l.Owner, l.Epoch, l.TakeoverBy)
	}

	t.Run("fetch failure stops a forced take", func(t *testing.T) {
		a, bx, ms := setup(t)
		ms.mu.Lock()
		delete(ms.objs, "bbd/"+a.manifest.Files[".bb/later.txt"].Blob.Pack)
		ms.mu.Unlock()
		if err := bx.Take(ctx, true); err == nil {
			t.Fatal("forced take went ahead with no files restored")
		}
		if got := owner(t, a); got != "a/1/" {
			t.Fatalf("lease = %s, want it untouched", got)
		}
		if bbState(bx) == "active" {
			t.Fatal("bb-app started on a box that restored nothing")
		}
	})

	t.Run("one bad item needs --force", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root writes into read-only directories")
		}
		a, bx, _ := setup(t)
		// This box cannot write where one file belongs.
		ro := filepath.Join(bx.cfg.Home, ".bb", "ro")
		mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "ro", "f.txt"), "x")
		if err := os.MkdirAll(ro, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.Chmod(ro, 0o755) })

		tctx, stop := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { defer close(done); runTicks(tctx, a) }()
		err := bx.Take(ctx, false)
		stop()
		<-done
		if !errors.Is(err, errPartialRestore) || !strings.Contains(err.Error(), "--force") {
			t.Fatalf("plain take = %v, want a refusal that names --force", err)
		}
		if got := owner(t, a); got != "a/1/" {
			t.Fatalf("lease = %s, want a still at epoch 1", got)
		}
		if err := bx.Take(ctx, true); err != nil {
			t.Fatalf("forced take: %v", err)
		}
		if got := owner(t, a); got != "b/2/" {
			t.Fatalf("lease = %s, want b at epoch 2", got)
		}
	})
}

// The final pass before a release runs with bb-app stopped. If it cannot
// read an item, releasing would hand the taker the bucket's older copy, and
// on take-back that copy would replace the newer file here.
func TestReleaseWaitsForUnreadItems(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads unreadable files")
	}
	b, _ := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	locked := filepath.Join(a.cfg.Home, ".bb", "locked.txt")
	mustWrite(t, locked, "newer than the bucket")
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}

	asked := *a.lease
	asked.TakeoverBy, asked.TakeoverAt = "b", time.Now().UTC()
	if _, err := a.putLease(ctx, &asked, a.etag, false); err != nil {
		t.Fatal(err)
	}
	a.tick(ctx)
	l, _, _ := a.getLease(ctx)
	if l.State != stateHeld || l.Owner != "a" {
		t.Fatalf("released with an item unread: %+v", l)
	}

	os.Chmod(locked, 0o644)
	a.tick(ctx)
	if l, _, _ = a.getLease(ctx); l.State != stateReleased || l.ReleasedTo != "b" {
		t.Fatalf("not released once the item could be read: %+v", l)
	}
	if e, ok := a.manifestInBucket(t).Files[".bb/locked.txt"]; !ok || e.Blob == nil {
		t.Fatal("the released manifest lacks the item")
	}
}

func (d *Daemon) manifestInBucket(t *testing.T) *Manifest {
	t.Helper()
	m, _, err := loadManifest(context.Background(), d.b)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// A manifest written by a bbd with another layout must be refused, not
// restored in part and then overwritten.
func TestManifestVersionIsChecked(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	if err := a.loadManifest(ctx); err != nil {
		t.Fatalf("own manifest: %v", err)
	}

	newer := *a.manifest
	newer.Version = manifestVersion + 1
	if _, err := b.PutJSON(ctx, manifestKey, &newer, a.metag, false); err != nil {
		t.Fatal(err)
	}
	before := manifestETag(t, ms)
	if err := a.loadManifest(ctx); err == nil || !strings.Contains(err.Error(), "layout version") {
		t.Fatalf("loadManifest of a newer layout = %v", err)
	}
	a.manifest = nil
	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "new.txt"), "x")
	if err := a.uploadPass(ctx); err == nil {
		t.Fatal("upload pass went ahead on a manifest it cannot read")
	}
	if manifestETag(t, ms) != before {
		t.Fatal("a manifest of another layout was overwritten")
	}
	if err := newTestBox(t, b, "b").Take(ctx, true); err == nil {
		t.Fatal("take restored from a manifest it cannot read")
	}
}

// A daemon killed in the middle of a pass leaves its temp files in the state
// dir; the next start has to clear them.
func TestRunClearsLeftoverTempFiles(t *testing.T) {
	b, _ := newTestBucket(t)
	a := newTestBox(t, b, "a")
	left := filepath.Join(a.cfg.State, "tmp", "pack-123.bbd-tmp")
	mustWrite(t, left, "left by a killed pass")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	a.Run(ctx)
	if _, err := os.Stat(left); !os.IsNotExist(err) {
		t.Fatalf("%s survived a restart (%v)", left, err)
	}
}

// On a box that does not hold the lease, bb-app must be stopped even when
// systemd does not call it active right now (a unit between restarts), and
// before credentials are read (they may be unreadable for a long time).
func TestStandbyStopsBBApp(t *testing.T) {
	b, _ := newTestBucket(t)
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	state := func(d *Daemon, v string) { mustWrite(t, filepath.Join(d.cfg.Home, "bb.state"), v+"\n") }

	bx := newTestBox(t, b, "b")
	state(bx, "activating") // is-active says no
	bx.tick(context.Background())
	if got := bbState(bx); got != "inactive" {
		t.Errorf("idle tick left bb-app %s on the standby", got)
	}

	state(bx, "active")
	fenceStandby(bx.cfg, bx.log)
	if got := bbState(bx); got != "inactive" {
		t.Errorf("daemon start left bb-app %s on the standby", got)
	}
	state(a, "active")
	fenceStandby(a.cfg, a.log)
	if got := bbState(a); got != "active" {
		t.Errorf("daemon start made bb-app %s on the owner", got)
	}

	// The owner reboots. What its disk says about the lease dates from
	// before, so bb-app is stopped until a tick has read the lease.
	defer func(f func() string) { bootID = f }(bootID)
	bootID = func() string { return "the next boot" }
	fenceStandby(a.cfg, a.log)
	if got := bbState(a); got != "inactive" {
		t.Errorf("daemon start after a reboot left bb-app %s before the lease was read", got)
	}
	a.tick(context.Background())
	if got := bbState(a); got != "active" {
		t.Errorf("bb-app %s after the tick found the lease still ours", got)
	}
	fenceStandby(a.cfg, a.log) // bbd restarts in the same boot
	if got := bbState(a); got != "active" {
		t.Errorf("restarting bbd made bb-app %s on the owner", got)
	}

	// Where the boot id cannot be read, every boot looks like the last.
	bootID = func() string { return "" }
	a.tick(context.Background())
	if loc := loadLocal(a.cfg.State); !loc.Held || loc.Boot != "" {
		t.Fatalf("state %+v, want it held with no boot id", loc)
	}
	fenceStandby(a.cfg, a.log)
	if got := bbState(a); got != "inactive" {
		t.Errorf("daemon start left bb-app %s on a box that cannot tell this boot from the last", got)
	}
}

// Run leaves bb-app alone when it ends, and takes its fence along: a timer
// that fired after Run had returned would stop bb-app.
func TestRunDisarmsTheFenceWhenItEnds(t *testing.T) {
	b, _ := newTestBucket(t)
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); a.Run(ctx) }()
	// The first owner tick renews the lease, which arms the fence, and
	// then starts bb-app.
	for deadline := time.Now().Add(5 * time.Second); !a.cfg.bbActive(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the owner did not start bb-app")
		}
	}
	cancel()
	<-done
	if a.fence != nil {
		t.Fatal("the fence is still armed after Run returned")
	}
	if !a.cfg.bbActive() {
		t.Fatal("bbd took bb-app down on its way out")
	}
}

// Whether the owner is dead is decided without comparing the two boxes'
// clocks: renewed_at is the owner's wall clock, and when the taker's ran
// ahead of it every lease looked silent, while one that ran behind never saw
// a dead owner go stale.
func TestTakeIgnoresClockSkew(t *testing.T) {
	ctx := context.Background()

	t.Run("live owner whose clock is an hour behind", func(t *testing.T) {
		b, _ := newTestBucket(t)
		a := newTestBox(t, b, "a")
		initOwner(t, a)
		bx := newTestBox(t, b, "b")
		bx.cfg.TakeWait = 300 * time.Millisecond

		// The owner renews but never releases.
		octx, stop := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() {
			defer close(done)
			for octx.Err() == nil {
				if l, etag, err := a.getLease(octx); err == nil {
					l.RenewedAt = time.Now().Add(-time.Hour).UTC()
					a.putLease(octx, l, etag, false)
				}
				time.Sleep(a.cfg.Renew)
			}
		}()
		err := bx.Take(ctx, false)
		stop()
		<-done
		if err == nil || !strings.Contains(err.Error(), "did not release") {
			t.Fatalf("take = %v, want it to wait for the live owner and give up", err)
		}
		if l, _, _ := a.getLease(ctx); l.Owner != "a" || l.Epoch != 1 {
			t.Fatalf("lease taken from a live owner: %+v", l)
		}
	})

	t.Run("dead owner whose clock was an hour ahead", func(t *testing.T) {
		b, ms := newTestBucket(t)
		a := newTestBox(t, b, "a")
		initOwner(t, a)
		l := *a.lease
		l.RenewedAt = time.Now().Add(time.Hour).UTC()
		if _, err := a.putLease(ctx, &l, a.etag, false); err != nil {
			t.Fatal(err)
		}
		// Nothing has written the lease for five minutes, by the bucket's clock.
		ms.mu.Lock()
		o := ms.objs["bbd/"+leaseKey]
		o.mod = time.Now().Add(-5 * time.Minute)
		ms.objs["bbd/"+leaseKey] = o
		ms.mu.Unlock()

		bx := newTestBox(t, b, "b")
		bx.cfg.TakeWait = 300 * time.Millisecond
		if err := bx.Take(ctx, false); err != nil {
			t.Fatalf("take from a dead owner: %v", err)
		}
		if l, _, _ := bx.getLease(ctx); l.Owner != "b" || l.Epoch != 2 {
			t.Fatalf("lease after take: %+v", l)
		}
	})
}

// Pruning deletes what the manifest in hand does not name, so it must not
// run on a manifest that is behind the bucket's: an owner that was replaced
// can still land one manifest write, and its packs are then live.
func TestPruneNeedsTheCurrentManifest(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	if err := a.loadManifest(ctx); err != nil {
		t.Fatal(err)
	}
	// Someone else publishes a manifest that names one more pack, long ago
	// enough that the pack's age no longer protects it.
	extra := "packs/e1-000099.pack"
	if _, err := b.Put(ctx, extra, strings.NewReader("blob"), 4, "", false); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	o := ms.objs["bbd/"+extra]
	o.mod = time.Now().Add(-time.Hour).UTC()
	ms.objs["bbd/"+extra] = o
	ms.mu.Unlock()
	theirs, bb := *a.manifest, *a.manifest.BBDB
	bb.Packs = append(slices.Clone(bb.Packs), extra)
	theirs.BBDB = &bb
	theirs.PackSizes = map[string]int64{extra: 4}
	if _, err := b.PutJSON(ctx, manifestKey, &theirs, a.metag, false); err != nil {
		t.Fatal(err)
	}
	exists := func() bool {
		ms.mu.Lock()
		defer ms.mu.Unlock()
		_, ok := ms.objs["bbd/"+extra]
		return ok
	}

	a.maintainPacks(ctx)
	if !exists() {
		t.Fatal("maintenance pruned a pack the bucket's manifest names")
	}
	if err := newTestBox(t, b, "b").Take(ctx, true); err != nil {
		t.Fatal(err)
	}
	if !exists() {
		t.Fatal("take pruned with the manifest it read before restoring")
	}
}

// manifest.json is guarded by its ETag alone, and an owner that is taken
// over (not released) may still be inside a pass with the ETag of the
// manifest the taker restored. take has to make that ETag stale; and when
// the old owner publishes first, take has to restore what it published.
func TestTakeFencesManifest(t *testing.T) {
	ctx := context.Background()
	nop := func() error { return nil }

	t.Run("old owner cannot publish after the take", func(t *testing.T) {
		b, _ := newTestBucket(t)
		a := newTestBox(t, b, "a")
		initOwner(t, a)
		if err := a.loadManifest(ctx); err != nil {
			t.Fatal(err)
		}
		if err := newTestBox(t, b, "b").Take(ctx, true); err != nil {
			t.Fatal(err)
		}
		// a has not looked at the lease yet and finishes a pass.
		mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "late.txt"), "written after the take")
		if _, err := a.sy.Upload(ctx, a.manifest, &a.metag, 1, nop); !errors.Is(err, errPrecondition) {
			t.Fatalf("old owner's upload after the take = %v, want a refused manifest write", err)
		}
	})

	t.Run("old owner publishes during the take", func(t *testing.T) {
		b, ms := newTestBucket(t)
		a := newTestBox(t, b, "a")
		initOwner(t, a)
		if err := a.loadManifest(ctx); err != nil {
			t.Fatal(err)
		}
		bx := newTestBox(t, b, "b")
		published := false
		ms.onPut = func(key string) (int, bool) {
			// b is writing the lease it takes: it has restored already.
			if key == "bbd/"+leaseKey && !published && bbState(bx) == "inactive" {
				published = true
				mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "late.txt"), "published during the take")
				if _, err := a.sy.Upload(ctx, a.manifest, &a.metag, 1, nop); err != nil {
					t.Error(err)
				}
			}
			return 0, true
		}
		mustWrite(t, filepath.Join(bx.cfg.Home, "bb.state"), "active") // so the take's stop is visible
		if err := bx.Take(ctx, true); err != nil {
			t.Fatal(err)
		}
		if !published {
			t.Fatal("the old owner never got to publish")
		}
		if got, _ := os.ReadFile(filepath.Join(bx.cfg.Home, ".bb", "late.txt")); string(got) != "published during the take" {
			t.Fatalf("b has %q, want what the old owner published last", got)
		}
		if m := bx.manifestInBucket(t); m.Epoch != 2 {
			t.Fatalf("manifest epoch %d after the take, want 2", m.Epoch)
		}
	})
}

// mutateLease changes the lease in the bucket the way another box would,
// retrying while the owner's renewals win the swap.
func mutateLease(t *testing.T, d *Daemon, change func(*Lease)) {
	t.Helper()
	ctx := context.Background()
	for range 50 {
		l, etag, err := d.getLease(ctx)
		if err != nil {
			t.Error(err)
			return
		}
		change(l)
		if _, err := d.putLease(ctx, l, etag, false); err == nil {
			return
		} else if !errors.Is(err, errPrecondition) {
			t.Error(err)
			return
		}
	}
	t.Error("could not change the lease")
}

// packsNotInManifest lists the pack objects in the bucket that the manifest
// there does not name.
func packsNotInManifest(t *testing.T, d *Daemon, ms *memS3) (orphans []string) {
	t.Helper()
	m := d.manifestInBucket(t)
	ms.mu.Lock()
	defer ms.mu.Unlock()
	for key := range ms.objs {
		if rel := strings.TrimPrefix(key, "bbd/"); strings.HasPrefix(rel, "packs/") {
			if _, ok := m.PackSizes[rel]; !ok {
				orphans = append(orphans, rel)
			}
		}
	}
	return orphans
}

// A takeover request, or its withdrawal, while a pass is running does not
// make the lease someone else's. The pass must finish and publish: stopping
// it threw away the packs it had uploaded, and a pass longer than
// BBD_TAKE_WAIT could then never be handed over, because the request killed
// the pass in flight and the withdrawal killed the release pass after it.
func TestTakeoverRequestDoesNotAbortPass(t *testing.T) {
	slowPack := func(ms *memS3, d *Daemon, during func()) {
		once := false
		ms.onPut = func(key string) (int, bool) {
			if strings.HasPrefix(key, "bbd/packs/") && !once {
				once = true
				during()
				time.Sleep(10 * d.cfg.Renew) // several renewals see the change
			}
			return 0, true
		}
	}

	t.Run("request arrives during a pass", func(t *testing.T) {
		b, ms := newTestBucket(t)
		ctx := context.Background()
		a := newTestBox(t, b, "a")
		initOwner(t, a)
		mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "new.txt"), "something to upload")
		before := manifestETag(t, ms)
		slowPack(ms, a, func() {
			mutateLease(t, a, func(l *Lease) { l.TakeoverBy, l.TakeoverAt = "b", time.Now().UTC() })
		})
		if err := a.uploadPass(ctx); err != nil {
			t.Fatalf("uploadPass = %v, want the pass to finish", err)
		}
		if manifestETag(t, ms) == before {
			t.Fatal("the pass published nothing")
		}
		if orphans := packsNotInManifest(t, a, ms); len(orphans) > 0 {
			t.Fatalf("uploaded packs left out of the manifest: %v", orphans)
		}
		if a.lease.TakeoverBy != "b" {
			t.Fatalf("the daemon did not see the request: %+v", a.lease)
		}
	})

	t.Run("request withdrawn during the release pass", func(t *testing.T) {
		b, ms := newTestBucket(t)
		ctx := context.Background()
		a := newTestBox(t, b, "a")
		initOwner(t, a)
		a.cfg.startBB()
		mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "new.txt"), "something to upload")
		mutateLease(t, a, func(l *Lease) { l.TakeoverBy, l.TakeoverAt = "b", time.Now().UTC() })
		before := manifestETag(t, ms)
		slowPack(ms, a, func() {
			mutateLease(t, a, func(l *Lease) { l.TakeoverBy, l.TakeoverAt = "", time.Time{} })
		})
		a.tick(ctx) // release: stop bb-app, final pass
		if manifestETag(t, ms) == before {
			t.Fatal("the release pass published nothing")
		}
		if orphans := packsNotInManifest(t, a, ms); len(orphans) > 0 {
			t.Fatalf("uploaded packs left out of the manifest: %v", orphans)
		}
		if l, _, _ := a.getLease(ctx); l.State != stateHeld || l.Owner != "a" {
			t.Fatalf("released to a box that had withdrawn: %+v", l)
		}
		a.tick(ctx)
		if bbState(a) != "active" {
			t.Fatal("bb-app stayed stopped after the request was withdrawn")
		}
	})
}

// `bbd init` asks only that no lease exists; a manifest.json an earlier run
// left is fine. That manifest carries the epoch of the tenure that wrote it,
// so init takes the one after it. At epoch 1 its own upload was refused as
// an old owner's.
func TestInitOverManifestFromLaterEpoch(t *testing.T) {
	for _, changed := range []bool{true, false} {
		t.Run(fmt.Sprintf("local change %v", changed), func(t *testing.T) {
			b, ms := newTestBucket(t)
			ctx := context.Background()
			a := newTestBox(t, b, "a")
			initOwner(t, a)
			if err := newTestBox(t, b, "b").Take(ctx, true); err != nil { // the manifest is at epoch 2 now
				t.Fatal(err)
			}
			if err := b.Delete(ctx, leaseKey); err != nil {
				t.Fatal(err)
			}
			old := manifestETag(t, ms)

			// With nothing to send, the pass writes no manifest; init has
			// to stamp the one that is there.
			if changed {
				mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "since.txt"), "written after the first init")
			}
			if err := a.Init(ctx); err != nil {
				t.Fatal("init over the manifest an earlier run left:", err)
			}
			l, _, err := a.getLease(ctx)
			if err != nil {
				t.Fatal(err)
			}
			var m Manifest
			if _, err := b.GetJSON(ctx, manifestKey, &m); err != nil {
				t.Fatal(err)
			}
			if loc := loadLocal(a.cfg.State); l.Owner != "a" || l.Epoch != 3 || m.Epoch != 3 || !loc.Held || loc.Epoch != 3 {
				t.Fatalf("after init: lease %s at epoch %d, manifest at epoch %d, state %+v; want a at epoch 3 everywhere", l.Owner, l.Epoch, m.Epoch, loc)
			}
			if manifestETag(t, ms) == old {
				t.Fatal("the manifest's ETag is the one the last tenure may still hold")
			}
		})
	}
}

// The fence makes the old owner's ETag stale. An old owner that had no
// manifest in hand reads the fenced one and so holds a current ETag; what
// must stop it is the epoch the take stamped on the manifest.
func TestOldOwnerCannotPublishOverFencedManifest(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	if err := newTestBox(t, b, "b").Take(ctx, true); err != nil {
		t.Fatal(err)
	}
	fenced := manifestETag(t, ms)

	// a has not looked at the lease since. It starts a pass with no manifest
	// in hand, so it loads the one b fenced.
	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "late.txt"), "written after the take")
	a.manifest = nil
	if err := a.uploadPass(ctx); !errors.Is(err, errStop) {
		t.Fatalf("old owner's pass = %v, want errStop", err)
	}
	if manifestETag(t, ms) != fenced {
		t.Fatal("the old owner published over the new owner's manifest")
	}
	if orphans := packsNotInManifest(t, a, ms); len(orphans) > 0 {
		t.Fatalf("the old owner uploaded packs: %v", orphans)
	}
}

// Two takes at once: this box writes the lease at epoch 2, and before it has
// fenced the manifest the other box forces a take at epoch 3 and fences it.
// This box must not start bb-app or record the lease as held.
func TestTakeStopsWhenLeaseIsTakenAgain(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	bx := newTestBox(t, b, "b")
	raced := false
	ms.onPut = func(key string) (int, bool) {
		// b's fence is on its way: a's forced take gets in first.
		if key == "bbd/"+manifestKey && !raced {
			raced = true
			mutateLease(t, a, func(l *Lease) { l.Owner, l.Epoch, l.TakeoverBy = "a", 3, "" })
			theirs := *a.manifestInBucket(t)
			theirs.Epoch = 3
			if _, err := b.PutJSON(ctx, manifestKey, &theirs, manifestETag(t, ms), false); err != nil {
				t.Error(err)
			}
		}
		return 0, true
	}
	if err := bx.Take(ctx, true); err == nil {
		t.Fatal("take finished although another take got the lease")
	}
	if !raced {
		t.Fatal("the race did not happen")
	}
	if bbState(bx) == "active" {
		t.Error("bb-app started on a box that no longer holds the lease")
	}
	if loc := loadLocal(bx.cfg.State); loc.Held {
		t.Errorf("local state records the lease as held: %+v", loc)
	}
	if m := a.manifestInBucket(t); m.Epoch != 3 {
		t.Errorf("manifest epoch = %d, want the later take's 3", m.Epoch)
	}
}

// When a take fails after the owner has released, nobody holds the lease and
// bb-app is stopped on both boxes. The taker gives the lease back and the
// owner's daemon resumes.
func TestFailedTakeGivesLeaseBack(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes into read-only directories")
	}
	b, _ := newTestBucket(t)
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	a.cfg.startBB()
	bx := newTestBox(t, b, "b")
	// b cannot write where one of a's files belongs, so its restore fails.
	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "ro", "f.txt"), "x")
	ro := filepath.Join(bx.cfg.Home, ".bb", "ro")
	if err := os.MkdirAll(ro, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(ro, 0o755) })

	done := make(chan struct{})
	go func() { defer close(done); runTicks(ctx, a) }()
	if err := bx.Take(ctx, false); !errors.Is(err, errPartialRestore) {
		t.Fatalf("take = %v, want the restore to fail", err)
	}
	// a had released; it resumes within a tick or two of getting the lease back.
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if l, _, err := a.getLease(ctx); err == nil && l.State == stateHeld && l.ReturnedBy == "" && bbState(a) == "active" {
			break
		}
	}
	stop()
	<-done
	l, _, err := a.getLease(context.Background())
	if err != nil || l.Owner != "a" || l.Epoch != 1 || l.State != stateHeld {
		t.Fatalf("lease after the failed take: %+v (%v)", l, err)
	}
	if bbState(a) != "active" || bbState(bx) == "active" {
		t.Fatalf("bb-app: a %s, b %s; want it running on a again", bbState(a), bbState(bx))
	}
	if loc := loadLocal(a.cfg.State); !loc.Held || loc.Epoch != 1 {
		t.Fatalf("a's local state: %+v", loc)
	}
}

// BBD_TAKE_WAIT is for an owner that is alive. A dead one has to be watched
// for BBD_STALE whatever the wait is. When take gave up first, it withdrew
// its request, which made the lease object new again, and the next take
// began counting from zero: with a wait shorter than BBD_STALE, a dead
// owner's lease could never be taken without --force.
func TestTakeWatchesSilentOwnerPastTakeWait(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	bx := newTestBox(t, b, "b")
	// The bucket dates the lease to the second, so BBD_STALE is seconds here.
	bx.cfg.TakeWait, bx.cfg.Stale = 50*time.Millisecond, 2500*time.Millisecond
	// The owner's last renewal, just now. After it, it is dead.
	if err := a.renew(ctx); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if err := bx.Take(ctx, false); err != nil {
		t.Fatalf("take from an owner that stopped renewing: %v", err)
	}
	if waited := time.Since(start); waited < time.Second {
		t.Fatalf("took after %s: the owner had not been silent for BBD_STALE", waited)
	}
	if l, _, _ := bx.getLease(ctx); l.Owner != "b" || l.Epoch != 2 {
		t.Fatalf("lease after take: %+v", l)
	}
}

// A tick that finds the lease lost stops bb-app and then records the loss.
// The stop can take a while. A `bbd take` on the same box that finishes in
// that time has written a newer record, and the tick must leave it alone.
func TestLossRecordDoesNotReplaceANewerTake(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	mutateLease(t, a, func(l *Lease) { l.Owner, l.Epoch = "b", 2 }) // a lost epoch 1

	// While the tick's stop runs, a take on this box gets epoch 3 and records it.
	taken := Local{Epoch: 3, Held: true}
	rec, _ := json.Marshal(taken)
	hook := filepath.Join(a.cfg.Home, "on-stop")
	mustWrite(t, hook, fmt.Sprintf("#!/bin/sh\nmkdir -p %[1]s && printf '%%s' '%[2]s' >%[1]s/state.json\n", a.cfg.State, rec))
	if err := os.Chmod(hook, 0o755); err != nil {
		t.Fatal(err)
	}
	a.tick(ctx)
	if got := loadLocal(a.cfg.State); got != taken {
		t.Fatalf("local state = %+v, want the take's record %+v", got, taken)
	}
}

// When a manifest write lands but its answer is lost, the syncer still holds
// the recipe from before it. Once the daemon has re-read the manifest, the
// next scan must compare against the recipe that manifest names, not the
// older one in memory.
func TestReloadedManifestRebindsBlockState(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	w := seedBBDBWriter(t, a.cfg.Home)
	exec := func(q string) {
		t.Helper()
		if _, err := w.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	recipe := func() []BlobRef {
		t.Helper()
		rec, err := fetchRecipe(ctx, b, a.manifestInBucket(t).BBDB)
		if err != nil {
			t.Fatal(err)
		}
		return rec.Blocks
	}
	r1 := recipe()

	// Pass 2 changes a block in the middle. Its manifest lands; the answer is lost.
	exec(`UPDATE blobs SET body = randomblob(12000) WHERE id = 20`)
	ms.onPut = func(key string) (int, bool) {
		if key == "bbd/"+manifestKey {
			return http.StatusForbidden, true
		}
		return 0, true
	}
	if err := a.uploadPass(ctx); err == nil {
		t.Fatal("pass 2 must see its manifest write fail")
	}
	ms.onPut = nil
	r2 := recipe()

	// Whether that write landed is not known, so pass 3 reads the manifest
	// again before it builds on it, and is not refused.
	exec(`INSERT INTO blobs(body) VALUES (randomblob(30000))`)
	if err := a.uploadPass(ctx); err != nil {
		t.Fatalf("pass 3 = %v, want it to build on the manifest the bucket holds", err)
	}
	r4 := recipe()

	// The blocks pass 2 changed are in the bucket under r2's refs. Unless a
	// later write touched them too, pass 3 must keep those refs and not
	// upload the blocks a second time.
	changed, kept := 0, 0
	for i := range r1 {
		if i < len(r2) && r1[i] != r2[i] {
			changed++
			if i < len(r4) && r4[i] == r2[i] {
				kept++
			}
		}
	}
	if changed == 0 || kept == 0 {
		t.Fatalf("pass 2 changed %d blocks; pass 3 kept the bucket's ref for %d of them", changed, kept)
	}
}

// Compaction ends with a manifest write. When that write lands but reports
// an error, the manifest in hand is behind the bucket's and does not name
// the pack compaction just uploaded; pruning with it would delete that pack.
func TestNoPruneAfterFailedCompaction(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	for _, name := range []string{"f1.txt", "f2.txt"} { // a pack each
		mustWrite(t, filepath.Join(a.cfg.Home, ".bb", name), "contents of "+name)
		if err := a.uploadPass(ctx); err != nil {
			t.Fatal(err)
		}
	}
	for p := range a.manifest.PackSizes {
		a.manifest.PackSizes[p] = 40 << 20 // make every pack look sparse
	}
	ms.onPut = func(key string) (int, bool) {
		if key != "bbd/"+manifestKey {
			return 0, true
		}
		// Age every pack past the prune grace period, the new one included.
		ms.mu.Lock()
		for k, o := range ms.objs {
			if strings.HasPrefix(k, "bbd/packs/") {
				o.mod = time.Now().Add(-time.Hour).UTC()
				ms.objs[k] = o
			}
		}
		ms.mu.Unlock()
		return http.StatusForbidden, true // lands; the answer is lost
	}
	a.maintainPacks(ctx)
	ms.onPut = nil

	stored, _, err := loadManifest(ctx, b)
	if err != nil {
		t.Fatalf("the manifest the bucket holds: %v", err)
	}
	ms.mu.Lock()
	defer ms.mu.Unlock()
	for p := range collectLivePacks(stored) {
		if _, ok := ms.objs["bbd/"+p]; !ok {
			t.Errorf("%s is named by the bucket's manifest and was pruned", p)
		}
	}
}

// A manifest that names a path outside the synced roots is refused whole,
// before the take writes anything: not after bb.db has been replaced.
func TestTakeChecksManifestBeforeBBDB(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "f.txt"), "a file")
	initOwner(t, a)

	// The bucket's manifest gets one more entry, outside the roots.
	m := a.manifestInBucket(t)
	m.Files[".ssh/authorized_keys"] = m.Files[".bb/f.txt"]
	var all [chunkCount]bool
	for i := range all {
		all[i] = true
	}
	pw := newPackWriter(ctx, b, func() string { return "packs/e1-000900.pack" }, t.TempDir(), nil)
	chunks, err := packFileChunks(pw, m.Files, nil, &all)
	if err != nil {
		t.Fatal(err)
	}
	packs, err := pw.Finish()
	if err != nil {
		t.Fatal(err)
	}
	m.FileChunks = chunks
	for _, p := range packs {
		m.PackSizes[p.Key] = p.Size
	}
	if _, err := b.PutJSON(ctx, manifestKey, m, manifestETag(t, ms), false); err != nil {
		t.Fatal(err)
	}

	bx := newTestBox(t, b, "b")
	dbPath := filepath.Join(bx.cfg.Home, ".bb", "bb.db")
	before, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := bx.Take(ctx, true); err == nil || !strings.Contains(err.Error(), "outside what bbd syncs") {
		t.Fatalf("take = %v, want the manifest refused for its path", err)
	}
	if after, _ := os.ReadFile(dbPath); !bytes.Equal(before, after) {
		t.Fatal("bb.db was replaced from a manifest that was then refused")
	}
}

// manifest.json is replaced in place, so a pack that only the last tenure's
// manifest named has no reader left. The new tenure used to list those packs
// in its own manifest and keep them until the next takeover.
func TestPruneDropsPacksOnlyTheLastTenureNamed(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	packs := func() map[string]bool {
		ms.mu.Lock()
		defer ms.mu.Unlock()
		out := map[string]bool{}
		for key := range ms.objs {
			if rel := strings.TrimPrefix(key, "bbd/"); strings.HasPrefix(rel, "packs/") {
				out[rel] = true
			}
		}
		return out
	}
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	before := packs()
	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "note.txt"), "as the last tenure left it")
	if err := a.uploadPass(ctx); err != nil {
		t.Fatal(err)
	}
	var last string // the pack with that file and the table chunk that names it
	for k := range packs() {
		if !before[k] {
			last = k
		}
	}
	if last == "" {
		t.Fatal("the pass wrote no pack")
	}

	bx := newTestBox(t, b, "b")
	if err := bx.Take(ctx, true); err != nil {
		t.Fatal(err)
	}
	var err error
	if bx.lease, bx.etag, err = bx.getLease(ctx); err != nil {
		t.Fatal(err)
	}
	bx.owned = true
	mustWrite(t, filepath.Join(bx.cfg.Home, ".bb", "note.txt"), "as this tenure rewrote it")
	if err := bx.uploadPass(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := prunePacks(ctx, b, bx.manifest, bx.lease.Epoch, 0); err != nil {
		t.Fatal(err)
	}
	if packs()[last] {
		t.Fatalf("%s is named by no manifest and was kept", last)
	}
	if orphans := packsNotInManifest(t, bx, ms); len(orphans) > 0 {
		t.Fatalf("packs the manifest does not name were kept: %v", orphans)
	}
	// What is left restores.
	c := newTestBox(t, b, "c")
	if err := c.Take(ctx, true); err != nil {
		t.Fatal("take after the prune:", err)
	}
	if got, _ := os.ReadFile(filepath.Join(c.cfg.Home, ".bb", "note.txt")); string(got) != "as this tenure rewrote it" {
		t.Fatalf("restored note.txt = %q", got)
	}
}

// door is a second way into ms, for one box, that the test can shut, hold
// up, or watch, while the other box keeps the bucket.
type door struct {
	down, noWrites atomic.Bool
	// before sees each request first; a status other than 0 is the answer.
	// after runs when ms has taken the request, before its answer goes out.
	before atomic.Pointer[func(*http.Request) int]
	after  atomic.Pointer[func(*http.Request)]
}

func newDoor(t *testing.T, ms *memS3) (*Bucket, *door) {
	t.Helper()
	dr := &door{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if dr.down.Load() || dr.noWrites.Load() && r.Method != http.MethodGet {
			w.WriteHeader(http.StatusForbidden) // an answer the client does not retry
			return
		}
		if f := dr.before.Load(); f != nil {
			if status := (*f)(r); status != 0 {
				w.WriteHeader(status)
				return
			}
		}
		ms.serve(w, r)
		if f := dr.after.Load(); f != nil {
			(*f)(r)
		}
	}))
	t.Cleanup(srv.Close)
	cfg := &Config{Bucket: "test", Prefix: "bbd", Region: "auto"}
	return newBucket(cfg, creds{keyID: "k", secret: "s", endpoint: srv.URL}), dr
}

// Only one box runs bb at a time. A `take` goes ahead without --force when
// the owner has not renewed for BBD_STALE, and an owner that is cut off from
// the bucket cannot learn of it. It has to stop bb-app by itself before
// that, half of BBD_STALE after its last renewal, whatever a tick is doing
// then, and start it again when it can renew a lease that is still its own.
func TestOwnerStopsBBWhileItCannotRenew(t *testing.T) {
	ctx := context.Background()

	t.Run("the bucket comes back", func(t *testing.T) {
		_, ms := newTestBucket(t)
		b, dr := newDoor(t, ms)
		a := newTestBox(t, b, "a")
		a.cfg.Stale = 600 * time.Millisecond
		half := a.cfg.Stale / 2
		starts := func() int {
			f, _ := os.ReadFile(filepath.Join(a.cfg.Home, "bb.starts"))
			return strings.Count(string(f), "\n")
		}
		initOwner(t, a)
		a.tick(ctx)
		if !a.cfg.bbActive() {
			t.Fatal("the owner did not start bb-app")
		}

		// No tick runs from here: with BBD_RENEW longer than half of
		// BBD_STALE the next one would come too late.
		dr.down.Store(true)
		time.Sleep(half / 3)
		if !a.cfg.bbActive() {
			t.Fatal("bb-app was stopped before half of BBD_STALE had passed")
		}
		time.Sleep(half)
		if a.cfg.bbActive() {
			t.Fatal("bb-app still runs after half of BBD_STALE without a renewal")
		}
		// A lease it can read and not write is still not renewed: bb-app
		// is not started, not even to be stopped again in the same tick.
		before := starts()
		dr.down.Store(false)
		dr.noWrites.Store(true)
		a.tick(ctx)
		if a.cfg.bbActive() || starts() != before {
			t.Fatal("bb-app was started under a lease the owner could read but not renew")
		}
		dr.noWrites.Store(false)
		a.tick(ctx)
		if !a.cfg.bbActive() {
			t.Fatal("bb-app stayed stopped after the lease was renewed again")
		}

		// A renewal whose answer comes after the fence should have fired
		// is too old to start bb-app on.
		before = starts()
		late := func(r *http.Request) {
			if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, leaseKey) {
				time.Sleep(half + half/3)
			}
		}
		dr.after.Store(&late)
		done := make(chan struct{})
		go func() { defer close(done); a.tick(ctx) }()
		time.Sleep(half + half/6)
		if a.cfg.bbActive() {
			t.Fatal("bb-app still runs while a renewal has been unanswered for half of BBD_STALE")
		}
		dr.after.Store(nil)
		<-done
		if starts() != before || a.cfg.bbActive() {
			t.Fatal("bb-app was started on a renewal that was answered too late")
		}
		a.tick(ctx)
		if !a.cfg.bbActive() {
			t.Fatal("bb-app stayed stopped after the next renewal")
		}

		// A lease read that hangs keeps the tick busy; the fence does not wait for it.
		release := make(chan struct{})
		hang := func(r *http.Request) int {
			if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, leaseKey) {
				<-release
			}
			return 0
		}
		dr.before.Store(&hang)
		done = make(chan struct{})
		go func() { defer close(done); a.tick(ctx) }()
		time.Sleep(half + half/3)
		if a.cfg.bbActive() {
			t.Fatal("bb-app still runs while a lease read has hung for half of BBD_STALE")
		}
		dr.before.Store(nil)
		close(release)
		<-done
		if !a.cfg.bbActive() {
			t.Fatal("bb-app stayed stopped after the read came back and the lease was renewed")
		}

		// The fence fires inside one long step, and the bucket comes back
		// before the step ends. bb-app comes back with the next renewal
		// the bucket takes and does not wait for the step, which can be a
		// first pass of gigabytes.
		dr.down.Store(true)
		stepEnd, stepDone := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(stepDone)
			a.keepLease(ctx, func(context.Context) error { <-stepEnd; return nil })
		}()
		time.Sleep(half + half/3)
		if a.cfg.bbActive() {
			t.Fatal("bb-app still runs inside a step that went half of BBD_STALE without a renewal")
		}
		dr.down.Store(false)
		for deadline := time.Now().Add(3 * time.Second); !a.cfg.bbActive() && time.Now().Before(deadline); {
			time.Sleep(10 * time.Millisecond)
		}
		back := a.cfg.bbActive()
		close(stepEnd)
		<-stepDone
		if !back {
			t.Fatal("bb-app stayed stopped until the step ended, though the lease had been renewed again")
		}

		// Not while the lease is being released: the release stops bb-app
		// itself, and the renewals beside its final pass leave it stopped.
		if err := a.cfg.stopBB(); err != nil {
			t.Fatal(err)
		}
		a.fenced.Store(true)
		mutateLease(t, a, func(l *Lease) { l.TakeoverBy = "b" })
		if err := a.heartbeat(ctx); err != nil {
			t.Fatal(err)
		}
		if a.cfg.bbActive() {
			t.Fatal("a renewal started bb-app while the lease was being released")
		}
	})

	// bbd was down for longer than half of BBD_STALE, or take's restores
	// took that long after its lease write: the lease is that old when the
	// first owner tick reads it. With the bucket in reach that tick renews
	// it, and bb-app must not be stopped and started for it. If the renewal
	// fails, the fence fires after the time one lease request may take.
	t.Run("bbd comes back to an old lease", func(t *testing.T) {
		_, ms := newTestBucket(t)
		b, dr := newDoor(t, ms)
		a := newTestBox(t, b, "a")
		a.cfg.Stale = 800 * time.Millisecond
		grace := a.cfg.Stale / 4
		starts := func() int {
			f, _ := os.ReadFile(filepath.Join(a.cfg.Home, "bb.starts"))
			return strings.Count(string(f), "\n")
		}
		initOwner(t, a)
		a.tick(ctx)
		a.disarmFence() // that bbd is gone
		age := func() {
			ms.mu.Lock()
			defer ms.mu.Unlock()
			o := ms.objs["bbd/"+leaseKey]
			o.mod = time.Now().Add(-time.Minute).UTC()
			ms.objs["bbd/"+leaseKey] = o
		}

		age()
		before := starts()
		back := newDaemon(a.cfg, b, a.log)
		back.tick(ctx)
		time.Sleep(grace + grace/2) // a fence that fired has stopped bb-app by now
		back.tick(ctx)              // and this tick would start it again
		if !a.cfg.bbActive() || starts() != before {
			t.Fatalf("bb-app was stopped and started %d times when bbd came back with the bucket in reach", starts()-before)
		}
		back.disarmFence()

		// The same, and the lease cannot be renewed.
		age()
		dr.noWrites.Store(true)
		back = newDaemon(a.cfg, b, a.log)
		back.tick(ctx)
		if !a.cfg.bbActive() {
			t.Fatal("bb-app was stopped before the first renewal had its time")
		}
		time.Sleep(grace + grace/2)
		if a.cfg.bbActive() {
			t.Fatal("bb-app still runs on a lease that is old and could not be renewed")
		}
		back.disarmFence()
	})

	t.Run("another box takes the lease on the silence", func(t *testing.T) {
		b, ms := newTestBucket(t)
		ba, dr := newDoor(t, ms)
		a, bx := newTestBox(t, ba, "a"), newTestBox(t, b, "b")
		// The bucket dates the lease to the second, so the taker may read
		// the silence as up to a second longer than it is.
		a.cfg.Stale, bx.cfg.Stale = 3*time.Second, 3*time.Second
		initOwner(t, a)
		a.tick(ctx)
		if !a.cfg.bbActive() {
			t.Fatal("the owner did not start bb-app")
		}
		dr.down.Store(true)
		tctx, stop := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { defer close(done); runTicks(tctx, a) }()
		defer func() { stop(); <-done }()

		if err := bx.Take(ctx, false); err != nil {
			t.Fatal(err)
		}
		if a.cfg.bbActive() {
			t.Fatal("bb-app runs on both boxes: the old owner never stopped it")
		}
		if !bx.cfg.bbActive() {
			t.Fatal("take did not start bb-app")
		}
		// Back on the network, the old owner finds the lease gone and stays down.
		dr.down.Store(false)
		for deadline := time.Now().Add(5 * time.Second); !loadLocal(a.cfg.State).Lost; time.Sleep(10 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("the old owner did not record the loss")
			}
		}
		if a.cfg.bbActive() {
			t.Fatal("the old owner started bb-app again under a lease it lost")
		}
	})
}

// After a reboot the owner's first tick writes this boot's id into its
// record. The lease read before that can take seconds, and a `bbd take` on
// the same box can finish in them. Its record is the newer one: written
// over, the next tick stopped the bb-app that take had started.
func TestBootRefreshDoesNotReplaceANewerTake(t *testing.T) {
	_, ms := newTestBucket(t)
	b, dr := newDoor(t, ms)
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	ctx := context.Background()
	if err := saveLocal(a.cfg.State, Local{Epoch: 1, Held: true, Boot: "the boot before this one"}); err != nil {
		t.Fatal(err)
	}
	newer := heldLocal(3)
	during := func(r *http.Request) int {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, leaseKey) {
			if err := saveLocal(a.cfg.State, newer); err != nil {
				t.Error(err)
			}
		}
		return 0
	}
	dr.before.Store(&during)
	a.tick(ctx)
	if got := loadLocal(a.cfg.State); got != newer {
		t.Fatalf("state.json is %+v after the tick, want the newer take's %+v", got, newer)
	}
}

// Once take has written its lease and fenced the manifest, the old owner is
// down and nothing is undone. One failed read of the lease at that point
// must not end the take: bb would be down on both boxes until someone ran
// take again.
func TestTakeRetriesItsLastLeaseRead(t *testing.T) {
	b, ms := newTestBucket(t)
	bb, dr := newDoor(t, ms)
	a, bx := newTestBox(t, b, "a"), newTestBox(t, bb, "b")
	initOwner(t, a)
	var fenced, failed atomic.Bool
	sawFence := func(r *http.Request) {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, manifestKey) {
			fenced.Store(true)
		}
	}
	failOnce := func(r *http.Request) int {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, leaseKey) && fenced.Load() && failed.CompareAndSwap(false, true) {
			return http.StatusForbidden
		}
		return 0
	}
	dr.after.Store(&sawFence)
	dr.before.Store(&failOnce)
	if err := bx.Take(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if !failed.Load() {
		t.Fatal("the lease read after the fence did not fail; the test proved nothing")
	}
	if loc := loadLocal(bx.cfg.State); !loc.Held || !bx.cfg.bbActive() {
		t.Fatalf("after the take: state %+v, bb-app active %v", loc, bx.cfg.bbActive())
	}
}

// Two `bbd take` on one box: the second must leave the lease alone. It used
// to read the release meant for this box and, failing, give the lease back
// to the owner under the first one.
func TestOneTakeAtATimePerBox(t *testing.T) {
	b, _ := newTestBucket(t)
	a, bx := newTestBox(t, b, "a"), newTestBox(t, b, "b")
	initOwner(t, a)
	ctx := context.Background()
	unlock, err := lockTake(bx.cfg.State) // the first take, still running
	if err != nil {
		t.Fatal(err)
	}
	before, _, _ := a.getLease(ctx)
	if err := bx.Take(ctx, true); err == nil || !strings.Contains(err.Error(), "another") {
		t.Fatalf("second take: %v, want it refused", err)
	}
	if after, _, _ := a.getLease(ctx); after.Owner != before.Owner || after.Epoch != before.Epoch || after.TakeoverBy != "" {
		t.Fatalf("the refused take changed the lease: %+v", after)
	}
	unlock()
	if err := bx.Take(ctx, true); err != nil {
		t.Fatal("take after the first one ended:", err)
	}
}

// The undo of a failed take needs the bucket. When it cannot reach it, it
// has to say so: the lease may still carry the request, or be released to
// this box, and the owner waits.
func TestWithdrawReportsWhatItCouldNotUndo(t *testing.T) {
	b, ms := newTestBucket(t)
	bb, dr := newDoor(t, ms)
	a, bx := newTestBox(t, b, "a"), newTestBox(t, bb, "b")
	initOwner(t, a)
	mutateLease(t, a, func(l *Lease) { l.State, l.ReleasedTo = stateReleased, "b" })
	defer func(d time.Duration) { leaseTimeout = d }(leaseTimeout)
	leaseTimeout = time.Second

	dr.down.Store(true)
	if err := bx.withdraw(1); err == nil {
		t.Fatal("withdraw said nothing though it could not read the lease")
	}
	dr.down.Store(false)
	dr.noWrites.Store(true)
	if err := bx.withdraw(1); err == nil {
		t.Fatal("withdraw said nothing though it could not write the lease")
	}
	if l, _, _ := a.getLease(context.Background()); l.State != stateReleased {
		t.Fatalf("lease is %s, want it still released", l.State)
	}
	dr.noWrites.Store(false)
	if err := bx.withdraw(1); err != nil {
		t.Fatal(err)
	}
	if l, _, _ := a.getLease(context.Background()); l.State != stateHeld || l.ReturnedBy != "b" {
		t.Fatalf("lease after the undo: %+v", l)
	}
}

// The renewals beside a long step start bb-app again when the fence has
// stopped it. Not inside a release: it stopped bb-app as its first step. The
// lease alone does not tell a release apart, because the box that asked can
// withdraw during the final pass and ask again before that pass ends. The
// release then goes through, and bb-app had been started in between: it ran
// on the old owner under a lease released to the other box.
func TestRenewalInsideAReleaseStartsNothing(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	a := newTestBox(t, b, "a")
	initOwner(t, a)
	a.tick(ctx)
	// The fence fired while the owner was cut off: bb-app is down, and
	// marked as stopped by the fence.
	if err := a.cfg.stopBB(); err != nil {
		t.Fatal(err)
	}
	a.fenced.Store(true)

	mustWrite(t, filepath.Join(a.cfg.Home, ".bb", "late.txt"), "for the final pass to send")
	ask := func(by string) { mutateLease(t, a, func(l *Lease) { l.TakeoverBy = by }) }
	ask("b")
	once := false
	ms.onPut = func(key string) (int, bool) {
		if strings.HasPrefix(key, "bbd/packs/") && !once {
			once = true
			ask("")                      // b gives up while the final pass is sending
			time.Sleep(10 * a.cfg.Renew) // several renewals read a lease nobody asks for
			ask("b")                     // and asks again before the pass ends
			time.Sleep(10 * a.cfg.Renew)
		}
		return 0, true
	}
	a.tick(ctx) // the release
	ms.onPut = nil
	if !once {
		t.Fatal("the final pass sent no pack; the request was never withdrawn inside it")
	}
	l, _, err := a.getLease(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if l.State != stateReleased || l.ReleasedTo != "b" {
		t.Fatalf("lease is %s to %q, want it released to b", l.State, l.ReleasedTo)
	}
	if a.cfg.bbActive() {
		t.Fatal("bb-app runs on the old owner, and the lease is released to the other box")
	}
	// The fence went with the lease: it is not left to a later tick, which
	// may not reach the bucket.
	if a.fence != nil {
		t.Fatal("the fence is still armed on a box that has released the lease")
	}
}

// The tick sees that its renewal is fresh and then asks systemctl whether
// bb-app runs and to start it. The fence of that renewal is a timer, and
// when systemctl is slow it fires in between: it finds bb-app down and is
// spent. The start then landed with nothing left to stop it, and with the
// bucket out of reach from there on bb-app ran past BBD_STALE, when the
// other box may take the lease.
func TestFenceThatFiresBeforeTheStartLands(t *testing.T) {
	_, ms := newTestBucket(t)
	b, dr := newDoor(t, ms)
	a := newTestBox(t, b, "a")
	a.cfg.Stale = 600 * time.Millisecond
	initOwner(t, a)
	ctx := context.Background()

	// is-active takes 450 ms the first time it is asked: longer than the
	// 300 ms the fence leaves.
	slow := filepath.Join(a.cfg.Home, "on-is-active")
	mustWrite(t, slow, fmt.Sprintf("#!/bin/sh\n[ -e %[1]s/slow.done ] || { touch %[1]s/slow.done; sleep 0.45; }\n", a.cfg.Home))
	if err := os.Chmod(slow, 0o755); err != nil {
		t.Fatal(err)
	}
	// The bucket takes this tick's renewal and none after it.
	cut := func(r *http.Request) {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, leaseKey) {
			dr.down.Store(true)
		}
	}
	dr.after.Store(&cut)
	a.tick(ctx)
	if a.cfg.bbActive() {
		t.Fatal("bb-app was started after its fence had fired, and nothing is left to stop it")
	}
	time.Sleep(a.cfg.Stale)
	if a.cfg.bbActive() {
		t.Fatal("bb-app runs past BBD_STALE on a box that cannot renew")
	}
	// The bucket comes back: the next renewal starts bb-app.
	dr.after.Store(nil)
	dr.down.Store(false)
	a.tick(ctx)
	if !a.cfg.bbActive() {
		t.Fatal("bb-app stayed stopped after the lease was renewed again")
	}
}

// A renewal beside a long step starts bb-app again only when the fence has
// stopped it, when that renewal is still fresh, and when the fence's stop
// has returned. Each of the three could be taken out of heartbeat or
// fenceNow with every other test passing.
func TestHeartbeatStartsOnlyWhatTheFenceStopped(t *testing.T) {
	ctx := context.Background()
	owner := func(t *testing.T) (*Daemon, *door, func() int) {
		_, ms := newTestBucket(t)
		b, dr := newDoor(t, ms)
		a := newTestBox(t, b, "a")
		a.cfg.Stale = 600 * time.Millisecond
		initOwner(t, a)
		a.tick(ctx)
		if !a.cfg.bbActive() {
			t.Fatal("the owner did not start bb-app")
		}
		return a, dr, func() int {
			f, _ := os.ReadFile(filepath.Join(a.cfg.Home, "bb.starts"))
			return strings.Count(string(f), "\n")
		}
	}

	// The answer to the renewal comes after the fence of that renewal
	// should have fired. bb-app is not started on it, not even to be
	// stopped again by ensureBB.
	t.Run("the renewal was answered too late", func(t *testing.T) {
		a, dr, starts := owner(t)
		if err := a.cfg.stopBB(); err != nil {
			t.Fatal(err)
		}
		a.fenced.Store(true) // as the fence leaves it
		late := func(r *http.Request) {
			if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, leaseKey) {
				time.Sleep(a.cfg.Stale/2 + a.cfg.Stale/6)
			}
		}
		dr.after.Store(&late)
		before := starts()
		if err := a.heartbeat(ctx); err != nil {
			t.Fatal(err)
		}
		dr.after.Store(nil)
		if a.cfg.bbActive() || starts() != before {
			t.Fatalf("bb-app was started %d times on a renewal that was answered after its fence", starts()-before)
		}
	})

	// bb-app is down and the fence did not do it: someone stopped it by
	// hand during a pass. The renewals beside the pass do not ask systemctl
	// about it; the next tick starts it, as it always has.
	t.Run("bb-app is down for another reason", func(t *testing.T) {
		a, _, starts := owner(t)
		if err := a.cfg.stopBB(); err != nil {
			t.Fatal(err)
		}
		before := starts()
		if err := a.heartbeat(ctx); err != nil {
			t.Fatal(err)
		}
		if a.cfg.bbActive() || starts() != before {
			t.Fatal("a renewal beside a step started a bb-app the fence had not stopped")
		}
		a.tick(ctx)
		if !a.cfg.bbActive() {
			t.Fatal("the tick did not start bb-app")
		}
	})

	// The fence's stop takes a while, and bb-app is up until it ends. A
	// renewal the bucket takes meanwhile finds bb-app running and has
	// nothing to start. The mark has to be there after the stop, for the
	// renewal after it: set before the stop, the first renewal cleared it.
	t.Run("the fence's stop is still running", func(t *testing.T) {
		a, dr, _ := owner(t)
		home := a.cfg.Home
		hook := filepath.Join(home, "on-stop")
		mustWrite(t, hook, fmt.Sprintf("#!/bin/sh\necho active >%[1]s/bb.state\ntouch %[1]s/stopping\nsleep 0.4\necho inactive >%[1]s/bb.state\ntouch %[1]s/stopped\n", home))
		if err := os.Chmod(hook, 0o755); err != nil {
			t.Fatal(err)
		}
		waitFor := func(name string) {
			t.Helper()
			for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
				if _, err := os.Stat(filepath.Join(home, name)); err == nil {
					return
				}
				if time.Now().After(deadline) {
					t.Fatalf("%s never appeared", name)
				}
			}
		}
		dr.down.Store(true)
		stepEnd, stepDone := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(stepDone)
			a.keepLease(ctx, func(context.Context) error { <-stepEnd; return nil })
		}()
		waitFor("stopping") // the fence has fired
		dr.down.Store(false)
		waitFor("stopped")
		os.Remove(hook)
		for deadline := time.Now().Add(3 * time.Second); !a.cfg.bbActive() && time.Now().Before(deadline); {
			time.Sleep(10 * time.Millisecond)
		}
		back := a.cfg.bbActive()
		close(stepEnd)
		<-stepDone
		if !back {
			t.Fatal("bb-app stayed stopped after the fence's stop, though the lease was being renewed again")
		}
	})
}
