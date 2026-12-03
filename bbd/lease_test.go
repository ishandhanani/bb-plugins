package main

import (
	"testing"
	"time"
)

func TestDecide(t *testing.T) {
	held := &Lease{Owner: "a", Epoch: 3, State: stateHeld}
	cases := []struct {
		name string
		l    *Lease
		me   string
		loc  Local
		want action
	}{
		{"not held locally", held, "a", Local{Epoch: 3}, actIdle},
		{"other box, not held", held, "b", Local{}, actIdle},
		{"ours", held, "a", Local{Epoch: 3, Held: true}, actOwn},
		{"newer epoch elsewhere", &Lease{Owner: "b", Epoch: 4, State: stateHeld}, "a", Local{Epoch: 3, Held: true}, actLost},
		{"same owner, older epoch than stored", &Lease{Owner: "a", Epoch: 2, State: stateHeld}, "a", Local{Epoch: 3, Held: true}, actLost},
		{"same owner, newer epoch than stored", &Lease{Owner: "a", Epoch: 5, State: stateHeld}, "a", Local{Epoch: 3, Held: true}, actLost},
		{"lease gone", nil, "a", Local{Epoch: 3, Held: true}, actLost},
		{"takeover asked", &Lease{Owner: "a", Epoch: 3, State: stateHeld, TakeoverBy: "b"}, "a", Local{Epoch: 3, Held: true}, actRelease},
		{"own release done", &Lease{Owner: "a", Epoch: 3, State: stateReleased}, "a", Local{Epoch: 3, Held: true}, actFinish},
	}
	for _, c := range cases {
		if got := decide(c.l, c.me, c.loc); got != c.want {
			t.Errorf("%s: got %s want %s", c.name, got, c.want)
		}
	}
}

func TestTakeReady(t *testing.T) {
	now := time.Now()
	fresh := &Lease{Owner: "a", State: stateHeld, RenewedAt: now.Add(-5 * time.Second)}
	if ok, _ := takeReady(fresh, now, 2*time.Minute, false); ok {
		t.Error("fresh held lease must make take wait")
	}
	if ok, _ := takeReady(fresh, now, 2*time.Minute, true); !ok {
		t.Error("force must not wait")
	}
	stale := &Lease{Owner: "a", State: stateHeld, RenewedAt: now.Add(-3 * time.Minute)}
	if ok, _ := takeReady(stale, now, 2*time.Minute, false); !ok {
		t.Error("stale owner must not block")
	}
	rel := &Lease{Owner: "a", State: stateReleased, RenewedAt: now}
	if ok, _ := takeReady(rel, now, 2*time.Minute, false); !ok {
		t.Error("released lease is ready")
	}
}

func TestNextLease(t *testing.T) {
	up := time.Now().Add(-time.Minute)
	old := &Lease{Owner: "a", Epoch: 7, State: stateReleased, TakeoverBy: "b", ReleasedTo: "b", Replica: replicaPath(7), LastUploadAt: up}
	n := nextLease(old, "b", "0.46.1", time.Now())
	if n.Owner != "b" || n.Epoch != 8 || n.State != stateHeld || n.TakeoverBy != "" || n.ReleasedTo != "" {
		t.Fatalf("bad next lease %+v", n)
	}
	if n.Replica != "litestream/e8" || n.BBVersion != "0.46.1" || !n.LastUploadAt.Equal(up) {
		t.Fatalf("bad next lease %+v", n)
	}
}

func TestVersionFromUnit(t *testing.T) {
	dir := t.TempDir()
	mustWrite(t, dir+"/node_modules/bb-app/package.json", `{"name":"bb-app","version":"0.46.1"}`)
	mustWrite(t, dir+"/node_modules/bb-app/dist/bb-app.js", "")
	unit := "[Service]\nExecStart=/usr/bin/node /old/bb-app.js\nExecStart=\nExecStart=/x/node " + dir + "/node_modules/bb-app/dist/bb-app.js --server-bind-host 0.0.0.0\n"
	v, err := versionFromUnit(unit)
	if err != nil || v != "0.46.1" {
		t.Fatalf("got %q %v", v, err)
	}
	if _, err := versionFromUnit("[Service]\nExecStart=/bin/true\n"); err == nil {
		t.Fatal("expected error without bb-app.js")
	}
}
