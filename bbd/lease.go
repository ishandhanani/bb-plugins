package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Lease is the one object in the bucket that says which box runs bb. It is
// only ever written with If-Match / If-None-Match, so two boxes that race
// cannot both believe they won: the loser gets 412 and re-reads.
type Lease struct {
	Owner     string    `json:"owner"`
	Epoch     int64     `json:"epoch"`
	State     string    `json:"state"` // "held" or "released"
	RenewedAt time.Time `json:"renewed_at"`
	BBVersion string    `json:"bb_version"`
	// Replica is where this tenure's Litestream copy of bb.db lives. Each
	// epoch gets its own path so a box that lost the lease but has not
	// noticed yet can never write into the new owner's replica.
	Replica      string    `json:"replica"`
	LastUploadAt time.Time `json:"last_upload_at,omitzero"`
	TakeoverBy   string    `json:"takeover_by,omitempty"`
	TakeoverAt   time.Time `json:"takeover_at,omitzero"`
	ReleasedTo   string    `json:"released_to,omitempty"`
}

const (
	stateHeld     = "held"
	stateReleased = "released"
)

func replicaPath(epoch int64) string { return fmt.Sprintf("litestream/e%d", epoch) }

// Local is what this box remembers about its own tenure. The epoch is the
// fence: a lease that names us but carries a different epoch is not ours.
type Local struct {
	Epoch int64 `json:"epoch"`
	Held  bool  `json:"held"`
	// Lost is set when we found someone else holding our lease. It only
	// exists so `status` can say why bb is stopped.
	Lost bool `json:"lost,omitempty"`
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

// takeReady says whether `bbd take` may stop waiting for the owner.
func takeReady(l *Lease, now time.Time, stale time.Duration, force bool) (bool, string) {
	switch {
	case l.State == stateReleased:
		return true, "released by " + l.Owner
	case now.Sub(l.RenewedAt) > stale:
		return true, fmt.Sprintf("owner %s silent for %s", l.Owner, now.Sub(l.RenewedAt).Round(time.Second))
	case force:
		return true, "forced"
	}
	return false, ""
}

// nextLease is the lease a successful take writes.
func nextLease(old *Lease, me, version string, now time.Time) *Lease {
	n := &Lease{
		Owner:        me,
		Epoch:        old.Epoch + 1,
		State:        stateHeld,
		RenewedAt:    now,
		BBVersion:    version,
		LastUploadAt: old.LastUploadAt,
	}
	n.Replica = replicaPath(n.Epoch)
	return n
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
	return writeFileAtomic(filepath.Join(dir, "state.json"), b, 0o600)
}

func writeFileAtomic(path string, b []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
