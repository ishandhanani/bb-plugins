package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

const leaseKey = "lease.json"

// leaseTimeout bounds one lease read or write. The lease is a few hundred
// bytes, so anything slower is a stalled connection, and a tick stuck on one
// neither renews nor notices a takeover.
var leaseTimeout = 20 * time.Second

// takePoll is how often a waiting `take` re-reads the lease.
var takePoll = 2 * time.Second

var errStop = errors.New("lease no longer ours")

type Daemon struct {
	cfg *Config
	b   *Bucket
	sy  *Syncer
	log *slog.Logger

	owned bool
	lease *Lease
	etag  string
	// renewedAt is when this box sent its last renewal that the bucket
	// took, by this box's clock. fence stops bb-app when it fires; see
	// armFence.
	renewedAt time.Time
	fence     *time.Timer
	// fenced says the fence has stopped bb-app and nothing has started it
	// again yet; see ensureBB.
	fenced atomic.Bool
	// releasing is set for as long as release runs. It stopped bb-app as
	// its first step, and the renewals beside its steps start nothing.
	releasing bool

	manifest *Manifest
	metag    string
	lastPass time.Time
	lastGC   time.Time
	uploadAt time.Time

	// The bb-app version this box runs, as last read from its unit.
	ver   string
	verAt time.Time
}

func newDaemon(cfg *Config, b *Bucket, log *slog.Logger) *Daemon {
	return &Daemon{cfg: cfg, b: b, log: log, sy: newSyncer(cfg.Home, cfg.State, b, log)}
}

func (d *Daemon) bbDB() string { return filepath.Join(d.cfg.Home, ".bb", "bb.db") }

func (d *Daemon) getLease(ctx context.Context) (*Lease, string, error) {
	ctx, cancel := context.WithTimeout(ctx, leaseTimeout)
	defer cancel()
	var l Lease
	etag, age, err := d.b.GetJSONAge(ctx, leaseKey, &l)
	if err != nil {
		return nil, "", err
	}
	l.age = age
	return &l, etag, nil
}

// putLease is the only lease write. It is a compare-and-swap on etag, or a
// create when there is no lease yet; a write with neither condition would
// overwrite another box's lease, so it is refused here.
func (d *Daemon) putLease(ctx context.Context, l *Lease, etag string, create bool) (string, error) {
	if etag == "" && !create {
		return "", errors.New("lease write without an ETag to match")
	}
	ctx, cancel := context.WithTimeout(ctx, leaseTimeout)
	defer cancel()
	// Indented, unlike the manifest: lease.json is small, it is the object
	// a person looks at, and the e2e scripts grep it.
	j, _ := json.MarshalIndent(l, "", " ")
	return d.b.Put(ctx, leaseKey, bytes.NewReader(j), int64(len(j)), etag, create)
}

// ownVersion is the bb-app version this box runs. The owner writes it into
// the lease so `take` compares against what migrated bb.db last, not against
// what ran when the tenure began. It is re-read once per UploadEvery (always
// when fresh is set); on a failed read the last known value stands.
func (d *Daemon) ownVersion(fresh bool) string {
	if fresh || d.ver == "" || time.Since(d.verAt) >= d.cfg.UploadEvery {
		if v, err := d.cfg.bbVersion(); err != nil {
			d.log.Warn("read bb-app version", "err", err)
		} else {
			d.ver = v
		}
		d.verAt = time.Now()
	}
	return d.ver
}

func (d *Daemon) renew(ctx context.Context) error {
	nl := *d.lease
	nl.RenewedAt = time.Now().UTC()
	nl.ReturnedBy = ""
	if v := d.ownVersion(false); v != "" {
		nl.BBVersion = v
	}
	// uploadAt may be from an earlier tenure on this box; never move it back.
	if d.uploadAt.After(nl.LastUploadAt) {
		nl.LastUploadAt = d.uploadAt
	}
	sent := time.Now()
	etag, err := d.putLease(ctx, &nl, d.etag, false)
	if err != nil {
		return err
	}
	d.lease, d.etag, d.renewedAt = &nl, etag, sent
	d.armFence(sent, 0)
	return nil
}

// armFence starts, or starts again, the countdown to this owner's own
// fence: bb-app is stopped half of cfg.Stale after from, the time its last
// renewal was sent, unless a later renewal arms the fence again first.
//
// A `take` on another box goes ahead, with no --force, when it has seen no
// renewal for cfg.Stale. An owner that is cut off from the bucket cannot
// learn of it, and bb-app would run on both boxes. So it must be down here
// before that, and the second half of cfg.Stale is for the stop to finish.
// The renewal the bucket takes again starts bb-app again, from a tick or
// beside a long step (ensureBB); if the lease was taken meanwhile, the read
// before that renewal finds it lost.
//
// It is a timer and not a check where a lease read or renewal fails: a read
// that hangs returns after leaseTimeout and the next one comes cfg.Renew
// later, either of which may be longer than what is left. Time is counted
// from when the renewal was sent, which is no later than the time the bucket
// gives the lease, which is what `take` counts from.
//
// atLeast is the least time the fence leaves, for the one case in which the
// count does not start at a renewal of this process; see tick.
func (d *Daemon) armFence(from time.Time, atLeast time.Duration) {
	wait := max(d.cfg.Stale/2-time.Since(from), atLeast)
	if d.fence == nil {
		d.fence = time.AfterFunc(wait, d.fenceNow)
		return
	}
	d.fence.Reset(wait)
}

// disarmFence is for a box that no longer holds the lease: bb-app is
// stopped there by other means, and a `take` on it may start it again.
func (d *Daemon) disarmFence() {
	if d.fence != nil {
		d.fence.Stop()
		d.fence = nil
	}
}

// fenceNow runs on the timer's goroutine and touches nothing a tick owns.
func (d *Daemon) fenceNow() {
	if d.cfg.bbActive() {
		d.log.Error("lease not renewed for half of BBD_STALE; stopping bb-app until it is", "stale", d.cfg.Stale)
	}
	if err := d.cfg.stopBB(); err != nil {
		d.log.Error("stop bb", "err", err)
	}
	// After the stop, so that a renewal which comes in while bb-app is
	// still going down does not find it running and leave it at that.
	d.fenced.Store(true)
}

// ensureBB starts bb-app if it is not running. The caller has just renewed a
// lease that is this box's and is not being released, and has seen that the
// renewal is not yet half of cfg.Stale old.
//
// That was before systemctl was asked, twice, and the fence of that renewal
// is a timer on another goroutine. If it fires in between, it finds bb-app
// down, or stops it, and is spent; the start then lands with no fence
// armed, and bb-app runs on until the bucket takes another renewal. So the
// time is looked at once more when the start has returned, and past it
// bb-app is stopped here. When this returns, either the timer is still to
// fire or bb-app is down. The mark is cleared before that look and not
// after it, so that a fence firing later still leaves its own.
func (d *Daemon) ensureBB(why string) {
	if !d.cfg.bbActive() {
		d.log.Info(why, "epoch", d.lease.Epoch)
		if err := d.cfg.startBB(); err != nil {
			d.log.Error("start bb", "err", err)
			return
		}
	}
	d.fenced.Store(false)
	if time.Since(d.renewedAt) >= d.cfg.Stale/2 {
		d.log.Error("the fence fired while bb-app was being started; stopping it again until the lease is renewed")
		if err := d.cfg.stopBB(); err != nil {
			d.log.Error("stop bb", "err", err)
		}
		d.fenced.Store(true)
	}
}

// heartbeat is one renewal while a long step runs. It re-reads the lease and
// returns errStop when the lease is no longer ours. A takeover request that
// arrives or is withdrawn meanwhile does not stop the step: the lease is
// still ours, what the step uploads still counts, and the next tick acts on
// the request.
func (d *Daemon) heartbeat(ctx context.Context) error {
	l, etag, err := d.getLease(ctx)
	if err != nil {
		return nil // a blip; keep going (the fence timer is counting)
	}
	a := decide(l, d.cfg.Host, loadLocal(d.cfg.State))
	if a != actOwn && a != actRelease {
		return fmt.Errorf("%w (%s)", errStop, a)
	}
	d.lease, d.etag = l, etag
	if err := d.renew(ctx); err != nil {
		if !errors.Is(err, errPrecondition) && ctx.Err() == nil {
			d.log.Warn("renew", "err", err)
		}
		return nil
	}
	// The fence fired while this step ran, and the bucket has taken a
	// renewal again. bb-app comes back now: the step can be a first pass
	// of gigabytes, and the next tick is at its end. The conditions are
	// the tick's: nobody has asked for the lease, and the renewal was not
	// answered too late to count. And the step is not one of a release.
	// The lease as just read does not say that: the box that asked can
	// withdraw during the final pass and ask again before it ends, and the
	// release then goes through, with bb-app started in between.
	if a == actOwn && !d.releasing && d.fenced.Load() && time.Since(d.renewedAt) < d.cfg.Stale/2 {
		d.ensureBB("lease renewed; starting bb-app again")
	}
	return nil
}

// keepLease runs fn and renews the lease every cfg.Renew until it returns,
// so that one long step (a pack PUT, a large file, compaction, a slow
// bb-app stop) cannot make a live owner look silent to `take`. The moment the
// lease is not ours, fn's context is cancelled and keepLease returns errStop,
// so nothing more is written to the bucket.
//
// The renewing goroutine owns d.lease and d.etag while fn runs: fn must not
// touch them, nor anything renew reads. When keepLease returns they are the
// lease as last read, takeover request included.
func (d *Daemon) keepLease(ctx context.Context, fn func(context.Context) error) error {
	fctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(d.cfg.Renew)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
			}
			// On the caller's context: a renewal that is in flight when fn
			// returns finishes, so d.etag is never left behind the bucket.
			if err := d.heartbeat(ctx); err != nil {
				cancel(err)
				return
			}
		}
	}()
	err := fn(fctx)
	close(stop)
	<-done
	if cause := context.Cause(fctx); errors.Is(cause, errStop) {
		return cause
	}
	return err
}

func (d *Daemon) loadManifest(ctx context.Context) error {
	m, etag, err := loadManifest(ctx, d.b)
	if err != nil {
		return err
	}
	d.manifest, d.metag = m, etag
	// What the syncer holds about bb.db belongs to the manifest it last
	// published or restored. This one may be another: a write of ours that
	// landed without its answer, or another box's.
	d.sy.forgetBBDB()
	return nil
}

// uploadPass runs one upload pass under keepLease.
func (d *Daemon) uploadPass(ctx context.Context) error {
	epoch := d.lease.Epoch
	var n int
	err := d.keepLease(ctx, func(ctx context.Context) error {
		if d.manifest == nil {
			if err := d.loadManifest(ctx); err != nil {
				return err
			}
		}
		var err error
		n, err = d.sy.Upload(ctx, d.manifest, &d.metag, epoch, func() error { return context.Cause(ctx) })
		return err
	})
	d.lastPass = time.Now()
	if n > 0 {
		d.uploadAt = time.Now().UTC()
	}
	if errors.Is(err, errPrecondition) || errors.Is(err, errManifestWrite) {
		// Someone else wrote the manifest, or our own write failed in a
		// way that does not say whether it landed. Re-read before the next
		// pass: a pass built on a manifest the bucket has moved past is
		// refused, and by then it has written down, as the chain it is
		// about to publish, a Devin delta that does not continue the one
		// that did land. A crash there would replay that one on take-back.
		d.manifest = nil
	}
	return err
}

func (d *Daemon) maintainPacks(ctx context.Context) {
	if d.manifest == nil {
		return
	}
	epoch := d.lease.Epoch
	d.keepLease(ctx, func(ctx context.Context) error {
		// Pruning deletes every pack d.manifest does not name. If anything
		// has written manifest.json since we read or wrote it (an owner
		// that was replaced can still land one write), ours is out of date
		// and the packs it lacks are live.
		var cur Manifest
		if etag, err := d.b.GetJSON(ctx, manifestKey, &cur); err != nil || etag != d.metag {
			d.manifest = nil
			return nil
		}
		if _, err := d.sy.compactPacks(ctx, d.manifest, &d.metag, epoch, d.sy.bbRecipe); err != nil {
			d.log.Warn("compact packs", "err", err)
			// No pruning after a failed compaction. Its manifest write may
			// have landed all the same, and the manifest in hand would
			// then lack the pack it just wrote. Read the manifest again.
			d.manifest = nil
			return nil
		}
		if n, err := prunePacks(ctx, d.b, d.manifest, epoch, 5*time.Minute); err != nil {
			d.log.Warn("prune packs", "err", err)
		} else if n > 0 {
			d.log.Info("pruned packs", "deleted", n)
		}
		return nil
	})
	d.lastGC = time.Now()
}

// release hands the lease to the box that asked. Each step is safe to
// repeat, so a failure just means the next tick tries again.
func (d *Daemon) release(ctx context.Context) error {
	to := d.lease.TakeoverBy
	d.log.Info("takeover requested", "by", to)
	// Set before the first renewal beside a step of ours, and cleared when
	// the last one has ended; see heartbeat.
	d.releasing = true
	defer func() { d.releasing = false }()
	// Stopping bb-app can take as long as the unit's stop timeout.
	if err := d.keepLease(ctx, func(context.Context) error { return d.cfg.stopBB() }); err != nil {
		return err
	}
	if err := d.uploadPass(ctx); err != nil {
		return fmt.Errorf("final upload: %w", err)
	}
	// bb-app is stopped, so nothing is in flux: an item the pass could not
	// read is a newer copy the taker would not get. Keep the lease and let
	// the next tick try again.
	if f := d.sy.failed; len(f) > 0 {
		return fmt.Errorf("final upload could not read %d items (%s)", len(f), strings.Join(f[:min(len(f), 3)], "; "))
	}
	d.sy.flushCache()
	// The lease was renewed all through the pass, so it is current. If the
	// request is gone, the taker gave up while we uploaded: releasing now
	// would leave bb-app down on both boxes. The pass still counted.
	if d.lease.TakeoverBy != to {
		d.log.Info("takeover withdrawn during the final upload; keeping the lease", "by", to)
		return nil
	}
	nl := *d.lease
	nl.State, nl.ReleasedTo, nl.TakeoverBy, nl.TakeoverAt = stateReleased, to, "", time.Time{}
	nl.RenewedAt = time.Now().UTC()
	// bb-app is stopped now, so this is the version that last opened bb.db.
	if v := d.ownVersion(true); v != "" {
		nl.BBVersion = v
	}
	if d.uploadAt.After(nl.LastUploadAt) {
		nl.LastUploadAt = d.uploadAt
	}
	if _, err := d.putLease(ctx, &nl, d.etag, false); err != nil {
		return fmt.Errorf("write released lease: %w", err)
	}
	if err := saveLocal(d.cfg.State, Local{Epoch: nl.Epoch}); err != nil {
		return err
	}
	d.owned = false
	// The fence is for an owner. The next tick would disarm it, but only
	// if it can read the lease; left armed, it fires on a box that has
	// released, under a bb-app that a take here may have started since.
	d.disarmFence()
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
		if d.owned || loc.Held {
			// bb-app runs here, or did when bbd last saw the lease. A bbd
			// that started while cut off does not know when the lease was
			// last renewed; it counts from here.
			if d.fence == nil {
				d.armFence(time.Now(), 0)
			}
			return d.cfg.Renew
		}
		return d.cfg.Poll
	}
	if errors.Is(err, errNotFound) {
		l = nil
	}
	a := decide(l, d.cfg.Host, loc)
	if a != actOwn && a != actRelease {
		d.disarmFence()
	}
	switch a {
	case actIdle:
		d.owned = false
		if loadLocal(d.cfg.State) != loc {
			return 0 // a take just finished; look again
		}
		if l != nil && l.ReturnedBy != "" && l.State == stateHeld && l.Owner == d.cfg.Host && l.Epoch == loc.Epoch && !loc.Lost {
			// We released this lease and the box we released it to gave it
			// back without taking it. It wrote nothing to the bucket, so
			// what we uploaded before releasing is still the latest state
			// and this box still has it: pick the tenure up again.
			d.log.Info("lease given back; resuming", "by", l.ReturnedBy, "epoch", l.Epoch)
			if err := saveLocal(d.cfg.State, heldLocal(loc.Epoch)); err != nil {
				d.log.Error("save local state", "err", err)
				return d.cfg.Poll
			}
			return 0
		}
		// Stop it whether or not it is active: a unit that is failing and
		// restarting is not "active" at the moment we ask, yet comes up.
		if d.cfg.bbActive() {
			d.log.Info("not the owner; stopping bb-app")
		}
		if err := d.cfg.stopBB(); err != nil {
			d.log.Error("stop bb", "err", err)
		}
		return d.cfg.Poll
	case actLost, actFinish:
		if a == actLost {
			owner, epoch := "<none>", int64(0)
			if l != nil {
				owner, epoch = l.Owner, l.Epoch
			}
			d.log.Error("lease lost; stopping bb and uploads", "lease_owner", owner, "lease_epoch", epoch, "our_epoch", loc.Epoch)
		}
		if err := d.cfg.stopBB(); err != nil {
			d.log.Error("stop bb", "err", err)
		}
		d.owned = false
		d.manifest = nil
		// Stopping bb-app can take a while. A `bbd take` on this box that
		// finished meanwhile has written a newer record than the one this
		// tick decided on; writing ours over it would make the next tick
		// stop the bb-app that take just started.
		if loadLocal(d.cfg.State) != loc {
			return 0
		}
		saveLocal(d.cfg.State, Local{Epoch: loc.Epoch, Lost: a == actLost})
		return d.cfg.Poll
	case actRelease:
		d.lease, d.etag = l, etag
		if err := d.release(ctx); err != nil {
			d.log.Error("release", "err", err)
			// Keep the lease fresh so the taker knows we are alive and working.
			d.renew(ctx)
		} else if d.owned {
			return 0 // not released after all: the request was withdrawn
		}
		return d.cfg.Renew
	}
	// actOwn
	d.lease, d.etag = l, etag
	if loc.Boot != bootID() {
		// The first time since a reboot that the lease is seen to be ours.
		// Unless the lease read took so long that a `bbd take` on this box
		// finished meanwhile: its record is newer than the one this tick
		// decided on, and must stay.
		if loadLocal(d.cfg.State) != loc {
			return 0
		}
		if err := saveLocal(d.cfg.State, heldLocal(loc.Epoch)); err != nil {
			d.log.Warn("save local state", "err", err)
		}
	}
	if !d.owned {
		// A new tenure: `take` just rewrote the hash cache on disk, so
		// drop ours and read the manifest fresh.
		d.sy, d.manifest = newSyncer(d.cfg.Home, d.cfg.State, d.b, d.log), nil
		d.owned = true
		d.lastGC = time.Now()
		// The lease was last written by `take` on this box or by an
		// earlier bbd, as long ago as the bucket says. That can be past
		// half of BBD_STALE already: bbd was down for a minute, or take's
		// restores after its lease write took one. The bucket is in reach,
		// the lease is still ours, and the renewal below is about to say
		// so; it gets the time one lease request may take before the fence
		// fires, so that bbd coming back does not take bb-app down and up.
		d.armFence(time.Now().Add(-max(l.age, 0)), min(leaseTimeout, d.cfg.Stale/4))
	}
	if err := d.renew(ctx); err != nil {
		if errors.Is(err, errPrecondition) {
			return 0 // someone wrote the lease (a takeover?); re-read now
		}
		d.log.Warn("renew", "err", err)
		return d.cfg.Renew
	}
	if time.Since(d.renewedAt) >= d.cfg.Stale/2 {
		// The answer took so long that the fence has fired, and the other
		// box counts from when the bucket took the write. Renew again
		// before anything is started or sent.
		return 0
	}
	// Only under a lease just renewed: the fence may have stopped bb-app,
	// and the lease may have been taken since.
	d.ensureBB("owner; starting bb-app")
	if time.Since(d.lastPass) >= d.cfg.UploadEvery {
		if err := d.uploadPass(ctx); err != nil {
			d.log.Warn("upload pass", "err", err)
			if errors.Is(err, errStop) {
				return 0
			}
		}
		if by := d.lease.TakeoverBy; by != "" && by != d.cfg.Host {
			return 0 // a takeover was asked for during the pass; release now
		}
	}
	if time.Since(d.lastGC) >= time.Hour {
		d.maintainPacks(ctx)
	}
	return d.cfg.Renew
}

func (d *Daemon) Run(ctx context.Context) {
	// bbd leaves bb-app as it is on its way out, and a fence that fired
	// after that would not.
	defer d.disarmFence()
	d.log.Info("bbd running", "host", d.cfg.Host, "home", d.cfg.Home)
	// A bbd that was killed mid-pass leaves its pack temp files behind,
	// and a pack temp can be gigabytes. Nothing else of ours is
	// kept there, and a writer that still has one open keeps its file.
	os.RemoveAll(filepath.Join(d.cfg.State, "tmp"))
	statePath := filepath.Join(d.cfg.State, "state.json")
	for {
		wait := d.tick(ctx)
		// While idle, also wake when `take` rewrites local state, so the
		// new owner starts syncing within a couple of seconds.
		before := statFP(statePath)
		for end := time.Now().Add(wait); time.Now().Before(end); {
			step := min(2*time.Second, time.Until(end))
			select {
			case <-ctx.Done():
				d.log.Info("shutting down")
				d.sy.flushCache()
				// Leave bb alone: restarting bbd must not take bb down.
				return
			case <-time.After(step):
			}
			if statFP(statePath) != before {
				break
			}
		}
	}
}

// lockTake lets one `bbd take` run on a box at a time. A second one would
// read the lease the first has asked for or been given, and on its way out
// undo it: clear the request, or hand the released lease back to the owner
// while the first is still restoring from it.
func lockTake(state string) (unlock func(), err error) {
	if err := os.MkdirAll(state, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(state, "take.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, errors.New("another `bbd take` is running on this box")
	}
	return func() { f.Close() }, nil
}

func (d *Daemon) Take(ctx context.Context, force bool) error {
	unlock, err := lockTake(d.cfg.State)
	if err != nil {
		return err
	}
	defer unlock() // after the deferred undo below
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
	// The owner keeps its running version in the lease; an older bb-app
	// here could not read the bb.db it has migrated.
	sameVersion := func(l *Lease) error {
		if l.BBVersion != "" && l.BBVersion != ver {
			return fmt.Errorf("bb-app version differs: owner %s runs %s, this box has %s; install the same version first", l.Owner, l.BBVersion, ver)
		}
		return nil
	}
	if err := sameVersion(l); err != nil {
		return err
	}
	epoch := l.Epoch
	// Start counting the owner's silence before we write anything: our own
	// takeover request makes the lease object new again.
	watch := watchOwner(l)

	// From here the lease may come to carry our takeover request, or be
	// released to us. However take ends without the lease (timeout, Ctrl-C,
	// a failed read or restore), that has to be undone: the owner would
	// otherwise stop bb-app for, or stay released to, a box that is no
	// longer taking, and bb would be down on both.
	took := false
	defer func() {
		if took {
			return
		}
		if err := d.withdraw(epoch); err != nil {
			fmt.Fprintf(os.Stderr, "bbd: could not undo this take in the lease: %v\nbbd: the owner may still be waiting on it, or the lease may be released to this box, with bb-app down on both. Check `bbd status` and run `bbd take` again when the bucket can be reached\n", err)
		}
	}()

	// Ask the owner to let go. A lease that names this box but is not held
	// locally has nobody to answer, so there is nothing to ask.
	if l.State == stateHeld && l.Owner != me {
		for {
			nl := *l
			nl.TakeoverBy, nl.TakeoverAt = me, time.Now().UTC()
			etag2, err := d.putLease(ctx, &nl, etag, false)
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

	// restore makes this box match the manifest the bucket holds.
	restore := func() error {
		if err := d.loadManifest(ctx); err != nil {
			return err
		}
		// Before bb.db is touched: a manifest that names a path it may
		// not is refused whole.
		if err := checkManifest(d.manifest); err != nil {
			return err
		}
		dl, tot, err := d.sy.restoreBBDB(ctx, d.manifest.BBDB)
		if err != nil {
			return err
		}
		fmt.Printf("restored bb.db (%d/%d blocks downloaded)\n", dl, tot)
		fmt.Printf("restoring %d files and sessions\n", len(d.manifest.Files))
		if err := d.sy.ApplyFiles(ctx, d.manifest); err != nil {
			// --force may accept items that could not be put in place. It
			// never accepts a tree that was not restored: the first upload
			// from here would publish this box's old tree as the truth.
			if !errors.Is(err, errPartialRestore) {
				return fmt.Errorf("%w; nothing taken, bb-app left stopped", err)
			}
			if !force {
				return fmt.Errorf("%w; nothing taken, bb-app left stopped (use --force to take anyway)", err)
			}
			fmt.Fprintf(os.Stderr, "bbd: warning: %v (logged above); taking anyway because of --force. Those items keep this box's copy, which the next upload publishes\n", err)
		}
		return nil
	}

	deadline := time.Now().Add(d.cfg.TakeWait)
	var nl *Lease
	for attempt := 0; ; attempt++ {
		for {
			ok, why := takeReady(l, watch.quiet(l), d.cfg.Stale, force || l.Owner == me)
			if ok {
				fmt.Println("taking:", why)
				break
			}
			// TakeWait is what an owner that is alive gets to release. One
			// that has not renewed once since we began watching may be
			// dead, and the only way to tell is to watch it for BBD_STALE.
			// Giving up earlier would also start the count again: our own
			// request and its withdrawal rewrite the lease object, so the
			// next take would see it as new.
			if time.Now().After(deadline) && watch.renewed {
				return fmt.Errorf("%s did not release within %s; it may be busy uploading, or its final upload is failing (see its bbd log). Retry, or use --force if it is gone", l.Owner, d.cfg.TakeWait)
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(takePoll):
			}
			if l, etag, err = d.getLease(ctx); err != nil {
				return err
			}
			if l.Epoch != epoch {
				return fmt.Errorf("lease moved to %s epoch %d while waiting", l.Owner, l.Epoch)
			}
		}

		// Again, on the lease we are about to take: the owner may have
		// upgraded since we asked, and a release carries a fresh reading.
		if err := sameVersion(l); err != nil {
			return err
		}
		if err := d.cfg.stopBB(); err != nil {
			return err
		}
		if err := restore(); err != nil {
			return err
		}

		// The compare-and-swap against the lease we decided on is what
		// makes the restore count: if the owner wrote anything since (say
		// it finished releasing after we gave up on it), what we restored
		// may be older than what it uploaded, so restore again.
		nl = nextLease(l, me, ver, time.Now().UTC())
		_, err = d.putLease(ctx, nl, etag, false)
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
	took = true // the lease is ours; there is nothing left to undo

	// Fence the manifest. An owner that was taken over rather than released
	// may still be inside a pass, holding the ETag of the manifest we just
	// restored, and manifest.json is guarded by that ETag alone. Writing it
	// once from here makes that ETag stale, so the old owner's PUT fails.
	// If ours fails instead, the old owner got in first: what it published
	// is newer than what we restored, so restore again and retry.
	for attempt := 0; ; attempt++ {
		fenced := *d.manifest
		fenced.Epoch = nl.Epoch
		metag, err := d.b.PutJSON(ctx, manifestKey, &fenced, d.metag, false)
		if err == nil {
			d.manifest, d.metag = &fenced, metag
			break
		}
		if !errors.Is(err, errPrecondition) || attempt >= 2 {
			return fmt.Errorf("fence manifest: %w; the lease is taken but bb-app is not started, run take again", err)
		}
		fmt.Println("the previous owner published after the restore; restoring again")
		if err := restore(); err != nil {
			return err
		}
		// Unless it was not the previous owner: a manifest from a later
		// epoch means another take has the lease by now.
		if d.manifest.Epoch > nl.Epoch {
			return fmt.Errorf("the lease was taken again during this take (manifest is at epoch %d, this take got epoch %d); bb-app is not started", d.manifest.Epoch, nl.Epoch)
		}
	}
	// The restores above took time. Start bb-app only if the lease is still
	// the one this take wrote; after this, the daemon's renewals watch it.
	// The lease is ours by now and the old owner has stopped, so a read
	// that fails is tried again: giving up here leaves bb down on both.
	var cur *Lease
	for attempt := 0; ; attempt++ {
		if cur, _, err = d.getLease(ctx); err == nil || attempt >= 4 {
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(takePoll):
		}
	}
	if err != nil {
		return fmt.Errorf("re-read lease before starting bb-app: %w; the lease is taken but bb-app is not started, run take again", err)
	} else if cur.Owner != me || cur.Epoch != nl.Epoch {
		return fmt.Errorf("the lease was taken again during this take (now %s epoch %d); bb-app is not started", cur.Owner, cur.Epoch)
	}
	if err := saveLocal(d.cfg.State, heldLocal(nl.Epoch)); err != nil {
		return err
	}
	fmt.Println("took lease, epoch", nl.Epoch)
	// No pruning here: the manifest in hand was read before the restore,
	// and an owner that was taken over rather than released may have
	// published since. The daemon prunes with the manifest it holds.
	return d.cfg.startBB()
}

// withdraw undoes what a take that gave up left in the lease, so the owner
// goes back to normal instead of waiting on us. A request the owner has not
// answered is cleared. A lease the owner has already released to us is given
// back to it, held, and its daemon resumes. It runs on its own context: the
// usual way here is Ctrl-C, which cancelled the one take ran on. It needs
// the bucket, and returns an error when the lease may still be as take left
// it.
func (d *Daemon) withdraw(epoch int64) error {
	ctx, cancel := context.WithTimeout(context.Background(), leaseTimeout)
	defer cancel()
	me := d.cfg.Host
	// The owner renews every few seconds, so the swap can lose a race or two.
	for range 3 {
		l, etag, err := d.getLease(ctx)
		if err != nil {
			return err
		}
		if l.Epoch != epoch {
			return nil
		}
		back := false
		switch {
		case l.State == stateHeld && l.TakeoverBy == me:
			l.TakeoverBy, l.TakeoverAt = "", time.Time{}
		case l.State == stateReleased && l.ReleasedTo == me && l.Owner != me:
			l.State, l.ReleasedTo, l.ReturnedBy, back = stateHeld, "", me, true
		default:
			return nil
		}
		_, err = d.putLease(ctx, l, etag, false)
		if err == nil {
			if back {
				fmt.Printf("gave the lease back to %s\n", l.Owner)
			}
			return nil
		}
		if !errors.Is(err, errPrecondition) {
			return err
		}
	}
	return errors.New("the lease kept changing")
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
	fmt.Println("uploading bb.db, files, and sessions")
	if err := d.loadManifest(ctx); err != nil {
		return err
	}
	// A manifest.json an earlier run left carries the epoch of the tenure
	// that wrote it, and an upload under an earlier epoch than that is
	// refused as an old owner's. This tenure is the one after it: epoch 1
	// in an empty bucket.
	l := &Lease{Owner: d.cfg.Host, Epoch: d.manifest.Epoch + 1, State: stateHeld, BBVersion: ver}
	// No lease exists yet, so there is nothing to renew mid-pass.
	if _, err := d.sy.Upload(ctx, d.manifest, &d.metag, l.Epoch, func() error { return nil }); err != nil {
		return err
	}
	// A pass that finds nothing to send writes no manifest. The one an
	// earlier run left must carry this tenure's epoch all the same, as
	// after a take: until it does, a box that still runs under the old
	// tenure holds a current ETag and an epoch that is not refused.
	if d.manifest.Epoch != l.Epoch {
		stamped := *d.manifest
		stamped.Epoch = l.Epoch
		metag, err := d.b.PutJSON(ctx, manifestKey, &stamped, d.metag, false)
		if err != nil {
			return fmt.Errorf("stamp manifest.json with epoch %d: %w; nothing initialized, run init again", l.Epoch, err)
		}
		d.manifest, d.metag = &stamped, metag
	}
	l.RenewedAt, l.LastUploadAt = time.Now().UTC(), time.Now().UTC()
	if _, err := d.putLease(ctx, l, "", true); err != nil {
		return fmt.Errorf("create lease: %w", err)
	}
	if err := saveLocal(d.cfg.State, heldLocal(l.Epoch)); err != nil {
		return err
	}
	fmt.Printf("initialized; this box holds epoch %d\n", l.Epoch)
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
		// The root object is enough here; the file table stays in the packs.
		var m Manifest
		if _, err := d.b.GetJSON(ctx, manifestKey, &m); err == nil {
			var total int64
			for _, sz := range m.PackSizes {
				total += sz
			}
			fmt.Printf("packs:        %d (%.1f MB)\n", len(m.PackSizes), float64(total)/(1024*1024))
		}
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
