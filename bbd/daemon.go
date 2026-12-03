package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/benbjohnson/litestream"
)

const leaseKey = "lease.json"

var errStop = errors.New("lease no longer ours")

type Daemon struct {
	cfg *Config
	b   *Bucket
	sy  *Syncer
	log *slog.Logger

	// Litestream, in process, only while we own the lease.
	store *litestream.Store
	ldb   *litestream.DB

	lease *Lease
	etag  string

	manifest  *Manifest
	metag     string
	lastRenew time.Time
	lastPass  time.Time
	uploadAt  time.Time
}

func newDaemon(cfg *Config, b *Bucket, log *slog.Logger) *Daemon {
	return &Daemon{cfg: cfg, b: b, log: log, sy: newSyncer(cfg.Home, cfg.State, b, log)}
}

func (d *Daemon) bbDB() string { return filepath.Join(d.cfg.Home, ".bb", "bb.db") }

func (d *Daemon) getLease(ctx context.Context) (*Lease, string, error) {
	var l Lease
	etag, err := d.b.GetJSON(ctx, leaseKey, &l)
	if err != nil {
		return nil, "", err
	}
	return &l, etag, nil
}

// --- Litestream ----------------------------------------------------------

// litestreamLog keeps Litestream quiet unless something is wrong.
func (d *Daemon) litestreamLog() *slog.Logger {
	return slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: d.cfg.LitestreamLevel}))
}

// metaDir is Litestream's local bookkeeping for one tenure. It is per epoch
// so a new tenure never resumes positions that belong to an old replica.
func (d *Daemon) metaDir(rel string) string {
	return filepath.Join(d.cfg.State, "litestream", strings.ReplaceAll(rel, "/", "_"))
}

func (d *Daemon) startReplication(ctx context.Context, rel string) error {
	if d.store != nil {
		return nil
	}
	ll := d.litestreamLog()
	db := litestream.NewDB(d.bbDB())
	db.SetMetaPath(d.metaDir(rel))
	// No blocking TRUNCATE checkpoints from Litestream. After bb's VACUUM
	// the WAL is as big as bb.db, and checkpointing that under the write
	// lock takes longer than bb's 5 s busy_timeout, so bb's own writes
	// fail with SQLITE_BUSY (seen in e2e/litestream.sh). PASSIVE
	// checkpoints, Litestream's and bb's, still let the WAL be reused.
	db.TruncatePageN = -1
	client := d.b.replica(rel)
	client.SetLogger(ll)
	db.Replica = litestream.NewReplicaWithClient(db, client)
	store := litestream.NewStore([]*litestream.DB{db}, litestream.DefaultCompactionLevels)
	store.Logger = ll
	db.SetLogger(ll)
	if err := store.Open(ctx); err != nil {
		return fmt.Errorf("litestream: %w", err)
	}
	d.store, d.ldb = store, db
	d.log.Info("replicating bb.db", "to", rel)
	return nil
}

// stopReplication closes Litestream. With sync it flushes to the replica
// first; without, it is a box that lost the lease and must not upload.
func (d *Daemon) stopReplication(sync bool) error {
	if d.store == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if !sync {
		cancel() // Close's final sync fails at once on a dead context.
	}
	err := d.store.Close(ctx)
	d.store, d.ldb = nil, nil
	if !sync {
		return nil
	}
	return err
}

// restoreDB pulls bb.db from a replica into place. bb must be stopped.
func (d *Daemon) restoreDB(ctx context.Context, rel string) error {
	dst := d.bbDB()
	out := dst + ".bbd-restore"
	for _, p := range []string{out, out + "-wal", out + "-shm", out + "-txid"} {
		os.Remove(p)
	}
	client := d.b.replica(rel)
	client.SetLogger(d.litestreamLog())
	if err := client.Init(ctx); err != nil {
		return err
	}
	r := litestream.NewReplicaWithClient(nil, client)
	opt := litestream.NewRestoreOptions()
	opt.OutputPath = out
	opt.IntegrityCheck = litestream.IntegrityCheckQuick
	if err := r.Restore(ctx, opt); err != nil {
		return fmt.Errorf("litestream restore %s: %w", rel, err)
	}
	os.MkdirAll(filepath.Dir(dst), 0o755)
	// The old WAL belongs to the old file; replaying it onto the restored
	// one would corrupt it.
	os.Remove(dst + "-wal")
	os.Remove(dst + "-shm")
	if err := os.Rename(out, dst); err != nil {
		return err
	}
	os.Remove(out + "-txid")
	// Any older tenure's Litestream bookkeeping is now meaningless.
	os.RemoveAll(filepath.Join(d.cfg.State, "litestream"))
	return nil
}

// --- owner duties --------------------------------------------------------

func (d *Daemon) renew(ctx context.Context) error {
	nl := *d.lease
	nl.RenewedAt = time.Now().UTC()
	// uploadAt may be from an earlier tenure on this box; never move it back.
	if d.uploadAt.After(nl.LastUploadAt) {
		nl.LastUploadAt = d.uploadAt
	}
	etag, err := d.b.PutJSON(ctx, leaseKey, &nl, d.etag, false)
	if err != nil {
		return err
	}
	d.lease, d.etag, d.lastRenew = &nl, etag, time.Now()
	return nil
}

// check runs between files in a long upload pass: it keeps the lease
// fresh and stops the pass the moment the lease is not plainly ours.
func (d *Daemon) check(ctx context.Context, want action) func() error {
	return func() error {
		if time.Since(d.lastRenew) < d.cfg.Renew {
			return nil
		}
		l, etag, err := d.getLease(ctx)
		if err != nil {
			return nil // a blip; keep going
		}
		if a := decide(l, d.cfg.Host, loadLocal(d.cfg.State)); a != want {
			return fmt.Errorf("%w (%s)", errStop, a)
		}
		d.lease, d.etag = l, etag
		if err := d.renew(ctx); err != nil && !errors.Is(err, errPrecondition) {
			d.log.Warn("renew", "err", err)
		}
		return nil
	}
}

func (d *Daemon) loadManifest(ctx context.Context) error {
	var m Manifest
	etag, err := d.b.GetJSON(ctx, manifestKey, &m)
	if errors.Is(err, errNotFound) {
		m, etag, err = Manifest{}, "", nil
	}
	if err != nil {
		return err
	}
	if m.Files == nil {
		m.Files = map[string]Entry{}
	}
	d.manifest, d.metag = &m, etag
	return nil
}

func (d *Daemon) uploadPass(ctx context.Context, check func() error) error {
	if d.manifest == nil {
		if err := d.loadManifest(ctx); err != nil {
			return err
		}
	}
	n, err := d.sy.Upload(ctx, d.manifest, &d.metag, d.lease.Epoch, check)
	d.lastPass = time.Now()
	if n > 0 {
		d.uploadAt = time.Now().UTC()
	}
	if errors.Is(err, errPrecondition) {
		// Someone else wrote the manifest; re-read before the next pass.
		d.manifest = nil
	}
	return err
}

// release hands the lease to the box that asked. Each step is safe to
// repeat, so a failure just means the next tick tries again.
func (d *Daemon) release(ctx context.Context) error {
	to := d.lease.TakeoverBy
	d.log.Info("takeover requested", "by", to)
	if err := d.cfg.stopBB(); err != nil {
		return err
	}
	// Opening Litestream here also covers a daemon restarted mid-release:
	// it picks up from its bookkeeping and ships what is left.
	if err := d.startReplication(ctx, d.lease.Replica); err != nil {
		return err
	}
	if err := d.ldb.SyncAndWait(ctx); err != nil {
		return fmt.Errorf("final bb.db sync: %w", err)
	}
	if err := d.uploadPass(ctx, d.check(ctx, actRelease)); err != nil {
		return fmt.Errorf("final upload: %w", err)
	}
	if err := d.stopReplication(true); err != nil {
		return fmt.Errorf("stop litestream: %w", err)
	}
	nl := *d.lease
	nl.State, nl.ReleasedTo, nl.TakeoverBy, nl.TakeoverAt = stateReleased, to, "", time.Time{}
	nl.RenewedAt = time.Now().UTC()
	if d.uploadAt.After(nl.LastUploadAt) {
		nl.LastUploadAt = d.uploadAt
	}
	if _, err := d.b.PutJSON(ctx, leaseKey, &nl, d.etag, false); err != nil {
		return fmt.Errorf("write released lease: %w", err)
	}
	if err := saveLocal(d.cfg.State, Local{Epoch: nl.Epoch}); err != nil {
		return err
	}
	d.manifest = nil
	d.log.Info("released", "to", to, "epoch", nl.Epoch)
	return nil
}

// tick does one round and says how long to sleep.
func (d *Daemon) tick(ctx context.Context) time.Duration {
	// Read local state before the lease: `take` writes the lease first, so
	// seeing its new local state implies we will also see its lease.
	loc := loadLocal(d.cfg.State)
	l, etag, err := d.getLease(ctx)
	if err != nil && !errors.Is(err, errNotFound) {
		d.log.Warn("read lease", "err", err)
		if d.store != nil {
			return d.cfg.Renew
		}
		return d.cfg.Poll
	}
	if errors.Is(err, errNotFound) {
		l = nil
	}
	switch a := decide(l, d.cfg.Host, loc); a {
	case actIdle:
		d.stopReplication(false)
		if loadLocal(d.cfg.State) != loc {
			return 0 // a take just finished; look again
		}
		if d.cfg.bbActive() {
			d.log.Info("not the owner; stopping bb-app")
			if err := d.cfg.stopBB(); err != nil {
				d.log.Error("stop bb", "err", err)
			}
		}
		return d.cfg.Poll
	case actLost, actFinish:
		if a == actLost {
			d.log.Error("lease lost; stopping bb and uploads", "lease_owner", ownerOf(l), "lease_epoch", epochOf(l), "our_epoch", loc.Epoch)
		}
		if err := d.cfg.stopBB(); err != nil {
			d.log.Error("stop bb", "err", err)
		}
		d.stopReplication(false)
		saveLocal(d.cfg.State, Local{Epoch: loc.Epoch, Lost: a == actLost})
		d.manifest = nil
		return d.cfg.Poll
	case actRelease:
		d.lease, d.etag = l, etag
		if err := d.release(ctx); err != nil {
			d.log.Error("release", "err", err)
			// Keep the lease fresh so the taker knows we are alive and working.
			d.renew(ctx)
		}
		return d.cfg.Renew
	}
	// actOwn
	d.lease, d.etag = l, etag
	if d.store == nil {
		// A new tenure: `take` just rewrote the hash cache on disk, so
		// drop ours and read the manifest fresh.
		d.sy, d.manifest = newSyncer(d.cfg.Home, d.cfg.State, d.b, d.log), nil
	}
	if err := d.startReplication(ctx, l.Replica); err != nil {
		d.log.Error("start replication", "err", err)
	}
	if !d.cfg.bbActive() {
		d.log.Info("owner; starting bb-app", "epoch", l.Epoch)
		if err := d.cfg.startBB(); err != nil {
			d.log.Error("start bb", "err", err)
		}
	}
	if err := d.renew(ctx); err != nil {
		if errors.Is(err, errPrecondition) {
			return 0 // someone wrote the lease (a takeover?); re-read now
		}
		d.log.Warn("renew", "err", err)
		return d.cfg.Renew
	}
	if time.Since(d.lastPass) >= d.cfg.UploadEvery {
		if err := d.uploadPass(ctx, d.check(ctx, actOwn)); err != nil {
			d.log.Warn("upload pass", "err", err)
			if errors.Is(err, errStop) {
				return 0
			}
		}
	}
	return d.cfg.Renew
}

func ownerOf(l *Lease) string {
	if l == nil {
		return "<none>"
	}
	return l.Owner
}

func epochOf(l *Lease) int64 {
	if l == nil {
		return 0
	}
	return l.Epoch
}

func (d *Daemon) Run(ctx context.Context) error {
	d.log.Info("bbd running", "host", d.cfg.Host, "home", d.cfg.Home)
	statePath := filepath.Join(d.cfg.State, "state.json")
	for {
		wait := d.tick(ctx)
		// While idle, also wake when `take` rewrites local state, so the
		// new owner starts replicating within a couple of seconds.
		before := statFP(statePath)
		for end := time.Now().Add(wait); time.Now().Before(end); {
			step := min(2*time.Second, time.Until(end))
			select {
			case <-ctx.Done():
				d.log.Info("shutting down")
				// Flush Litestream but leave bb alone: restarting bbd
				// must not take bb down with it.
				return d.stopReplication(true)
			case <-time.After(step):
			}
			if statFP(statePath) != before {
				break
			}
		}
	}
}

// --- take / init ----------------------------------------------------------

func (d *Daemon) Take(ctx context.Context, force bool) error {
	me := d.cfg.Host
	ver, err := d.cfg.bbVersion()
	if err != nil {
		return err
	}
	l, etag, err := d.getLease(ctx)
	if errors.Is(err, errNotFound) {
		return fmt.Errorf("no lease in the bucket; run `bbd init` on the box with the real state")
	} else if err != nil {
		return err
	}
	if decide(l, me, loadLocal(d.cfg.State)) == actOwn {
		fmt.Println("this box already holds the lease (epoch", l.Epoch, ")")
		return d.cfg.startBB()
	}
	if l.BBVersion != "" && l.BBVersion != ver {
		return fmt.Errorf("bb-app version differs: owner %s runs %s, this box has %s; install the same version first", l.Owner, l.BBVersion, ver)
	}
	epoch := l.Epoch

	// Ask the owner to let go. A lease that names this box but is not held
	// locally has nobody to answer, so there is nothing to ask.
	if l.State == stateHeld && l.Owner != me {
		for {
			nl := *l
			nl.TakeoverBy, nl.TakeoverAt = me, time.Now().UTC()
			etag2, err := d.b.PutJSON(ctx, leaseKey, &nl, etag, false)
			if err == nil {
				l, etag = &nl, etag2
				break
			}
			if !errors.Is(err, errPrecondition) {
				return err
			}
			if l, etag, err = d.getLease(ctx); err != nil {
				return err
			}
			if l.Epoch != epoch {
				return fmt.Errorf("lease moved to %s epoch %d while asking", l.Owner, l.Epoch)
			}
		}
		fmt.Printf("asked %s to release (epoch %d)\n", l.Owner, epoch)
	}

	deadline := time.Now().Add(d.cfg.TakeWait)
	var nl *Lease
	for attempt := 0; ; attempt++ {
		for {
			ok, why := takeReady(l, time.Now(), d.cfg.Stale, force || l.Owner == me)
			if ok {
				fmt.Println("taking:", why)
				break
			}
			if time.Now().After(deadline) {
				d.withdraw(ctx, epoch)
				return fmt.Errorf("%s did not release within %s; it may be busy uploading. Retry, or use --force if it is gone", l.Owner, d.cfg.TakeWait)
			}
			time.Sleep(2 * time.Second)
			if l, etag, err = d.getLease(ctx); err != nil {
				return err
			}
			if l.Epoch != epoch {
				return fmt.Errorf("lease moved to %s epoch %d while waiting", l.Owner, l.Epoch)
			}
		}

		if err := d.cfg.stopBB(); err != nil {
			return err
		}
		fmt.Println("restoring bb.db from", l.Replica)
		if err := d.restoreDB(ctx, l.Replica); err != nil {
			return err
		}
		if err := d.loadManifest(ctx); err != nil {
			return err
		}
		fmt.Printf("restoring %d files and sessions\n", len(d.manifest.Files))
		if err := d.sy.Apply(ctx, d.manifest); err != nil && !force {
			return fmt.Errorf("%w; nothing taken, bb-app left stopped (use --force to take anyway)", err)
		}

		// The compare-and-swap against the lease we decided on is what
		// makes the restore count: if the owner wrote anything since (say
		// it finished releasing after we gave up on it), what we restored
		// may be older than what it uploaded, so restore again.
		nl = nextLease(l, me, ver, time.Now().UTC())
		_, err := d.b.PutJSON(ctx, leaseKey, nl, etag, false)
		if err == nil {
			break
		}
		if !errors.Is(err, errPrecondition) {
			return err
		}
		if l, etag, err = d.getLease(ctx); err != nil {
			return err
		}
		if l.Epoch != epoch || attempt >= 2 {
			return fmt.Errorf("lease changed during take (now %s epoch %d %s); run take again", l.Owner, l.Epoch, l.State)
		}
		fmt.Println("lease changed while restoring; restoring again")
	}
	if err := saveLocal(d.cfg.State, Local{Epoch: nl.Epoch, Held: true}); err != nil {
		return err
	}
	fmt.Println("took lease, epoch", nl.Epoch)
	if err := d.cfg.startBB(); err != nil {
		return err
	}
	d.pruneReplicas(ctx, epoch)
	return nil
}

// withdraw clears our takeover request after giving up, so the owner goes
// back to normal instead of waiting on us.
func (d *Daemon) withdraw(ctx context.Context, epoch int64) {
	l, etag, err := d.getLease(ctx)
	if err != nil || l.Epoch != epoch || l.TakeoverBy != d.cfg.Host {
		return
	}
	l.TakeoverBy, l.TakeoverAt = "", time.Time{}
	d.b.PutJSON(ctx, leaseKey, l, etag, false)
}

// pruneReplicas drops Litestream replicas older than the one we restored
// from. That one stays until the next take, as a fallback.
func (d *Daemon) pruneReplicas(ctx context.Context, keepFrom int64) {
	keys, err := d.b.List(ctx, "litestream/")
	if err != nil {
		return
	}
	seen := map[int64]bool{}
	for _, k := range keys {
		e, _, _ := strings.Cut(strings.TrimPrefix(k, "litestream/e"), "/")
		n, err := strconv.ParseInt(e, 10, 64)
		if err == nil && n < keepFrom && !seen[n] {
			seen[n] = true
			if err := d.b.DeletePrefix(ctx, replicaPath(n)); err != nil {
				d.log.Warn("prune replica", "epoch", n, "err", err)
			}
		}
	}
}

func (d *Daemon) Init(ctx context.Context) error {
	ver, err := d.cfg.bbVersion()
	if err != nil {
		return err
	}
	if _, _, err := d.getLease(ctx); err == nil {
		return fmt.Errorf("a lease already exists; use `bbd take` instead")
	} else if !errors.Is(err, errNotFound) {
		return err
	}
	if _, err := os.Stat(d.bbDB()); err != nil {
		return fmt.Errorf("no bb.db here: %w", err)
	}
	l := &Lease{Owner: d.cfg.Host, Epoch: 1, State: stateHeld, BBVersion: ver, Replica: replicaPath(1)}
	d.lease = l
	fmt.Println("uploading bb.db snapshot")
	if err := d.startReplication(ctx, l.Replica); err != nil {
		return err
	}
	if err := d.ldb.SyncAndWait(ctx); err != nil {
		return err
	}
	if err := d.stopReplication(true); err != nil {
		return err
	}
	fmt.Println("uploading files and sessions")
	// No lease exists yet, so there is nothing to renew mid-pass.
	if err := d.uploadPass(ctx, func() error { return nil }); err != nil {
		return err
	}
	l.RenewedAt, l.LastUploadAt = time.Now().UTC(), time.Now().UTC()
	if _, err := d.b.PutJSON(ctx, leaseKey, l, "", true); err != nil {
		return fmt.Errorf("create lease: %w", err)
	}
	if err := saveLocal(d.cfg.State, Local{Epoch: 1, Held: true}); err != nil {
		return err
	}
	fmt.Println("initialized; this box holds epoch 1")
	return nil
}

func (d *Daemon) Status(ctx context.Context) error {
	loc := loadLocal(d.cfg.State)
	l, _, err := d.getLease(ctx)
	if err != nil && !errors.Is(err, errNotFound) {
		return err
	}
	ver, verr := d.cfg.bbVersion()
	if verr != nil {
		ver = "unknown (" + verr.Error() + ")"
	}
	age := func(t time.Time) string {
		if t.IsZero() {
			return "never"
		}
		return fmt.Sprintf("%s (%s ago)", t.Local().Format(time.DateTime), time.Since(t).Round(time.Second))
	}
	if l == nil {
		fmt.Println("lease:        none (run `bbd init`)")
	} else {
		fmt.Printf("owner:        %s (%s)\n", l.Owner, l.State)
		fmt.Printf("epoch:        %d\n", l.Epoch)
		fmt.Printf("last renew:   %s\n", age(l.RenewedAt))
		fmt.Printf("bb version:   %s (this box: %s)\n", l.BBVersion, ver)
		fmt.Printf("last upload:  %s\n", age(l.LastUploadAt))
		fmt.Printf("db replica:   %s\n", l.Replica)
		if l.TakeoverBy != "" {
			fmt.Printf("takeover:     requested by %s %s\n", l.TakeoverBy, age(l.TakeoverAt))
		}
		if l.ReleasedTo != "" && l.State == stateReleased {
			fmt.Printf("released to:  %s\n", l.ReleasedTo)
		}
	}
	state := "standby"
	switch a := decide(l, d.cfg.Host, loc); {
	case a == actOwn || a == actRelease:
		state = "owner"
	case loc.Lost || a == actLost:
		state = "LOST lease (bb stopped until `bbd take`)"
	}
	bb := "stopped"
	if d.cfg.bbActive() {
		bb = "running"
	}
	fmt.Printf("this box:     %s, %s, local epoch %d, bb-app %s\n", d.cfg.Host, state, loc.Epoch, bb)
	return nil
}
