package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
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
	held := &Lease{Owner: "a", State: stateHeld}
	if ok, _ := takeReady(held, 5*time.Second, 2*time.Minute, false); ok {
		t.Error("fresh held lease must make take wait")
	}
	if ok, _ := takeReady(held, 5*time.Second, 2*time.Minute, true); !ok {
		t.Error("force must not wait")
	}
	if ok, _ := takeReady(held, 3*time.Minute, 2*time.Minute, false); !ok {
		t.Error("stale owner must not block")
	}
	rel := &Lease{Owner: "a", State: stateReleased}
	if ok, _ := takeReady(rel, 0, 2*time.Minute, false); !ok {
		t.Error("released lease is ready")
	}
}

func TestOwnerWatch(t *testing.T) {
	// The owner's stamp is an hour in this box's future: only equality counts.
	stamp := time.Now().Add(time.Hour)
	l := &Lease{RenewedAt: stamp, age: 90 * time.Second}
	w := watchOwner(l)
	if q := w.quiet(l); q < 90*time.Second || q > 91*time.Second {
		t.Errorf("quiet = %s, want the age the bucket gave", q)
	}
	// Our own takeover request rewrites the object; the owner's stamp is the same.
	ours := *l
	ours.TakeoverBy, ours.age = "b", 0
	if q := w.quiet(&ours); q < 90*time.Second {
		t.Errorf("quiet = %s after our own write, want it to keep counting", q)
	}
	renewed := ours
	renewed.RenewedAt = stamp.Add(10 * time.Second)
	if q := w.quiet(&renewed); q > time.Second {
		t.Errorf("quiet = %s right after the owner renewed", q)
	}
	if q := watchOwner(&Lease{age: -1}).quiet(&Lease{}); q > time.Second {
		t.Errorf("quiet = %s when the bucket gave no age", q)
	}
}

func TestNextLease(t *testing.T) {
	up := time.Now().Add(-time.Minute)
	old := &Lease{Owner: "a", Epoch: 7, State: stateReleased, TakeoverBy: "b", ReleasedTo: "b", LastUploadAt: up}
	n := nextLease(old, "b", "0.46.1", time.Now())
	if n.Owner != "b" || n.Epoch != 8 || n.State != stateHeld || n.TakeoverBy != "" || n.ReleasedTo != "" {
		t.Fatalf("bad next lease %+v", n)
	}
	if n.BBVersion != "0.46.1" || !n.LastUploadAt.Equal(up) {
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
	// systemd accepts a quoted argument and strips the quotes.
	quoted := "[Service]\nExecStart=/usr/bin/node \"" + dir + "/node_modules/bb-app/dist/bb-app.js\" --x\n"
	if v, err := versionFromUnit(quoted); err != nil || v != "0.46.1" {
		t.Fatalf("quoted script path: got %q %v", v, err)
	}
	// A drop-in that resets ExecStart and runs a wrapper: the command it
	// removed must not supply the version.
	wrapped := "[Service]\nExecStart=/x/node " + dir + "/node_modules/bb-app/dist/bb-app.js\nExecStart=\nExecStart=/usr/local/bin/bb-wrapper\n"
	if v, err := versionFromUnit(wrapped); err == nil {
		t.Fatalf("version %q read from a command the unit no longer runs", v)
	}
}

// The daemon and a `bbd take` on the same box both write state.json. With
// one shared temp name, one writer renamed the other's half-written file or
// found its own already gone.
func TestWriteFileAtomicConcurrent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	valid := map[string]bool{}
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for w := range 8 {
		body := fmt.Sprintf(`{"epoch":%d,"held":true,"pad":"%0*d"}`, w, 4096*(w+1), 0)
		valid[body] = true
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 100 {
				if err := writeFileAtomic(path, []byte(body), 0o600, false); err != nil {
					errs <- err
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || !valid[string(got)] {
		t.Fatalf("state.json is not one writer's whole contents (%d bytes, %v)", len(got), err)
	}
	if left, _ := filepath.Glob(path + ".*"); len(left) > 0 {
		t.Errorf("temp files left behind: %v", left)
	}
}

func TestParseArgs(t *testing.T) {
	for _, c := range []struct {
		args  []string
		cmd   string
		force bool
		ok    bool
	}{
		{[]string{"run"}, "run", false, true},
		{[]string{"status"}, "status", false, true},
		{[]string{"init"}, "init", false, true},
		{[]string{"take"}, "take", false, true},
		{[]string{"take", "--force"}, "take", true, true},
		{nil, "", false, false},
		{[]string{"help"}, "", false, false},
		{[]string{"tkae"}, "", false, false},
		{[]string{"run", "--force"}, "", false, false}, // --force means nothing outside take
		{[]string{"init", "--force"}, "", false, false},
		{[]string{"take", "now"}, "", false, false},
	} {
		cmd, force, err := parseArgs(c.args)
		if (err == nil) != c.ok || cmd != c.cmd || force != c.force {
			t.Errorf("parseArgs(%q) = %q, %v, %v", c.args, cmd, force, err)
		}
	}
}

// A duration setting that is zero or negative is as unusable as one that
// does not parse: BBD_RENEW=0 made the renewal ticker panic in the first
// upload pass.
func TestEnvDurRefusesNonPositive(t *testing.T) {
	for v, want := range map[string]time.Duration{
		"15s": 15 * time.Second, "": time.Minute, "0s": time.Minute, "0": time.Minute, "-5s": time.Minute, "soon": time.Minute,
	} {
		t.Setenv("BBD_TEST_DUR", v)
		if got := envDur("BBD_TEST_DUR", time.Minute); got != want {
			t.Errorf("BBD_TEST_DUR=%q gives %s, want %s", v, got, want)
		}
	}
}
