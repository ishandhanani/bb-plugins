package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// Apply makes this box match the manifest: bb.db first, then files and
// sessions, in the order take does it.
func (s *Syncer) Apply(ctx context.Context, m *Manifest) error {
	if _, _, err := s.restoreBBDB(ctx, m.BBDB); err != nil {
		return err
	}
	return s.ApplyFiles(ctx, m)
}

func mustWrite(t *testing.T, p, s string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

// What a pass removes from the manifest and what it leaves: a ~/.bb file
// that is gone here goes, a session no thread points at goes, a referenced
// session whose file is not on this box stays (the other box put it there),
// and an item that could not be read keeps the bucket's copy.
func TestUploadDeletesAndKeeps(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()
	home := t.TempDir()
	w := seedBBDB(t, home)
	if _, err := w.Exec(`INSERT INTO threads VALUES ('t1', 'claude-code', NULL);
		INSERT INTO events VALUES ('e1','t1','sess-here','thread/identity'), ('e2','t1','sess-away','thread/identity')`); err != nil {
		t.Fatal(err)
	}
	bb := func(name string) string { return filepath.Join(home, ".bb", name) }
	mustWrite(t, bb("stay.txt"), "stay")
	mustWrite(t, bb("gone.txt"), "gone")
	mustWrite(t, bb("unread.txt"), "old")
	mustWrite(t, filepath.Join(home, ".claude/projects/p/sess-here.jsonl"), "{}\n")

	sy := newSyncer(home, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() {
		t.Helper()
		if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	upload()
	// Entries the other box left in the bucket.
	away, unref := ".claude/projects/p/sess-away.jsonl", ".claude/projects/p/sess-unref.jsonl"
	m.Files[away] = m.Files[".claude/projects/p/sess-here.jsonl"]
	m.Files[unref] = m.Files[".claude/projects/p/sess-here.jsonl"]
	old := m.Files[".bb/unread.txt"]

	os.Remove(bb("gone.txt"))
	unreadable := os.Geteuid() != 0
	if unreadable {
		mustWrite(t, bb("unread.txt"), "newer, but not readable")
		os.Chmod(bb("unread.txt"), 0)
	}
	upload()

	for _, p := range []string{".bb/stay.txt", ".claude/projects/p/sess-here.jsonl", away} {
		if _, ok := m.Files[p]; !ok {
			t.Errorf("%s was dropped from the manifest", p)
		}
	}
	for _, p := range []string{".bb/gone.txt", unref} {
		if _, ok := m.Files[p]; ok {
			t.Errorf("%s is still in the manifest", p)
		}
	}
	if unreadable {
		if got := m.Files[".bb/unread.txt"]; got.SHA != old.SHA || got.Blob == nil {
			t.Errorf("unreadable item: entry %+v, want the bucket's copy %+v", got, old)
		}
		if len(sy.failed) != 1 || !strings.HasPrefix(sy.failed[0], ".bb/unread.txt: ") {
			t.Errorf("failed = %v", sy.failed)
		}
	}
}

func TestBBSkip(t *testing.T) {
	skip := []string{"bb.db", "bb.db-wal", "bb.db-shm", "logs", "runtime", "worktrees", "bin",
		"daemon.lock", "daemon.lock.lock", ".config.json.lock", "config.json", "bb-app-runtime.json",
		"bb-app-update-shim.json", "desktop-browser-broker.json", "plugins/review-desk/data.db-wal",
		"plugins/review-desk/data.db-shm", ".bb.db-litestream", "plugins/p/.data.db.bbd-tmp",
		"plugins/p/.data.db.bbd-tmp-wal", "plugins/p/.data.db.bbd-tmp-shm"}
	keep := []string{"auth.json", "host-id", "thread-storage/x/a.md", "plugins/review-desk/data.db",
		"plugins/x/logs", "plugins/review-desk/data.db.bak-pre-evals", "attachments/config.json"}
	for _, p := range skip {
		if !bbSkip(p) {
			t.Errorf("%s should be skipped", p)
		}
	}
	for _, p := range keep {
		if bbSkip(p) {
			t.Errorf("%s should sync", p)
		}
	}
}

// TestDevinRoundTrip runs export/import on a small db with Devin's shape:
// AUTOINCREMENT row ids and a contentless_delete FTS fed by triggers.
func TestDevinRoundTrip(t *testing.T) {
	mk := func(home string) *Syncer {
		p := filepath.Join(home, ".local/share/devin/cli/sessions.db")
		os.MkdirAll(filepath.Dir(p), 0o755)
		db, err := openSQLite(p, false)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		for _, q := range []string{
			`PRAGMA journal_mode=WAL`,
			`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, last_activity_at INTEGER)`,
			`CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL, chat_message TEXT NOT NULL, blob BLOB, score REAL, UNIQUE(session_id,node_id))`,
			`CREATE TABLE tool_call_state (session_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, j TEXT, PRIMARY KEY(session_id, tool_call_id))`,
			`CREATE VIRTUAL TABLE message_search USING fts5(content, content='', contentless_delete=1)`,
			`CREATE TRIGGER ai AFTER INSERT ON message_nodes BEGIN INSERT INTO message_search(rowid, content) VALUES (new.row_id, json_extract(new.chat_message,'$.content')); END`,
			`CREATE TRIGGER ad AFTER DELETE ON message_nodes BEGIN DELETE FROM message_search WHERE rowid = old.row_id; END`,
		} {
			if _, err := db.Exec(q); err != nil {
				t.Fatal(q, err)
			}
		}
		return &Syncer{home: home, log: slog.Default()}
	}
	a, b := mk(t.TempDir()), mk(t.TempDir())
	exec := func(s *Syncer, q string, args ...any) {
		db, _ := openSQLite(s.devinDB(), false)
		defer db.Close()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(q, err)
		}
	}
	count := func(s *Syncer, q string, args ...any) int {
		db, _ := openSQLite(s.devinDB(), true)
		defer db.Close()
		var n int
		if err := db.QueryRow(q, args...).Scan(&n); err != nil {
			t.Fatal(q, err)
		}
		return n
	}
	exec(a, `INSERT INTO sessions VALUES ('red-fox','t',1)`)
	exec(a, `INSERT INTO message_nodes (session_id,node_id,chat_message,blob,score) VALUES ('red-fox',1,'{"content":"alpha zebra"}',x'00ff',1.5),('red-fox',2,'{"content":"beta"}',NULL,NULL)`)
	exec(a, `INSERT INTO tool_call_state VALUES ('red-fox','t1','{}')`)
	// b has its own session that must survive, and an older copy of red-fox
	// whose row ids collide with a's.
	exec(b, `INSERT INTO sessions VALUES ('own','mine',1),('red-fox','old',0)`)
	exec(b, `INSERT INTO message_nodes (session_id,node_id,chat_message) VALUES ('own',1,'{"content":"keep me"}'),('red-fox',1,'{"content":"stale words"}')`)

	var buf bytes.Buffer
	if _, _, err := a.exportDevinDelta("red-fox", nil, &buf); err != nil {
		t.Fatal(err)
	}
	if _, err := b.importDevinSegments("red-fox", [][]byte{buf.Bytes()}); err != nil {
		t.Fatal(err)
	}
	if n := count(b, `SELECT count(*) FROM message_nodes WHERE session_id='red-fox'`); n != 2 {
		t.Errorf("red-fox nodes = %d", n)
	}
	if n := count(b, `SELECT count(*) FROM message_nodes WHERE session_id='own'`); n != 1 {
		t.Errorf("own session touched: %d", n)
	}
	if n := count(b, `SELECT count(*) FROM message_search WHERE message_search MATCH 'zebra'`); n != 1 {
		t.Errorf("fts did not index imported rows: %d", n)
	}
	if n := count(b, `SELECT count(*) FROM message_search WHERE message_search MATCH 'stale'`); n != 0 {
		t.Errorf("fts kept deleted rows: %d", n)
	}
	if n := count(b, `SELECT count(*) FROM message_search WHERE message_search MATCH 'keep'`); n != 1 {
		t.Errorf("fts lost the other session: %d", n)
	}
	if n := count(b, `SELECT count(*) FROM message_nodes WHERE session_id='red-fox' AND blob = x'00ff' AND score = 1.5`); n != 1 {
		t.Errorf("blob/real did not round-trip")
	}
	// Exporting the imported copy yields the same bundle, so the next
	// upload from b sees no change.
	var again bytes.Buffer
	if _, _, err := b.exportDevinDelta("red-fox", nil, &again); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(buf.Bytes(), again.Bytes()) {
		t.Errorf("bundle not stable:\n%s\n%s", buf.String(), again.String())
	}
}

// seedBBDB makes a multi-block WAL bb.db under home and returns a handle that
// keeps writing to it.
func seedBBDB(t *testing.T, home string) *sql.DB {
	t.Helper()
	p := filepath.Join(home, ".bb", "bb.db")
	os.MkdirAll(filepath.Dir(p), 0o755)
	w, err := openSQLite(p, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.Close() })
	for _, q := range []string{
		`PRAGMA journal_mode=WAL`,
		`CREATE TABLE threads (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, deleted_at INTEGER)`,
		`CREATE TABLE events (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT, type TEXT NOT NULL)`,
		`CREATE TABLE blobs (id INTEGER PRIMARY KEY, body BLOB)`,
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	for range 40 {
		if _, err := w.Exec(`INSERT INTO blobs(body) VALUES (randomblob(12000))`); err != nil {
			t.Fatal(err)
		}
	}
	return w
}

// A pass whose manifest PUT fails must leave the syncer where the bucket is:
// the next pass may not reuse block refs or skip files on the strength of a
// recipe and cache entries that were never published.
func TestUploadFailedPutPublishesNothing(t *testing.T) {
	for _, tc := range []struct {
		name string
		// lost: the manifest PUT lands but the client sees an error.
		lost bool
		// pack: it is the pack PUT that fails, so the pass's blobs never
		// reach the bucket at all.
		pack bool
	}{{"put fails", false, false}, {"put lands, response lost", true, false}, {"pack put fails", false, true}} {
		t.Run(tc.name, func(t *testing.T) {
			b, ms := newTestBucket(t)
			ctx := context.Background()
			nop := func() error { return nil }
			homeA, homeB := t.TempDir(), t.TempDir()
			w := seedBBDB(t, homeA)
			file := filepath.Join(homeA, ".bb", "f.txt")
			mustWrite(t, file, "v1")
			gone := filepath.Join(homeA, ".bb", "gone.txt")
			mustWrite(t, gone, "deleted before pass 2")

			syA := newSyncer(homeA, t.TempDir(), b, slog.Default())
			m, etag := &Manifest{Files: map[string]Entry{}}, ""
			if _, err := syA.Upload(ctx, m, &etag, 1, nop); err != nil {
				t.Fatal(err)
			}

			// Pass 2 dirties a block in the middle and the file, then loses its manifest PUT.
			if _, err := w.Exec(`UPDATE blobs SET body = randomblob(12000) WHERE id = 20`); err != nil {
				t.Fatal(err)
			}
			mustWrite(t, file, "v2 is longer")
			if err := os.Remove(gone); err != nil {
				t.Fatal(err)
			}
			ms.onPut = func(key string) (int, bool) {
				if tc.pack && strings.HasPrefix(key, "bbd/packs/") {
					return http.StatusForbidden, false
				}
				if !tc.pack && key == "bbd/"+manifestKey {
					return http.StatusForbidden, tc.lost
				}
				return 0, true
			}
			before := m.Files[".bb/f.txt"]
			if _, err := syA.Upload(ctx, m, &etag, 1, nop); err == nil {
				t.Fatal("pass 2 must fail")
			}
			ms.onPut = nil
			if got := m.Files[".bb/f.txt"]; !reflect.DeepEqual(got, before) {
				t.Fatalf("the file table kept an entry of the failed pass: %+v", got)
			}
			// A deletion is not published either: the table has the entry
			// again, and the cache still has what it knows of it.
			if _, ok := m.Files[".bb/gone.txt"]; !ok {
				t.Fatal("the file table lost an entry whose deletion was not published")
			}
			if _, ok := syA.cache[".bb/gone.txt"]; !ok {
				t.Fatal("the cache lost an entry whose deletion was not published")
			}

			// Pass 3 dirties other blocks; the pass-2 block is now clean.
			if _, err := w.Exec(`INSERT INTO blobs(body) VALUES (randomblob(30000))`); err != nil {
				t.Fatal(err)
			}
			_, err := syA.Upload(ctx, m, &etag, 1, nop)
			if tc.lost {
				// The bucket moved on without us: the write must be refused
				// and the manifest that did land must still restore.
				if !errors.Is(err, errPrecondition) {
					t.Fatalf("pass 3 = %v, want precondition failure", err)
				}
				if m, etag, err = loadManifest(ctx, b); err != nil {
					t.Fatal(err)
				}
			} else if err != nil {
				t.Fatal(err)
			}

			syB := newSyncer(homeB, t.TempDir(), b, slog.Default())
			if err := syB.Apply(ctx, m); err != nil {
				t.Fatalf("restore what the bucket holds: %v", err)
			}
			if got, _ := os.ReadFile(filepath.Join(homeB, ".bb", "f.txt")); string(got) != "v2 is longer" {
				t.Errorf("file = %q, want the pass-2 content", got)
			}
			chk, err := openSQLite(filepath.Join(homeB, ".bb", "bb.db"), true)
			if err != nil {
				t.Fatal(err)
			}
			defer chk.Close()
			want := 40
			if !tc.lost {
				want = 41
			}
			var n int
			if err := chk.QueryRow(`SELECT count(*) FROM blobs`).Scan(&n); err != nil || n != want {
				t.Errorf("restored rows = %d (%v), want %d", n, err, want)
			}
		})
	}
}

func TestManifestPathCheck(t *testing.T) {
	ok := []string{
		".bb/thread-storage/t1/main..feature.diff", // ".." inside a name is not a parent
		".bb/auth.json",
		".claude/projects/-home-x/11111111.jsonl",
		".codex/sessions/2026/12/01/rollout-x.jsonl",
		".codex/archived_sessions/rollout-x.jsonl",
	}
	bad := []string{
		"../x", ".bb/../.ssh/authorized_keys", ".bb/a/../../.bashrc", "/etc/passwd", ".bb//x", "",
		".ssh/authorized_keys", ".bashrc", ".config/systemd/user/evil.service", ".claude/settings.json",
		// What ~/.bb keeps for one box alone, which Upload never reads.
		".bb/bin/bb", ".bb/logs/x/y.log", ".bb/runtime/sock", ".bb/bb.db", ".bb/config.json",
		".bb/plugins/p/data.db-wal",
	}
	for _, p := range ok {
		if err := checkManifestPath(p, nil); err != nil {
			t.Errorf("%q refused: %v", p, err)
		}
	}
	for _, p := range bad {
		if err := checkManifestPath(p, nil); err == nil {
			t.Errorf("%q accepted", p)
		}
	}
	// An entry is a file or a symlink, so nothing may lie below one. Under
	// @devin/ is a Devin session and nothing else, and a Devin session lives
	// nowhere else.
	table := map[string]Entry{
		".bb/x": {Kind: kindLink}, ".bb/x-ray/f": {}, ".claude/projects/p/s.jsonl": {},
		"@devin/sess": {Kind: kindDevin}, "@devin/planted.sh": {Mode: 0o755}, "@devin/link": {Kind: kindLink},
		".bb/devin": {Kind: kindDevin},
	}
	for p, want := range map[string]bool{
		".bb/x": true, ".bb/x-ray/f": true, ".bb/xy": true,
		".bb/x/authorized_keys": false, ".bb/x/a/b": false, ".claude/projects/p/s.jsonl/sub": false,
		"@devin/sess": true, "@devin/planted.sh": false, "@devin/link": false, ".bb/devin": false,
	} {
		if err := checkManifestPath(p, table); (err == nil) != want {
			t.Errorf("%q with the table: err = %v, want accepted = %v", p, err, want)
		}
	}
}

// A file whose name contains ".." must go through a take, and a manifest
// that names a path outside the synced roots must not be written at all.
func TestRestoreChecksPaths(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	seedBBDB(t, homeA)
	rel := ".bb/thread-storage/t1/main..feature.diff"
	mustWrite(t, filepath.Join(homeA, rel), "diff")
	syA := newSyncer(homeA, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	syB := newSyncer(homeB, t.TempDir(), b, slog.Default())
	if err := syB.ApplyFiles(ctx, m); err != nil {
		t.Fatalf("restore of %s: %v", rel, err)
	}
	if got, _ := os.ReadFile(filepath.Join(homeB, rel)); string(got) != "diff" {
		t.Fatalf("%s = %q", rel, got)
	}

	// A symlink entry with another entry below it: the lower one would be
	// written through the link, here into ~/.ssh.
	through := &Manifest{Files: map[string]Entry{
		rel:                     m.Files[rel],
		".bb/x":                 {Kind: kindLink, Link: "../.ssh", SHA: "00"},
		".bb/x/authorized_keys": m.Files[rel],
	}}
	if err := os.MkdirAll(filepath.Join(homeB, ".ssh"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := syB.ApplyFiles(ctx, through); err == nil {
		t.Fatal("manifest with an entry below a symlink entry was applied")
	}
	for _, p := range []string{".bb/x", ".ssh/authorized_keys"} {
		if _, err := os.Lstat(filepath.Join(homeB, p)); err == nil {
			t.Errorf("%s was written from a refused manifest", p)
		}
	}

	m.Files[".ssh/authorized_keys"] = m.Files[rel]
	mustWrite(t, filepath.Join(homeA, ".bb", "more.txt"), "more")
	m.Files[".bb/more.txt"] = m.Files[rel]
	if err := syB.ApplyFiles(ctx, m); err == nil {
		t.Fatal("manifest naming ~/.ssh was applied")
	}
	for _, p := range []string{".ssh/authorized_keys", ".bb/more.txt"} {
		if _, err := os.Lstat(filepath.Join(homeB, p)); err == nil {
			t.Errorf("%s was written from a refused manifest", p)
		}
	}
}

// The owner may replace a file with a directory of the same name, or the
// reverse. The old entry on the taking box is in the way, so restore has to
// clear it before it writes.
func TestRestoreFileDirectorySwap(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	seedBBDB(t, homeA)
	syA := newSyncer(homeA, t.TempDir(), b, slog.Default())
	syB := newSyncer(homeB, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	x := filepath.Join(homeA, ".bb", "ts", "x")
	sync := func(step string) {
		t.Helper()
		if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatal(step, err)
		}
		if err := syB.ApplyFiles(ctx, m); err != nil {
			t.Fatalf("%s: restore: %v", step, err)
		}
	}
	onB := func(rel string) string {
		got, err := os.ReadFile(filepath.Join(homeB, ".bb", "ts", rel))
		if err != nil {
			return "<" + err.Error() + ">"
		}
		return string(got)
	}

	mustWrite(t, x, "a file")
	sync("file")
	if onB("x") != "a file" {
		t.Fatalf("x = %s", onB("x"))
	}

	os.Remove(x)
	mustWrite(t, filepath.Join(x, "deep", "y.txt"), "inside")
	sync("file became a directory")
	if onB("x/deep/y.txt") != "inside" {
		t.Fatalf("x/deep/y.txt = %s", onB("x/deep/y.txt"))
	}

	os.RemoveAll(x)
	mustWrite(t, x, "a file again")
	sync("directory became a file")
	if onB("x") != "a file again" {
		t.Fatalf("x = %s", onB("x"))
	}

	os.Remove(x)
	mustWrite(t, filepath.Join(x, "y.txt"), "inside")
	sync("file became a directory again")
	os.RemoveAll(x)
	if err := os.Symlink("elsewhere", x); err != nil {
		t.Fatal(err)
	}
	sync("directory became a symlink")
	if got, err := os.Readlink(filepath.Join(homeB, ".bb", "ts", "x")); err != nil || got != "elsewhere" {
		t.Fatalf("x -> %q (%v)", got, err)
	}
}

// Which sessions a thread uses is read in full on every pass. The scan used
// to resume from the highest events rowid it had seen. events has a text
// primary key, and SQLite lets VACUUM renumber the rowids of such a table;
// a session first referenced after that could land at or below the
// watermark and stay unsynced until the hourly full scan. SQLite 3.45 and
// 3.53 happen to keep the rowids, so the test renumbers them by hand.
func TestSessionReferencedAfterRowidsRenumber(t *testing.T) {
	home := t.TempDir()
	w := seedBBDB(t, home)
	exec := func(q string) {
		t.Helper()
		if _, err := w.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	exec(`INSERT INTO threads VALUES ('t1', 'claude-code', NULL), ('gone', 'claude-code', 1)`)
	exec(`INSERT INTO events VALUES ('e1','t1','sess-old','thread/identity'), ('e2','t1','sess-old','item/completed'),
		('e3','t1','sess-old','item/completed'), ('e4','t1','sess-old','item/completed'), ('e5','gone','sess-gone','thread/identity')`)
	for _, id := range []string{"sess-old", "sess-new", "sess-gone", "sess-stray"} {
		mustWrite(t, filepath.Join(home, ".claude", "projects", "p", id+".jsonl"), "{}\n")
	}
	s := newSyncer(home, t.TempDir(), nil, slog.Default())
	rels := func() []string {
		t.Helper()
		items, _, err := s.sessionItems()
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, it := range items {
			out = append(out, filepath.Base(it.rel))
		}
		return out
	}
	if got := rels(); !reflect.DeepEqual(got, []string{"sess-old.jsonl"}) {
		t.Fatalf("referenced sessions = %v", got)
	}

	// bb prunes three events and a VACUUM packs the surviving rowids down;
	// the thread then moves to a new provider session, and the three new
	// events take the freed rowids. A non-identity event that carries a
	// session id introduces nothing.
	exec(`DELETE FROM events WHERE id IN ('e2','e3','e4')`)
	exec(`UPDATE events SET rowid = 2 WHERE id = 'e5'`)
	exec(`INSERT INTO events VALUES ('e6','t1','sess-new','thread/identity'), ('e7','t1','sess-new','item/completed'),
		('e8','t1','sess-stray','item/completed')`)
	if got := rels(); !reflect.DeepEqual(got, []string{"sess-new.jsonl", "sess-old.jsonl"}) {
		t.Fatalf("referenced sessions after the renumbering = %v", got)
	}
}

// The fingerprint a walk gives a file must be the one statFP gives its path:
// restore compares the two.
func TestWalkFingerprintMatchesStatFP(t *testing.T) {
	home := t.TempDir()
	mustWrite(t, filepath.Join(home, ".bb", "a.txt"), "plain")
	mustWrite(t, filepath.Join(home, ".bb", "run.sh"), "#!/bin/sh\n")
	os.Chmod(filepath.Join(home, ".bb", "run.sh"), 0o755)
	s := &Syncer{home: home}
	items := s.walkPlain(filepath.Join(home, ".bb"), 0, nil)
	if len(items) != 2 {
		t.Fatalf("items = %+v", items)
	}
	for _, it := range items {
		fi, err := os.Lstat(it.abs)
		if err != nil {
			t.Fatal(err)
		}
		want := fmt.Sprintf("%d:%d:%o", fi.Size(), fi.ModTime().UnixNano(), fi.Mode())
		if it.fp != want || statFP(it.abs) != want {
			t.Errorf("%s: walk fp %q, statFP %q, want %q", it.rel, it.fp, statFP(it.abs), want)
		}
	}
}

// A pass that finds nothing changed must not rewrite cache.json (about 230
// bytes a file, so 20 MB a minute for a real ~/.bb) or write to the bucket.
func TestIdlePassWritesNothing(t *testing.T) {
	defer func(d time.Duration) { cacheSaveEvery = d }(cacheSaveEvery)
	cacheSaveEvery = 0
	b, ms := newTestBucket(t)
	ctx := context.Background()
	home, state := t.TempDir(), t.TempDir()
	seedBBDB(t, home)
	mustWrite(t, filepath.Join(home, ".bb", "a.txt"), "a")
	sy := newSyncer(home, state, b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() int {
		t.Helper()
		n, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	upload()
	cache := filepath.Join(state, "cache.json")
	before, err := os.Stat(cache)
	if err != nil {
		t.Fatal(err)
	}
	puts := ms.putReqs

	if n := upload(); n != 0 {
		t.Fatalf("idle pass reported %d changes", n)
	}
	after, err := os.Stat(cache)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) {
		t.Error("idle pass rewrote cache.json")
	}
	if ms.putReqs != puts {
		t.Errorf("idle pass sent %d PUTs", ms.putReqs-puts)
	}

	// A change is still seen, cached, and published.
	mustWrite(t, filepath.Join(home, ".bb", "a.txt"), "a, changed")
	if n := upload(); n != 1 {
		t.Fatalf("changed pass reported %d changes", n)
	}
	saved, _ := os.Stat(cache)
	if os.SameFile(before, saved) {
		t.Error("changed pass did not save the cache")
	}

	// Within cacheSaveEvery of the last save, a changed pass keeps its new
	// entries in memory; a flush (release, shutdown) writes them.
	cacheSaveEvery = time.Hour
	mustWrite(t, filepath.Join(home, ".bb", "a.txt"), "a, changed again")
	if n := upload(); n != 1 {
		t.Fatalf("changed pass reported %d changes", n)
	}
	if now, _ := os.Stat(cache); !os.SameFile(saved, now) {
		t.Error("cache.json rewritten again inside cacheSaveEvery")
	}
	if n := upload(); n != 0 {
		t.Errorf("the unsaved entry was not used: next pass reported %d changes", n)
	}
	sy.flushCache()
	if now, _ := os.Stat(cache); os.SameFile(saved, now) {
		t.Error("flushCache did not write the cache")
	}
	if reread := newSyncer(home, state, b, slog.Default()); !reflect.DeepEqual(reread.cache[".bb/a.txt"], sy.cache[".bb/a.txt"]) {
		t.Error("flushed cache.json lacks the latest entry")
	}
}

// A Devin cache entry is more than a fingerprint: it records which segments
// of the session's chain this box holds, and restore applies the rest. It
// has to reach the disk with every delta and not at the next cacheSaveEvery.
// An owner that published a delta and then died would otherwise, on taking
// the session back, apply that delta again to rows it wrote itself, and a
// table without a unique key (Devin's prompt_history) gets them twice.
func TestDevinChainSavedWithEveryDelta(t *testing.T) {
	defer func(d time.Duration) { cacheSaveEvery = d }(cacheSaveEvery)
	cacheSaveEvery = time.Hour
	b, ms := newTestBucket(t)
	ctx := context.Background()
	home, state := t.TempDir(), t.TempDir()
	w := seedBBDB(t, home)
	if _, err := w.Exec(`INSERT INTO threads VALUES ('t1', 'acp-devin', NULL), ('t2', 'acp-devin', NULL);
		INSERT INTO events VALUES ('e1','t1','sess-d','thread/identity'), ('e2','t2','sess-e','thread/identity')`); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".local/share/devin/cli/sessions.db")
	os.MkdirAll(filepath.Dir(path), 0o755)
	dv, err := openSQLite(path, false)
	if err != nil {
		t.Fatal(err)
	}
	defer dv.Close()
	exec := func(q string) {
		t.Helper()
		if _, err := dv.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	exec(`PRAGMA journal_mode=WAL`)
	exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, last_activity_at INTEGER)`)
	// As in Devin's schema: a rowid key and nothing else that is unique.
	exec(`CREATE TABLE prompt_history (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, session_id TEXT NOT NULL)`)
	exec(`INSERT INTO sessions VALUES ('sess-d', 't', 1)`)
	exec(`INSERT INTO prompt_history (content, session_id) VALUES ('first', 'sess-d')`)
	// A second session, which stays as it is.
	exec(`INSERT INTO sessions VALUES ('sess-e', 'u', 1)`)
	exec(`INSERT INTO prompt_history (content, session_id) VALUES ('other', 'sess-e')`)

	sy := newSyncer(home, state, b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() {
		t.Helper()
		if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	upload()
	cacheFile, err := os.Stat(filepath.Join(state, "cache.json"))
	if err != nil {
		t.Fatal(err)
	}
	// A second prompt goes out as a delta, well inside cacheSaveEvery. The
	// state dir is copied as it is while the manifest PUT is in flight.
	exec(`INSERT INTO prompt_history (content, session_id) VALUES ('second', 'sess-d')`)
	exec(`UPDATE sessions SET last_activity_at = 2 WHERE id = 'sess-d'`)
	crashed := t.TempDir()
	ms.onPut = func(key string) (int, bool) {
		if key == "bbd/"+manifestKey {
			for _, name := range []string{"cache.json", "devin.json"} {
				if data, err := os.ReadFile(filepath.Join(state, name)); err == nil {
					os.WriteFile(filepath.Join(crashed, name), data, 0o600)
				}
			}
		}
		return 0, true
	}
	upload()
	ms.onPut = nil
	if n := len(m.Files["@devin/sess-d.jsonl"].Segments); n != 2 {
		t.Fatalf("session chain has %d segments, want a full one and a delta", n)
	}
	// The chain the pass noted before its manifest write is held now. No
	// entry is pending, and the next pass need not look for one.
	if sy.pending {
		t.Error("a pass that published its Devin delta still has a chain marked as pending")
	}
	// The chain went to devin.json; the file entries' cache.json, which is
	// megabytes for a real tree, was not written again for it.
	if now, err := os.Stat(filepath.Join(state, "cache.json")); err != nil || !os.SameFile(cacheFile, now) {
		t.Errorf("a Devin delta rewrote cache.json (%v)", err)
	}

	// The owner dies here. A later take on this box knows what is on disk.
	takeBack := func(state, when string) {
		t.Helper()
		if err := newSyncer(home, state, b, slog.Default()).ApplyFiles(ctx, m); err != nil {
			t.Fatal(err)
		}
		var n int
		if err := dv.QueryRow(`SELECT count(*) FROM prompt_history WHERE session_id = 'sess-d'`).Scan(&n); err != nil || n != 2 {
			t.Fatalf("owner died %s: prompt_history has %d rows after the take-back (%v), want 2: a delta was applied twice", when, n, err)
		}
	}
	takeBack(state, "after the pass")
	// Or it died earlier, with the manifest written and the cache not yet:
	// what the disk held while that PUT was in flight.
	if _, err := os.Stat(filepath.Join(crashed, "devin.json")); err != nil {
		t.Fatal("no devin.json was on disk while the manifest PUT was in flight:", err)
	}
	takeBack(crashed, "between the manifest write and the cache write")

	// A take can be killed too, after it has imported a session and before
	// the rest of the tree is in place. The chain it imported is on disk
	// by then. Here another file's pack stops arriving after the import.
	mustWrite(t, filepath.Join(home, ".bb", "late.txt"), "in a pack of its own")
	upload()
	if err := os.Remove(filepath.Join(home, ".bb", "late.txt")); err != nil {
		t.Fatal(err)
	}
	killed := t.TempDir()
	ms.stallGet = "bbd/" + m.Files[".bb/late.txt"].Blob.Pack
	tctx, kill := context.WithCancel(ctx)
	restored := make(chan error, 1)
	go func() { restored <- newSyncer(home, killed, b, slog.Default()).ApplyFiles(tctx, m) }()
	// Both sessions are imported, and each chain is in the file as soon as
	// its session is.
	saved := func() bool {
		var onDisk map[string]cacheEnt
		data, _ := os.ReadFile(filepath.Join(killed, "devin.json"))
		return json.Unmarshal(data, &onDisk) == nil &&
			len(onDisk["@devin/sess-d.jsonl"].Applied) == 2 && len(onDisk["@devin/sess-e.jsonl"].Applied) == 1
	}
	for deadline := time.Now().Add(3 * time.Second); !saved() && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	held := saved()
	kill()
	<-restored
	ms.stallGet = ""
	if !held {
		t.Fatal("the chains of the two sessions a take imported were not both on disk while the rest of the restore was still running")
	}

	// When the chain cannot be written down first, the manifest does not
	// go out: published without it, a crash would replay the delta.
	exec(`INSERT INTO prompt_history (content, session_id) VALUES ('third', 'sess-d')`)
	exec(`UPDATE sessions SET last_activity_at = 3 WHERE id = 'sess-d'`)
	if err := os.Remove(filepath.Join(state, "devin.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(state, "devin.json"), 0o700); err != nil { // nothing can be renamed onto it
		t.Fatal(err)
	}
	before := manifestETag(t, ms)
	if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err == nil {
		t.Fatal("the pass published a Devin delta whose chain it could not save first")
	}
	if manifestETag(t, ms) != before || len(m.Files["@devin/sess-d.jsonl"].Segments) != 2 {
		t.Fatal("the manifest changed in a pass that failed before its write")
	}
}

// A manifest write lands and its answer is lost. The daemon re-reads the
// manifest, and the next pass stops before its own manifest write. The
// chain that landed is the one the bucket has, and this box wrote its rows
// itself: that has to be on record, or the take back applies the delta to
// them again.
func TestDevinLostAnswerThenStop(t *testing.T) {
	// With the same bbd running on, and with one that was restarted in
	// between and knows only what is on disk.
	for _, restarted := range []bool{false, true} {
		t.Run(fmt.Sprintf("bbd restarted %v", restarted), func(t *testing.T) {
			devinLostAnswerThenStop(t, restarted)
		})
	}
}

func devinLostAnswerThenStop(t *testing.T, restarted bool) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	home, state := t.TempDir(), t.TempDir()
	w := seedBBDB(t, home)
	if _, err := w.Exec(`INSERT INTO threads VALUES ('t1', 'acp-devin', NULL);
		INSERT INTO events VALUES ('e1','t1','sess-d','thread/identity')`); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".local/share/devin/cli/sessions.db")
	os.MkdirAll(filepath.Dir(path), 0o755)
	dv, err := openSQLite(path, false)
	if err != nil {
		t.Fatal(err)
	}
	defer dv.Close()
	exec := func(q string) {
		t.Helper()
		if _, err := dv.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	exec(`PRAGMA journal_mode=WAL`)
	exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, last_activity_at INTEGER)`)
	exec(`CREATE TABLE prompt_history (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, session_id TEXT NOT NULL)`)
	exec(`INSERT INTO sessions VALUES ('sess-d', 't', 1)`)
	prompt := func(text string, at int) {
		t.Helper()
		exec(fmt.Sprintf(`INSERT INTO prompt_history (content, session_id) VALUES ('%s', 'sess-d')`, text))
		exec(fmt.Sprintf(`UPDATE sessions SET last_activity_at = %d WHERE id = 'sess-d'`, at))
	}
	prompt("first", 1)

	sy := newSyncer(home, state, b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	pass := func() error {
		_, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil })
		return err
	}
	manifestPut := func(lands bool) {
		ms.onPut = func(key string) (int, bool) {
			if key == "bbd/"+manifestKey {
				return http.StatusForbidden, lands
			}
			return 0, true
		}
	}
	if err := pass(); err != nil {
		t.Fatal(err)
	}
	prompt("second", 2)
	manifestPut(true)
	if err := pass(); err == nil {
		t.Fatal("the pass must see its manifest write fail")
	}
	// What the daemon does after a manifest write of unknown outcome.
	if m, etag, err = loadManifest(ctx, b); err != nil {
		t.Fatal(err)
	}
	sy.forgetBBDB()
	if restarted {
		sy = newSyncer(home, state, b, slog.Default())
	}
	if n := len(m.Files["@devin/sess-d.jsonl"].Segments); n != 2 {
		t.Fatalf("the bucket's chain has %d segments, want the full one and the delta that landed", n)
	}
	prompt("third", 3)
	manifestPut(false)
	if err := pass(); err == nil {
		t.Fatal("the next pass must stop at its manifest write")
	}
	ms.onPut = nil

	// The box stops here, and later takes the session back.
	stored, _, err := loadManifest(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	if err := newSyncer(home, state, b, slog.Default()).ApplyFiles(ctx, stored); err != nil {
		t.Fatal(err)
	}
	var got string
	if err := dv.QueryRow(`SELECT group_concat(content, ' ') FROM (SELECT content FROM prompt_history WHERE session_id = 'sess-d' ORDER BY id)`).Scan(&got); err != nil || got != "first second third" {
		t.Fatalf("prompt_history after the take back: %q (%v), want each prompt once", got, err)
	}
}

// The file table is stored as chunks in the packs; manifest.json only names
// them. A pass must write the chunks whose entries changed and no others,
// and what is in the bucket must read back as the table in memory.
func TestFileTableChunks(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	seedBBDB(t, homeA)
	file := func(i int) string {
		return filepath.Join(homeA, ".bb", "ts", fmt.Sprintf("t%03d", i%40), fmt.Sprintf("f%04d.md", i))
	}
	for i := range 1500 {
		mustWrite(t, file(i), fmt.Sprintf("file %d", i))
	}
	sy := newSyncer(homeA, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() {
		t.Helper()
		if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	inBucket := func() *Manifest {
		t.Helper()
		got, _, err := loadManifest(ctx, b)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got.Files, m.Files) {
			t.Fatalf("file table in the bucket has %d entries and differs from the %d in memory", len(got.Files), len(m.Files))
		}
		return got
	}
	changed := func(before, after map[int]BlobRef) (n int) {
		for c := range chunkCount {
			if before[c] != after[c] {
				n++
			}
		}
		return n
	}
	objSize := func(key string) int {
		ms.mu.Lock()
		defer ms.mu.Unlock()
		return len(ms.objs["bbd/"+key].data)
	}

	upload()
	first := inBucket()
	if len(first.Files) != 1500 || len(first.FileChunks) < fileChunkCount/2 {
		t.Fatalf("%d files in %d chunks", len(first.Files), len(first.FileChunks))
	}
	whole := objSize(manifestKey)

	mustWrite(t, file(7), "file 7, edited")
	upload()
	second := inBucket()
	if n := changed(first.FileChunks, second.FileChunks); n != 1 {
		t.Errorf("one edited file rewrote %d chunks", n)
	}
	if pack := objSize(taggedPackKey(1, second.PackSeq, sy.packTag)); pack == 0 || pack > 4096 {
		t.Errorf("one edited file uploaded a %d-byte pack", pack)
	}
	if now := objSize(manifestKey); now > whole+256 {
		t.Errorf("manifest.json grew from %d to %d bytes", whole, now)
	}

	// Only bb.db changes: the table's chunks are reused as they are.
	if _, err := seedBBDBWriter(t, homeA).Exec(`INSERT INTO blobs(body) VALUES (randomblob(100))`); err != nil {
		t.Fatal(err)
	}
	upload()
	if n := changed(second.FileChunks, inBucket().FileChunks); n != 0 {
		t.Errorf("a pass that changed no file rewrote %d chunks", n)
	}

	os.Remove(file(7))
	os.Remove(file(8))
	upload()
	if n := changed(second.FileChunks, inBucket().FileChunks); n < 1 || n > 2 {
		t.Errorf("two deleted files rewrote %d chunks", n)
	}

	syB := newSyncer(homeB, t.TempDir(), b, slog.Default())
	if err := syB.Apply(ctx, inBucket()); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(strings.Replace(file(9), homeA, homeB, 1))
	if string(got) != "file 9" {
		t.Errorf("restored file 9 = %q", got)
	}
	if _, err := os.Stat(strings.Replace(file(7), homeA, homeB, 1)); err == nil {
		t.Error("deleted file 7 was restored")
	}
}

func seedBBDBWriter(t *testing.T, home string) *sql.DB {
	t.Helper()
	w, err := openSQLite(filepath.Join(home, ".bb", "bb.db"), false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.Close() })
	return w
}

// The bb.db recipe is stored in chunks. A pass must write only the chunks
// with a changed block ref, and restore must put the chunks back in order.
func TestRecipeChunks(t *testing.T) {
	defer func(n int) { recipeChunkBlocks = n }(recipeChunkBlocks)
	recipeChunkBlocks = 2
	b, _ := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	w := seedBBDB(t, homeA)
	sy := newSyncer(homeA, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() []BlobRef {
		t.Helper()
		if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
		return m.BBDB.Recipe
	}
	first := upload()
	if len(first) < 4 {
		t.Fatalf("recipe has %d chunks, want several", len(first))
	}

	if _, err := w.Exec(`UPDATE blobs SET body = randomblob(12000) WHERE id = 20`); err != nil {
		t.Fatal(err)
	}
	second := upload()
	same := 0
	for i := range first {
		if i < len(second) && first[i] == second[i] {
			same++
		}
	}
	if same == 0 || same == len(first) {
		t.Fatalf("%d of %d recipe chunks reused after one row changed", same, len(first))
	}

	syB := newSyncer(homeB, t.TempDir(), b, slog.Default())
	stored, _, err := loadManifest(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := syB.restoreBBDB(ctx, stored.BBDB); err != nil {
		t.Fatal(err)
	}
	// The first bytes of every row, in order, on both sides.
	const sig = `SELECT count(*) || ':' || group_concat(hex(substr(body, 1, 4)), '') FROM (SELECT body FROM blobs ORDER BY id)`
	var a, bsum string
	if err := w.QueryRow(sig).Scan(&a); err != nil {
		t.Fatal(err)
	}
	chk, err := openSQLite(filepath.Join(homeB, ".bb", "bb.db"), true)
	if err != nil {
		t.Fatal(err)
	}
	defer chk.Close()
	if err := chk.QueryRow(sig).Scan(&bsum); err != nil {
		t.Fatal(err)
	}
	if a != bsum {
		t.Fatalf("restored bb.db differs: %s vs %s", a, bsum)
	}
}

// A pass with more to send than one pack may hold writes several packs, each
// its own PUT. All of them must be in the manifest and restore from it.
func TestPassSplitsIntoSeveralPacks(t *testing.T) {
	defer func(n int64) { packMaxBytes = n }(packMaxBytes)
	packMaxBytes = 64 << 10
	b, ms := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	w := seedBBDB(t, homeA) // 480 KB that does not compress
	sy := newSyncer(homeA, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if len(m.PackSizes) < 4 || m.PackSeq != int64(len(m.PackSizes)) {
		t.Fatalf("%d packs, pack_seq %d; want several, numbered in order", len(m.PackSizes), m.PackSeq)
	}
	ms.mu.Lock()
	for key, size := range m.PackSizes {
		o, ok := ms.objs["bbd/"+key]
		if !ok || int64(len(o.data)) != size {
			t.Errorf("%s: manifest says %d bytes, bucket has %d (present %v)", key, size, len(o.data), ok)
		}
		// One block past the limit at most: a pack closes after the blob that fills it.
		if size > packMaxBytes+bbBlockSize+1024 {
			t.Errorf("%s is %d bytes, over the %d limit", key, size, packMaxBytes)
		}
	}
	ms.mu.Unlock()

	syB := newSyncer(homeB, t.TempDir(), b, slog.Default())
	stored, _, err := loadManifest(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	if err := syB.Apply(ctx, stored); err != nil {
		t.Fatal(err)
	}
	var want, got int
	w.QueryRow(`SELECT count(*) FROM blobs`).Scan(&want)
	chk, err := openSQLite(filepath.Join(homeB, ".bb", "bb.db"), true)
	if err != nil {
		t.Fatal(err)
	}
	defer chk.Close()
	if err := chk.QueryRow(`SELECT count(*) FROM blobs`).Scan(&got); err != nil || got != want {
		t.Fatalf("restored %d rows (%v), want %d", got, err, want)
	}
}

// When bb.db alone fills several packs (a first pass, or the one after a
// VACUUM), none of them may be uploaded while the scan's read transaction is
// open: an open snapshot keeps bb from resetting its WAL, and an upload can
// take minutes.
func TestNoUploadInsideBBDBReadTransaction(t *testing.T) {
	defer func(n int64) { packMaxBytes = n }(packMaxBytes)
	packMaxBytes = 64 << 10
	b, ms := newTestBucket(t)
	home := t.TempDir()
	w := seedBBDB(t, home) // 480 KB that does not compress, in WAL mode
	var packs, blocked int
	ms.onPut = func(key string) (int, bool) {
		if !strings.HasPrefix(key, "bbd/packs/") {
			return 0, true
		}
		packs++
		// A TRUNCATE checkpoint reports busy while any reader holds a snapshot.
		var busy, logFrames, done int
		if err := w.QueryRow(`PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &logFrames, &done); err != nil || busy != 0 {
			blocked++
		}
		return 0, true
	}
	sy := newSyncer(home, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := sy.Upload(context.Background(), m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if packs < 4 {
		t.Fatalf("%d packs uploaded, want several", packs)
	}
	if blocked > 0 {
		t.Fatalf("%d of %d pack uploads ran while bb.db's read transaction was open", blocked, packs)
	}
}

// A session log on the taking box can be longer than the manifest's copy:
// this box appended to it before it lost the lease to a forced take. The
// restore must cut it back to what the owner has, not call it up to date.
func TestRestoreCutsBackLongerLocalLog(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	w := seedBBDB(t, homeA)
	if _, err := w.Exec(`INSERT INTO threads VALUES ('t1', 'claude-code', NULL);
		INSERT INTO events VALUES ('e1','t1','sess-1','thread/identity')`); err != nil {
		t.Fatal(err)
	}
	rel := ".claude/projects/p/sess-1.jsonl"
	owners := "{\"n\":1}\n{\"n\":2}\n"
	mustWrite(t, filepath.Join(homeA, rel), owners)
	mustWrite(t, filepath.Join(homeB, rel), owners+"{\"n\":3,\"only\":\"here\"}\n")

	syA := newSyncer(homeA, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	syB := newSyncer(homeB, t.TempDir(), b, slog.Default())
	if err := syB.ApplyFiles(ctx, m); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(homeB, rel)); string(got) != owners {
		t.Fatalf("log after restore = %q, want the owner's %q", got, owners)
	}
}

// Restore must not reach outside the synced roots through a symlink that is
// already on the taking box. A directory can be one because an earlier
// manifest put a symlink there (under a session root nothing is ever
// removed), and a file can be one where the manifest has a regular file.
func TestRestoreDoesNotGoThroughSymlinks(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	w := seedBBDB(t, homeA)
	if _, err := w.Exec(`INSERT INTO threads VALUES ('t1', 'claude-code', NULL);
		INSERT INTO events VALUES ('e1','t1','sess-1','thread/identity')`); err != nil {
		t.Fatal(err)
	}
	inA := func(rel string) string { return filepath.Join(homeA, filepath.FromSlash(rel)) }
	inB := func(rel string) string { return filepath.Join(homeB, filepath.FromSlash(rel)) }
	link := func(target, rel string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(inB(rel)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, inB(rel)); err != nil {
			t.Fatal(err)
		}
	}

	// The owner's tree: all real files and directories.
	mustWrite(t, inA(".claude/projects/p/sess-1.jsonl"), "{\"n\":1}\n")
	mustWrite(t, inA(".claude/projects/p/sess-1/evil/authorized_keys"), "a key")
	mustWrite(t, inA(".bb/ts/f.txt"), "in a real directory")
	mustWrite(t, inA(".bb/k.txt"), "same bytes")

	// The taking box: a symlinked directory under a session root, one under
	// ~/.bb, and two leaf symlinks to files that hold the manifest's bytes.
	mustWrite(t, inB(".ssh/known_hosts"), "")
	link("../../../../.ssh", ".claude/projects/p/sess-1/evil")
	mustWrite(t, inB("outside/keep"), "")
	link("../outside", ".bb/ts")
	mustWrite(t, inB("victim"), "same bytes")
	mustWrite(t, inB("victim.jsonl"), "{\"n\":1}\n")
	for _, v := range []string{"victim", "victim.jsonl"} {
		if err := os.Chmod(inB(v), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	link("../victim", ".bb/k.txt")
	link("../../../victim.jsonl", ".claude/projects/p/sess-1.jsonl")

	syA := newSyncer(homeA, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	err := newSyncer(homeB, t.TempDir(), b, slog.Default()).ApplyFiles(ctx, m)
	if !errors.Is(err, errPartialRestore) {
		t.Fatalf("restore = %v, want the item behind the symlinked session directory refused", err)
	}

	for _, outside := range []string{".ssh/authorized_keys", "outside/f.txt"} {
		if _, err := os.Lstat(inB(outside)); err == nil {
			t.Errorf("%s was written through a symlinked directory", outside)
		}
	}
	// Under ~/.bb the stale link is removed and a real directory takes its place.
	if fi, err := os.Lstat(inB(".bb/ts")); err != nil || !fi.IsDir() {
		t.Errorf(".bb/ts is not a real directory after restore (%v)", err)
	}
	if got, _ := os.ReadFile(inB(".bb/ts/f.txt")); string(got) != "in a real directory" {
		t.Errorf(".bb/ts/f.txt = %q", got)
	}
	// A leaf symlink is replaced by the file; its target is left alone.
	for rel, victim := range map[string]string{".bb/k.txt": "victim", ".claude/projects/p/sess-1.jsonl": "victim.jsonl"} {
		if fi, err := os.Lstat(inB(rel)); err != nil || !fi.Mode().IsRegular() {
			t.Errorf("%s is not a regular file after restore (%v)", rel, err)
		}
		if fi, err := os.Stat(inB(victim)); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%s, outside the synced roots, had its mode changed to %v", victim, fi.Mode().Perm())
		}
	}
}

// A file the owner deleted has to go from the taking box too. When it cannot
// be removed the restore has failed, the same as when a file cannot be
// written.
func TestRestoreReportsFileItCannotRemove(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root removes files from read-only directories")
	}
	b, _ := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	seedBBDB(t, homeA)
	mustWrite(t, filepath.Join(homeA, ".bb", "kept.txt"), "kept")
	syA := newSyncer(homeA, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	// On the taking box: a file the owner no longer has, in a directory
	// this box cannot change.
	stale := filepath.Join(homeB, ".bb", "ro", "stale.txt")
	mustWrite(t, stale, "deleted on the owner")
	os.Chmod(filepath.Dir(stale), 0o555)
	t.Cleanup(func() { os.Chmod(filepath.Dir(stale), 0o755) })

	err := newSyncer(homeB, t.TempDir(), b, slog.Default()).ApplyFiles(ctx, m)
	if !errors.Is(err, errPartialRestore) {
		t.Fatalf("restore = %v with a stale file left in place", err)
	}
	if got, _ := os.ReadFile(filepath.Join(homeB, ".bb", "kept.txt")); string(got) != "kept" {
		t.Errorf("the rest of the restore did not happen: kept.txt = %q", got)
	}
}

// Restore removes what the owner no longer has. A directory it cannot list
// may hold such files; the take must not go ahead as if it held none.
func TestRestoreReportsDirectoryItCannotList(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root lists unreadable directories")
	}
	b, _ := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	seedBBDB(t, homeA)
	mustWrite(t, filepath.Join(homeA, ".bb", "kept.txt"), "kept")
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := newSyncer(homeA, t.TempDir(), b, slog.Default()).Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(homeB, ".bb", "old", "stale.txt")
	mustWrite(t, stale, "deleted on the owner")
	os.Chmod(filepath.Dir(stale), 0o000)
	t.Cleanup(func() { os.Chmod(filepath.Dir(stale), 0o755) })

	err := newSyncer(homeB, t.TempDir(), b, slog.Default()).ApplyFiles(ctx, m)
	if !errors.Is(err, errPartialRestore) {
		t.Fatalf("restore = %v with a directory it could not look into", err)
	}
	if got, _ := os.ReadFile(filepath.Join(homeB, ".bb", "kept.txt")); string(got) != "kept" {
		t.Errorf("the rest of the restore did not happen: kept.txt = %q", got)
	}
}

// A directory the pass cannot list tells it nothing about what is inside.
// The entries the manifest has below it must stay, and the pass must not
// count as a clean one: a release after it would hand over older copies, and
// with the entries dropped the taker would delete the files.
func TestUnreadableDirectoryIsNotADeletion(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root lists unreadable directories")
	}
	b, _ := newTestBucket(t)
	ctx := context.Background()
	home := t.TempDir()
	w := seedBBDB(t, home)
	if _, err := w.Exec(`INSERT INTO threads VALUES ('t1', 'claude-code', NULL), ('t2', 'codex', NULL);
		INSERT INTO events VALUES ('e1','t1','sess-1','thread/identity'), ('e2','t2','sess-2','thread/identity')`); err != nil {
		t.Fatal(err)
	}
	in := func(rel string) string { return filepath.Join(home, filepath.FromSlash(rel)) }
	kept := []string{
		".bb/sub/a.txt", ".bb/sub/deep/b.txt",
		".claude/projects/p/sess-1.jsonl",
		".codex/sessions/2026/12/rollout-x-sess-2.jsonl",
	}
	for _, rel := range append(kept, ".bb/gone.txt") {
		mustWrite(t, in(rel), rel)
	}
	sy := newSyncer(home, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() {
		t.Helper()
		if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	upload()
	if len(sy.failed) != 0 {
		t.Fatalf("clean pass has failures: %v", sy.failed)
	}

	locked := []string{".bb/sub", ".claude/projects/p", ".codex/sessions/2026"}
	for _, rel := range locked {
		if err := os.Chmod(in(rel), 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.Chmod(in(rel), 0o755) })
	}
	os.Remove(in(".bb/gone.txt")) // a real deletion, in a directory that can be read
	upload()

	for _, rel := range kept {
		if _, ok := m.Files[rel]; !ok {
			t.Errorf("%s was dropped from the manifest because its directory could not be read", rel)
		}
	}
	if _, ok := m.Files[".bb/gone.txt"]; ok {
		t.Error(".bb/gone.txt is still in the manifest")
	}
	for _, rel := range locked {
		if !slices.ContainsFunc(sy.failed, func(f string) bool { return strings.HasPrefix(f, rel+": ") }) {
			t.Errorf("the pass does not report %s as unread: %v", rel, sy.failed)
		}
	}
}

// Two writers can come to the same epoch and pack sequence: two `bbd init`
// runs that both found no lease. Packs are plain PUTs, so with one key the
// second upload replaced the first, and the manifest that won pointed into
// the other's bytes.
func TestTwoWritersNeverShareAPackKey(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()
	nop := func() error { return nil }
	homeA, homeB := t.TempDir(), t.TempDir()
	seedBBDB(t, homeA)
	seedBBDB(t, homeB) // other random rows
	mustWrite(t, filepath.Join(homeA, ".bb", "who.txt"), "box a")
	mustWrite(t, filepath.Join(homeB, ".bb", "who.txt"), "box b")

	// a's upload and manifest land first; b then uploads its pack under
	// the same epoch and sequence and loses the manifest write.
	mA, etagA := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := newSyncer(homeA, t.TempDir(), b, slog.Default()).Upload(ctx, mA, &etagA, 1, nop); err != nil {
		t.Fatal(err)
	}
	mB, etagB := &Manifest{Files: map[string]Entry{}}, ""
	if _, err := newSyncer(homeB, t.TempDir(), b, slog.Default()).Upload(ctx, mB, &etagB, 1, nop); !errors.Is(err, errPrecondition) {
		t.Fatalf("second writer's upload = %v, want its manifest write refused", err)
	}

	stored, _, err := loadManifest(ctx, b)
	if err != nil {
		t.Fatalf("the manifest that won: %v", err)
	}
	home := t.TempDir()
	if err := newSyncer(home, t.TempDir(), b, slog.Default()).Apply(ctx, stored); err != nil {
		t.Fatalf("restore from the manifest that won: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(home, ".bb", "who.txt")); string(got) != "box a" {
		t.Fatalf("restored who.txt = %q", got)
	}
}

// A file over the limit is left out of every pass and stays on the box that
// has it. The pass goes through and nothing waits for the file; a take on
// the other box does not get it; and the take back leaves it where it is.
// That last step used to delete it, since the manifest does not name it,
// and to put the bucket's old copy over a file that had outgrown the limit.
func TestOversizedFileStaysOnItsBox(t *testing.T) {
	defer func(n int64) { maxItemBytes = n }(maxItemBytes)
	maxItemBytes = 100
	b, _ := newTestBucket(t)
	ctx := context.Background()
	homeA, homeB := t.TempDir(), t.TempDir()
	seedBBDB(t, homeA)
	huge, grown := filepath.Join(homeA, ".bb", "huge.bin"), filepath.Join(homeA, ".bb", "grown.log")
	mustWrite(t, filepath.Join(homeA, ".bb", "small.txt"), "fits")
	mustWrite(t, grown, "short")
	sy := newSyncer(homeA, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() {
		t.Helper()
		if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatalf("the pass must go through without the file: %v", err)
		}
	}
	upload()
	mustWrite(t, huge, strings.Repeat("x", 500))
	mustWrite(t, grown, strings.Repeat("y", 400))
	upload()
	if _, ok := m.Files[".bb/small.txt"]; !ok {
		t.Error("the other file was not uploaded")
	}
	if _, ok := m.Files[".bb/huge.bin"]; ok {
		t.Error("the oversized file was packed")
	}
	if len(sy.failed) != 0 {
		t.Errorf("failed = %v: a release would wait for a file that can never be sent", sy.failed)
	}

	if err := newSyncer(homeB, t.TempDir(), b, slog.Default()).ApplyFiles(ctx, m); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(homeB, ".bb", "huge.bin")); err == nil {
		t.Error("the other box got the oversized file")
	}
	// The take back, on a box that remembers nothing of its last tenure.
	if err := newSyncer(homeA, t.TempDir(), b, slog.Default()).ApplyFiles(ctx, m); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(huge); len(got) != 500 {
		t.Errorf("huge.bin has %d bytes after the take back, want its 500", len(got))
	}
	if got, _ := os.ReadFile(grown); len(got) != 400 {
		t.Errorf("grown.log has %d bytes after the take back, want its 400 and not the bucket's older copy", len(got))
	}
}

// A file over the limit is there on every pass and never in the manifest.
// The pass says so once, and again when the file's size has changed: at one
// line a pass it was 1,440 warnings a day for each such file.
func TestOversizedFileIsWarnedAboutOnce(t *testing.T) {
	defer func(n int64) { maxItemBytes = n }(maxItemBytes)
	maxItemBytes = 100
	b, _ := newTestBucket(t)
	ctx := context.Background()
	home := t.TempDir()
	seedBBDB(t, home)
	huge := filepath.Join(home, ".bb", "huge.bin")
	mustWrite(t, huge, strings.Repeat("x", 500))
	var logged bytes.Buffer
	sy := newSyncer(home, t.TempDir(), b, slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{Level: slog.LevelWarn})))
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	passes := func(n int) int {
		t.Helper()
		for range n {
			if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
				t.Fatal(err)
			}
		}
		return strings.Count(logged.String(), "too large to sync")
	}
	if n := passes(3); n != 1 {
		t.Fatalf("three passes warned %d times about one oversized file, want once:\n%s", n, logged.String())
	}
	mustWrite(t, huge, strings.Repeat("x", 600))
	if n := passes(2); n != 2 {
		t.Fatalf("%d warnings after the file changed size, want one more", n)
	}
}

// A plugin's SQLite database is sent as blocks, like bb.db: after a small
// write a pass uploads the blocks that changed, not the database, and the
// other box gets a database that opens and has the row.
func TestPluginDBSyncsByBlock(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	homeA, stateA, homeB := t.TempDir(), t.TempDir(), t.TempDir()
	seedBBDB(t, homeA)
	rel := ".bb/plugins/p/data.db"
	path := filepath.Join(homeA, filepath.FromSlash(rel))
	os.MkdirAll(filepath.Dir(path), 0o755)
	db, err := openSQLite(path, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	exec := func(q string) {
		t.Helper()
		if _, err := db.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	exec(`PRAGMA journal_mode=WAL`)
	exec(`CREATE TABLE cards(id INTEGER PRIMARY KEY, title TEXT, body BLOB)`)
	for range 60 {
		exec(`INSERT INTO cards(title, body) VALUES ('t', randomblob(12000))`) // about 12 blocks
	}
	sy := newSyncer(homeA, stateA, b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() Entry {
		t.Helper()
		if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
		return m.Files[rel]
	}
	first := upload()
	if first.Kind != kindSQLite || len(first.Segments) < 8 {
		t.Fatalf("entry = kind %q with %d segments, want the database as blocks", first.Kind, len(first.Segments))
	}
	sent := func() (n int) {
		ms.mu.Lock()
		defer ms.mu.Unlock()
		for key, o := range ms.objs {
			if strings.HasPrefix(key, "bbd/packs/") {
				n += len(o.data)
			}
		}
		return n
	}
	whole := sent()

	exec(`UPDATE cards SET title = 'changed' WHERE id = 30`)
	second := upload()
	same := 0
	for i := range first.Segments {
		if i < len(second.Segments) && first.Segments[i] == second.Segments[i] {
			same++
		}
	}
	if same < len(first.Segments)-3 || second.SHA == first.SHA {
		t.Fatalf("%d of %d blocks kept after one small write", same, len(first.Segments))
	}
	if more := sent() - whole; more > whole/4 {
		t.Fatalf("one small write uploaded %d bytes; the first pass was %d", more, whole)
	}
	if left, _ := os.ReadDir(filepath.Join(stateA, "tmp")); len(left) > 0 {
		t.Errorf("%d temp files left in the state dir", len(left))
	}

	stored, _, err := loadManifest(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	if err := newSyncer(homeB, t.TempDir(), b, slog.Default()).ApplyFiles(ctx, stored); err != nil {
		t.Fatal(err)
	}
	got, err := openSQLite(filepath.Join(homeB, filepath.FromSlash(rel)), true)
	if err != nil {
		t.Fatal(err)
	}
	defer got.Close()
	var n int
	var title, check string
	if err := got.QueryRow(`SELECT count(*), (SELECT title FROM cards WHERE id = 30) FROM cards`).Scan(&n, &title); err != nil || n != 60 || title != "changed" {
		t.Fatalf("restored database: %d rows, row 30 = %q (%v)", n, title, err)
	}
	if err := got.QueryRow(`PRAGMA integrity_check`).Scan(&check); err != nil || check != "ok" {
		t.Fatalf("restored database integrity: %q (%v)", check, err)
	}

	// The other box now has every block but the ones the next write
	// changes. A take must fetch those and no others, and must not hold the
	// database in memory to put it together. The first pack, where the
	// blocks that did not change live, is taken out of the bucket to show
	// that nothing is read from it.
	got.Close()
	exec(`UPDATE cards SET title = 'again' WHERE id = 31`)
	upload()
	if stored, _, err = loadManifest(ctx, b); err != nil {
		t.Fatal(err)
	}
	ms.mu.Lock()
	delete(ms.objs, "bbd/"+first.Segments[0].Pack)
	ms.mu.Unlock()
	if err := newSyncer(homeB, t.TempDir(), b, slog.Default()).ApplyFiles(ctx, stored); err != nil {
		t.Fatal("take after one more small write:", err)
	}
	again, err := openSQLite(filepath.Join(homeB, filepath.FromSlash(rel)), true)
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	if err := again.QueryRow(`SELECT count(*), (SELECT title FROM cards WHERE id = 31) FROM cards`).Scan(&n, &title); err != nil || n != 60 || title != "again" {
		t.Fatalf("database after the second take: %d rows, row 31 = %q (%v)", n, title, err)
	}
	if err := again.QueryRow(`PRAGMA integrity_check`).Scan(&check); err != nil || check != "ok" {
		t.Fatalf("database after the second take, integrity: %q (%v)", check, err)
	}
	// Nothing of the staging copy is left, the -wal and -shm that checking
	// it made included: the next pass would publish them as files.
	if left, _ := filepath.Glob(filepath.Join(filepath.Dir(filepath.Join(homeB, filepath.FromSlash(rel))), ".*.bbd-tmp*")); len(left) > 0 {
		t.Errorf("staging files left beside the database: %v", left)
	}

	// A box with no copy needs every block, and the first pack is gone. That
	// is a restore that could not fetch, not one --force may accept with
	// some items left as they were.
	err = newSyncer(t.TempDir(), t.TempDir(), b, slog.Default()).ApplyFiles(ctx, stored)
	if err == nil || errors.Is(err, errPartialRestore) || !strings.Contains(err.Error(), "fetch blobs") {
		t.Fatalf("restore with a pack missing = %v, want a fetch error", err)
	}
}

// The walk takes an item's path relative to $HOME by cutting the home prefix
// off. That has to hold for a home given with a trailing slash too.
func TestWalkRelativePaths(t *testing.T) {
	home := t.TempDir()
	mustWrite(t, filepath.Join(home, ".bb", "a.txt"), "a")
	mustWrite(t, filepath.Join(home, ".bb", "sub", "b.txt"), "b")
	t.Chdir(home)
	// "." and "" are a home given as the current directory, or not at all.
	for _, given := range []string{home, home + "/", ".", "", "../" + filepath.Base(home)} {
		s := newSyncer(given, t.TempDir(), nil, slog.Default())
		var rels []string
		for _, it := range s.walkPlain(filepath.Join(s.home, ".bb"), 0, nil) {
			rels = append(rels, it.rel)
		}
		if want := []string{".bb/a.txt", ".bb/sub/b.txt"}; !reflect.DeepEqual(rels, want) {
			t.Errorf("home %q: walked %v, want %v", given, rels, want)
		}
	}
	// The root directory cannot be written to here; its paths are "/.bb/a.txt".
	if cut := homeCut("/"); "/.bb/a.txt"[cut:] != ".bb/a.txt" {
		t.Errorf("home /: a path is cut to %q", "/.bb/a.txt"[cut:])
	}
}

// A session log changes on every pass while the session is active, and a
// chunk of the file table is uploaded whole when one entry in it changes.
// Logs therefore live in chunks of their own, so that appending a line does
// not send the entries of a few hundred files that did not change.
func TestSessionEntriesHaveTheirOwnChunks(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()
	home := t.TempDir()
	w := seedBBDB(t, home)
	if _, err := w.Exec(`INSERT INTO threads VALUES ('t1', 'claude-code', NULL);
		INSERT INTO events VALUES ('e1','t1','sess-1','thread/identity')`); err != nil {
		t.Fatal(err)
	}
	for i := range 2000 {
		mustWrite(t, filepath.Join(home, ".bb", "ts", fmt.Sprintf("f%04d.md", i)), fmt.Sprint(i))
	}
	logRel := ".claude/projects/p/sess-1.jsonl"
	logPath := filepath.Join(home, filepath.FromSlash(logRel))
	mustWrite(t, logPath, "{\"n\":1}\n")
	sy := newSyncer(home, t.TempDir(), b, slog.Default())
	m, etag := &Manifest{Files: map[string]Entry{}}, ""
	upload := func() map[int]BlobRef {
		t.Helper()
		if _, err := sy.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
		return maps.Clone(m.FileChunks)
	}
	first := upload()
	if c := fileChunkOf(logRel, kindAppend); c < fileChunkCount {
		t.Fatalf("a log's entry is in chunk %d, among the plain files", c)
	}

	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString("{\"n\":2}\n")
	f.Close()
	second := upload()
	var changed []int
	for c := range chunkCount {
		if first[c] != second[c] {
			changed = append(changed, c)
		}
	}
	if len(changed) != 1 || changed[0] < fileChunkCount {
		t.Fatalf("one appended line rewrote chunks %v, want one chunk of session entries", changed)
	}
	ms.mu.Lock()
	pack := len(ms.objs["bbd/"+taggedPackKey(1, m.PackSeq, sy.packTag)].data)
	ms.mu.Unlock()
	if pack == 0 || pack > 1024 {
		t.Fatalf("one appended line uploaded a %d-byte pack", pack)
	}
	// What is in the bucket reads back as the table in memory.
	stored, _, err := loadManifest(ctx, b)
	if err != nil || !reflect.DeepEqual(stored.Files, m.Files) {
		t.Fatalf("file table in the bucket differs from the one in memory (%v)", err)
	}
}
