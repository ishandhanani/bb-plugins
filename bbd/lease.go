package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Lease is the one object in the bucket that says which box runs bb. It is
// only ever written with If-Match / If-None-Match, so two boxes that race
// cannot both believe they won: the loser gets 412 and re-reads.
type Lease struct {
	Owner        string    `json:"owner"`
	Epoch        int64     `json:"epoch"`
	State        string    `json:"state"` // "held" or "released"
	RenewedAt    time.Time `json:"renewed_at"`
	BBVersion    string    `json:"bb_version"`
	LastUploadAt time.Time `json:"last_upload_at,omitzero"`
	TakeoverBy   string    `json:"takeover_by,omitempty"`
	TakeoverAt   time.Time `json:"takeover_at,omitzero"`
	ReleasedTo   string    `json:"released_to,omitempty"`
	// ReturnedBy is set by the box a lease was released to when its take
	// failed and it gave the lease back, held, to the owner. The owner's
	// daemon then resumes; its next renewal clears the field.
	ReturnedBy string `json:"returned_by,omitempty"`

	// age is how long ago the bucket says this lease object was written,
	// as of the read that produced it; -1 when unknown. Not stored.
	age time.Duration
}

const (
	stateHeld     = "held"
	stateReleased = "released"
)

// Local is what this box remembers about its own tenure. The epoch is the
// fence: a lease that names us but carries a different epoch is not ours.
type Local struct {
	Epoch int64 `json:"epoch"`
	Held  bool  `json:"held"`
	// Lost is set when we found someone else holding our lease. It only
	// exists so `status` can say why bb is stopped.
	Lost bool `json:"lost,omitempty"`
	// Boot is the boot of this machine in which the lease was last seen to
	// be ours. After a reboot Held is only a memory: the other box may have
	// taken the lease while this one was off.
	Boot string `json:"boot,omitempty"`
}

// bootID names the running boot of this machine, or is "" where the kernel
// does not say.
var bootID = func() string {
	b, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.TrimSpace(string(b))
}

// heldLocal is the record of a lease this box holds, confirmed in this boot.
func heldLocal(epoch int64) Local {
	return Local{Epoch: epoch, Held: true, Boot: bootID()}
}

type action int

const (
	actIdle    action = iota // not ours: keep bb stopped
	actOwn                   // ours: run bb, replicate, renew
	actRelease               // ours, and another box asked for it
	actLost                  // we thought it was ours, it is not: stop now
	actFinish                // our own release finished before we recorded it
)

func (a action) String() string {
	return [...]string{"idle", "own", "release", "lost", "finish"}[a]
}

// decide is the whole ownership rule in one place so it can be unit-tested.
func decide(l *Lease, me string, loc Local) action {
	if !loc.Held {
		return actIdle
	}
	if l == nil {
		// The lease vanished under us. Treat it like losing it rather
		// than recreating it, which could fork the state.
		return actLost
	}
	if l.Owner != me || l.Epoch != loc.Epoch {
		return actLost
	}
	if l.State == stateReleased {
		return actFinish
	}
	if l.TakeoverBy != "" && l.TakeoverBy != me {
		return actRelease
	}
	return actOwn
}

// takeReady says whether `bbd take` may stop waiting for the owner. quiet is
// how long the owner has gone without renewing, as ownerWatch measures it.
func takeReady(l *Lease, quiet, stale time.Duration, force bool) (bool, string) {
	switch {
	case l.State == stateReleased:
		return true, "released by " + l.Owner
	case quiet > stale:
		return true, fmt.Sprintf("owner %s silent for %s", l.Owner, quiet.Round(time.Second))
	case force:
		return true, "forced"
	}
	return false, ""
}

// ownerWatch measures how long the owner has gone without renewing, for a
// `take` that is deciding whether the owner is dead. It never compares this
// box's clock with the owner's: renewed_at is the owner's wall clock, and a
// taker whose clock ran ahead of it would see every lease as silent and skip
// the owner's final upload, while one that ran behind would never see a dead
// owner go stale. The silence is instead the age the bucket gave the lease
// object when the watch began, plus the time this box has watched since.
// renewed_at only tells one renewal from the next; when it changes, the
// owner is alive and the count starts again.
type ownerWatch struct {
	renewedAt time.Time     // the owner's stamp last seen
	since     time.Time     // when this box first saw that stamp
	before    time.Duration // how old the lease already was then
	renewed   bool          // the owner has renewed while we watched
}

func watchOwner(l *Lease) *ownerWatch {
	return &ownerWatch{renewedAt: l.RenewedAt, since: time.Now(), before: max(l.age, 0)}
}

func (w *ownerWatch) quiet(l *Lease) time.Duration {
	if !l.RenewedAt.Equal(w.renewedAt) {
		w.renewedAt, w.since, w.before, w.renewed = l.RenewedAt, time.Now(), 0, true
	}
	return w.before + time.Since(w.since)
}

// nextLease is the lease a successful take writes.
func nextLease(old *Lease, me, version string, now time.Time) *Lease {
	return &Lease{
		Owner:        me,
		Epoch:        old.Epoch + 1,
		State:        stateHeld,
		RenewedAt:    now,
		BBVersion:    version,
		LastUploadAt: old.LastUploadAt,
	}
}

func loadLocal(dir string) Local {
	var l Local
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err == nil {
		_ = json.Unmarshal(b, &l)
	}
	return l
}

func saveLocal(dir string, l Local) error {
	b, _ := json.Marshal(l)
	return writeFileAtomic(filepath.Join(dir, "state.json"), b, 0o600, true)
}

// writeFileAtomic replaces path with b through a temp file and a rename.
// The temp file has a name of its own, because the daemon and a `bbd take`
// on the same box both write state.json. durable syncs the data before the
// rename: without it a power loss soon after can leave the new name with no
// contents, which for state.json reads as "this box does not hold the lease".
// Caches skip the sync; an empty one is only a cache miss.
func writeFileAtomic(path string, b []byte, mode os.FileMode, durable bool) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	if err == nil {
		err = f.Chmod(mode)
	}
	if err == nil && durable {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(f.Name(), path)
	}
	if err != nil {
		os.Remove(f.Name())
	}
	return err
}
