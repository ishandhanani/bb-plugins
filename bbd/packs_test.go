package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// memS3 is a tiny in-memory path-style S3 server supporting PutObject (with
// If-Match / If-None-Match), GetObject (with Range), DeleteObject, and
// ListObjectsV2. Lets unit tests exercise the full Bucket + PackWriter +
// FetchBlobs stack without external services.
type memS3 struct {
	mu      sync.Mutex
	objs    map[string]memObj
	seq     int
	getReqs int
	putReqs int
	// stallGet names a key whose range reads send half of what was asked
	// for and then nothing more, with the connection left open.
	stallGet string
	// onPut, when set, runs before each PUT outside the lock (so it may
	// block). A non-zero status is sent back as the response; store says
	// whether the object is written anyway, which is what a client sees when
	// the request lands and the response is lost.
	onPut func(key string) (status int, store bool)
}

type memObj struct {
	data []byte
	etag string
	mod  time.Time
}

func newTestBucket(t *testing.T) (*Bucket, *memS3) {
	t.Helper()
	m := &memS3{objs: map[string]memObj{}}
	srv := httptest.NewServer(http.HandlerFunc(m.serve))
	t.Cleanup(srv.Close)
	cfg := &Config{Bucket: "test", Prefix: "bbd", Region: "auto"}
	b := newBucket(cfg, creds{keyID: "k", secret: "s", endpoint: srv.URL})
	return b, m
}

func (m *memS3) serve(w http.ResponseWriter, r *http.Request) {
	key := strings.TrimPrefix(r.URL.Path, "/test/")
	failStatus, store := 0, true
	if r.Method == http.MethodPut && m.onPut != nil {
		if failStatus, store = m.onPut(key); failStatus == 0 {
			store = true
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	switch r.Method {
	case http.MethodPut:
		m.putReqs++
		if !store {
			w.WriteHeader(failStatus)
			return
		}
		cur, exists := m.objs[key]
		if r.Header.Get("If-None-Match") == "*" && exists {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		if im := r.Header.Get("If-Match"); im != "" && (!exists || cur.etag != im) {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		data, _ := io.ReadAll(r.Body)
		m.seq++
		etag := fmt.Sprintf(`"e%d"`, m.seq)
		m.objs[key] = memObj{data: data, etag: etag, mod: time.Now().UTC()}
		if failStatus != 0 {
			w.WriteHeader(failStatus)
			return
		}
		w.Header().Set("ETag", etag)
		w.WriteHeader(http.StatusOK)

	case http.MethodGet:
		if r.URL.Query().Get("list-type") == "2" {
			prefix := r.URL.Query().Get("prefix")
			type contents struct {
				Key          string `xml:"Key"`
				LastModified string `xml:"LastModified"`
				Size         int64  `xml:"Size"`
			}
			type listResp struct {
				XMLName     xml.Name   `xml:"ListBucketResult"`
				IsTruncated bool       `xml:"IsTruncated"`
				Contents    []contents `xml:"Contents"`
			}
			var keys []string
			for k := range m.objs {
				if strings.HasPrefix(k, prefix) {
					keys = append(keys, k)
				}
			}
			sort.Strings(keys)
			var resp listResp
			for _, k := range keys {
				o := m.objs[k]
				resp.Contents = append(resp.Contents, contents{
					Key:          k,
					LastModified: o.mod.Format(time.RFC3339),
					Size:         int64(len(o.data)),
				})
			}
			w.Header().Set("Content-Type", "application/xml")
			_ = xml.NewEncoder(w).Encode(resp)
			return
		}
		m.getReqs++
		o, ok := m.objs[key]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("ETag", o.etag)
		w.Header().Set("Last-Modified", o.mod.UTC().Format(http.TimeFormat))
		if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
			parts := strings.SplitN(strings.TrimPrefix(rng, "bytes="), "-", 2)
			s, _ := strconv.ParseInt(parts[0], 10, 64)
			e, _ := strconv.ParseInt(parts[1], 10, 64)
			if e >= int64(len(o.data)) {
				e = int64(len(o.data)) - 1
			}
			slice := o.data[s : e+1]
			w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
			w.WriteHeader(http.StatusPartialContent)
			if key == m.stallGet {
				_, _ = w.Write(slice[:len(slice)/2])
				w.(http.Flusher).Flush()
				m.mu.Unlock()
				<-r.Context().Done() // until the client gives up
				m.mu.Lock()
				return
			}
			_, _ = w.Write(slice)
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(o.data)))
		_, _ = w.Write(o.data)

	case http.MethodDelete:
		delete(m.objs, key)
		w.WriteHeader(http.StatusNoContent)
	}
}

func TestBlockRecipeRoundTrip(t *testing.T) {
	sum1 := sha256.Sum256([]byte("block-1"))
	sum2 := sha256.Sum256([]byte("block-2"))
	rec := &BlockRecipe{
		FileSize:  100000,
		BlockSize: bbBlockSize,
		PageSize:  4096,
		Blocks: []BlobRef{
			{SHA: hex.EncodeToString(sum1[:]), Size: 65536, Pack: "packs/e1-000001.pack", Off: 0, ZLen: 1234},
			{SHA: hex.EncodeToString(sum2[:]), Size: 34464, Pack: "packs/e1-000002.pack", Off: 500, ZLen: 900},
		},
	}
	enc, err := encodeRecipe(rec)
	if err != nil {
		t.Fatal(err)
	}
	dec, err := decodeRecipe(enc)
	if err != nil {
		t.Fatal(err)
	}
	if dec.FileSize != rec.FileSize || dec.BlockSize != rec.BlockSize || dec.PageSize != rec.PageSize || len(dec.Blocks) != 2 {
		t.Fatalf("mismatch: %+v vs %+v", dec, rec)
	}
	for i := range rec.Blocks {
		if dec.Blocks[i] != rec.Blocks[i] {
			t.Fatalf("block %d mismatch: %+v vs %+v", i, dec.Blocks[i], rec.Blocks[i])
		}
	}
}

func TestPackDedupAndCoalescedRangeFetch(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()

	pw := newPackWriter(ctx, b, func() string { return taggedPackKey(1, 1, "t") }, t.TempDir(), nil)
	r1, err := pw.AddBytes([]byte("hello world"))
	if err != nil {
		t.Fatal(err)
	}
	// Duplicate content via AddReader must dedup to the exact same BlobRef.
	r1dup, err := pw.AddReader(strings.NewReader("hello world"))
	if err != nil {
		t.Fatal(err)
	}
	if r1 != r1dup {
		t.Fatalf("dedup failed: %+v vs %+v", r1, r1dup)
	}
	// Mix AddReader and AddBytes in the same pack.
	r2, err := pw.AddReader(strings.NewReader("second stream payload"))
	if err != nil {
		t.Fatal(err)
	}
	r3, err := pw.AddBytes([]byte("third bytes payload"))
	if err != nil {
		t.Fatal(err)
	}
	packs, err := pw.Finish()
	if err != nil || len(packs) != 1 || packs[0].Key != taggedPackKey(1, 1, "t") || packs[0].Size == 0 {
		t.Fatalf("finish: %+v err=%v", packs, err)
	}

	got := make([][]byte, 3)
	if err := FetchBlobs(ctx, b, []BlobRef{r3, r1, r2}, 4, func(i int, raw []byte) error {
		got[i] = raw
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if string(got[0]) != "third bytes payload" || string(got[1]) != "hello world" || string(got[2]) != "second stream payload" {
		t.Fatalf("unexpected fetched blobs: %q %q %q", got[0], got[1], got[2])
	}
	// All 3 blobs are adjacent in one pack so FetchBlobs must coalesce them into 1 Range GET.
	if ms.getReqs != 1 {
		t.Errorf("expected 1 coalesced Range GET, got %d", ms.getReqs)
	}
}

func TestBBDBIncrementalSyncAndVacuum(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()

	homeA, stateA := t.TempDir(), t.TempDir()
	homeB, stateB := t.TempDir(), t.TempDir()
	dbA := filepath.Join(homeA, ".bb", "bb.db")
	dbB := filepath.Join(homeB, ".bb", "bb.db")
	os.MkdirAll(filepath.Dir(dbA), 0o755)
	os.MkdirAll(filepath.Dir(dbB), 0o755)

	// Seed a multi-block WAL database (~1 MB) on A with uncheckpointed WAL frames.
	w, err := openSQLite(dbA, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`PRAGMA journal_mode=WAL`,
		`PRAGMA wal_autocheckpoint=0`,
		`CREATE TABLE threads (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, deleted_at INTEGER)`,
		`CREATE TABLE events (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT, type TEXT NOT NULL)`,
		`CREATE TABLE blobs (id INTEGER PRIMARY KEY, body BLOB)`,
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	for i := range 80 {
		if _, err := w.Exec(`INSERT INTO blobs(body) VALUES (randomblob(12000))`); err != nil {
			t.Fatalf("insert %d: %v", i, err)
		}
	}

	syA := newSyncer(homeA, stateA, b, slog.Default())
	syB := newSyncer(homeB, stateB, b, slog.Default())
	m := &Manifest{Files: map[string]Entry{}}
	etag := ""

	// 1. Initial upload from A (while writer still holds uncheckpointed WAL!).
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal("init upload:", err)
	}
	// Restore onto empty B.
	dl1, tot1, err := syB.restoreBBDB(ctx, m.BBDB)
	if err != nil {
		t.Fatal("restore 1:", err)
	}
	if dl1 != tot1 || tot1 < 10 {
		t.Fatalf("expected full cold restore of >=10 blocks, got %d/%d", dl1, tot1)
	}

	// 2. Small write on A (only 1 row!) -> incremental upload & incremental restore on B.
	if _, err := w.Exec(`INSERT INTO blobs(body) VALUES (CAST('marker-row' AS BLOB))`); err != nil {
		t.Fatal(err)
	}
	prevPackSeq := m.PackSeq
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal("delta upload:", err)
	}
	if m.PackSeq != prevPackSeq+1 {
		t.Fatalf("expected 1 delta pack, seq %d -> %d", prevPackSeq, m.PackSeq)
	}
	dl2, tot2, err := syB.restoreBBDB(ctx, m.BBDB)
	if err != nil {
		t.Fatal("restore 2:", err)
	}
	if dl2 == 0 || dl2 >= tot2/2 {
		t.Fatalf("expected small incremental block restore, got %d/%d", dl2, tot2)
	}
	chk, err := openSQLite(dbB, true)
	if err != nil {
		t.Fatal(err)
	}
	var cnt int
	if err := chk.QueryRow(`SELECT count(*) FROM blobs WHERE body = CAST('marker-row' AS BLOB)`).Scan(&cnt); err != nil || cnt != 1 {
		t.Fatalf("marker-row missing on B: cnt=%d err=%v", cnt, err)
	}
	chk.Close()

	// 3. Delete half the rows and VACUUM (shrinks file size!) -> sync & restore on B.
	if _, err := w.Exec(`DELETE FROM blobs WHERE id <= 40`); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Exec(`VACUUM`); err != nil {
		t.Fatal(err)
	}
	w.Close()

	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal("post-vacuum upload:", err)
	}
	if _, _, err := syB.restoreBBDB(ctx, m.BBDB); err != nil {
		t.Fatal("post-vacuum restore:", err)
	}
	chk, err = openSQLite(dbB, true)
	if err != nil {
		t.Fatal(err)
	}
	if err := chk.QueryRow(`SELECT count(*) FROM blobs`).Scan(&cnt); err != nil || cnt != 41 {
		t.Fatalf("expected 41 rows after vacuum restore, got %d err=%v", cnt, err)
	}
	chk.Close()
}

func TestAppendOnlyJSONLIncremental(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()

	homeA, stateA := t.TempDir(), t.TempDir()
	homeB, stateB := t.TempDir(), t.TempDir()
	dbA := filepath.Join(homeA, ".bb", "bb.db")
	os.MkdirAll(filepath.Dir(dbA), 0o755)
	db, _ := openSQLite(dbA, false)
	db.Exec(`PRAGMA journal_mode=WAL;
		CREATE TABLE threads (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, deleted_at INTEGER);
		CREATE TABLE events (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT, type TEXT NOT NULL);
		INSERT INTO threads VALUES ('t1', 'claude-code', NULL);
		INSERT INTO events VALUES ('e1', 't1', 'sess-1', 'thread/identity');`)
	db.Close()

	rel := ".claude/projects/p/sess-1.jsonl"
	pathA := filepath.Join(homeA, rel)
	pathB := filepath.Join(homeB, rel)
	mustWrite(t, pathA, strings.Repeat(`{"msg":"initial line"}`+"\n", 50))

	syA := newSyncer(homeA, stateA, b, slog.Default())
	syB := newSyncer(homeB, stateB, b, slog.Default())
	m := &Manifest{Files: map[string]Entry{}}
	etag := ""

	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if e := m.Files[rel]; e.Kind != kindAppend || len(e.Segments) != 1 {
		t.Fatalf("expected 1 append segment, got %+v", e)
	}
	if err := syB.Apply(ctx, m); err != nil {
		t.Fatal(err)
	}

	// Append one small line on A -> must produce a 2nd tiny segment!
	f, _ := os.OpenFile(pathA, os.O_APPEND|os.O_WRONLY, 0o644)
	f.WriteString("{\"msg\":\"appended\"}\n")
	f.Close()

	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	e := m.Files[rel]
	if len(e.Segments) != 2 || e.Segments[1].Size != int64(len("{\"msg\":\"appended\"}\n")) {
		t.Fatalf("expected 2nd tiny segment, got %+v", e.Segments)
	}
	if err := syB.Apply(ctx, m); err != nil {
		t.Fatal(err)
	}
	gotA, _ := os.ReadFile(pathA)
	gotB, _ := os.ReadFile(pathB)
	if !bytes.Equal(gotA, gotB) {
		t.Fatalf("append mismatch after restore")
	}

	// Truncate/rewrite on A -> must cleanly reset to 1 segment and restore accurately.
	mustWrite(t, pathA, "{\"msg\":\"rewritten\"}\n")
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if len(m.Files[rel].Segments) != 1 {
		t.Fatalf("expected reset to 1 segment on rewrite, got %d", len(m.Files[rel].Segments))
	}
	if err := syB.Apply(ctx, m); err != nil {
		t.Fatal(err)
	}
	gotB, _ = os.ReadFile(pathB)
	if string(gotB) != "{\"msg\":\"rewritten\"}\n" {
		t.Fatalf("rewrite restore got %q", string(gotB))
	}
}

func TestDevinIncrementalDeltaAndDeletionFallback(t *testing.T) {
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
			`PRAGMA foreign_keys=ON`,
			`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, last_activity_at INTEGER)`,
			`CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL, chat_message TEXT NOT NULL, FOREIGN KEY(session_id) REFERENCES sessions(id), UNIQUE(session_id,node_id))`,
			`CREATE TABLE tool_call_state (session_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, j TEXT, PRIMARY KEY(session_id, tool_call_id), FOREIGN KEY(session_id) REFERENCES sessions(id))`,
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
	exec := func(s *Syncer, q string, args ...any) {
		db, _ := openSQLite(s.devinDB(), false)
		defer db.Close()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(q, err)
		}
	}
	queryInt := func(s *Syncer, q string) int {
		db, _ := openSQLite(s.devinDB(), true)
		defer db.Close()
		var n int
		if err := db.QueryRow(q).Scan(&n); err != nil {
			t.Fatal(q, err)
		}
		return n
	}

	a, b := mk(t.TempDir()), mk(t.TempDir())
	exec(a, `INSERT INTO sessions VALUES ('s1','v1',1)`)
	exec(a, `INSERT INTO message_nodes (session_id,node_id,chat_message) VALUES ('s1',1,'{"content":"first"}'),('s1',2,'{"content":"second"}')`)
	exec(a, `INSERT INTO tool_call_state VALUES ('s1','tc1','{"status":"running"}')`)
	exec(b, `INSERT INTO sessions VALUES ('own','mine',1)`)
	exec(b, `INSERT INTO message_nodes (session_id,node_id,chat_message) VALUES ('own',1,'{"content":"keep"}')`)

	// 1. Initial full export from A -> import on B.
	var fullBuf bytes.Buffer
	wmA, mode, err := a.exportDevinDelta("s1", nil, &fullBuf)
	if err != nil || mode != "full" {
		t.Fatalf("full export: mode=%s err=%v", mode, err)
	}
	if _, err := b.importDevinSegments("s1", [][]byte{fullBuf.Bytes()}); err != nil {
		t.Fatal(err)
	}
	origRowID := queryInt(b, `SELECT row_id FROM message_nodes WHERE session_id='s1' AND node_id=1`)

	// 2. Append 1 node + update sessions & tool_call_state on A -> delta export -> delta import on B.
	exec(a, `UPDATE sessions SET title='v2', last_activity_at=2 WHERE id='s1'`)
	exec(a, `INSERT INTO message_nodes (session_id,node_id,chat_message) VALUES ('s1',3,'{"content":"narwhal"}')`)
	exec(a, `UPDATE tool_call_state SET j='{"status":"done"}' WHERE session_id='s1' AND tool_call_id='tc1'`)

	var deltaBuf bytes.Buffer
	wmA2, mode, err := a.exportDevinDelta("s1", wmA, &deltaBuf)
	if err != nil || mode != "delta" {
		t.Fatalf("expected delta export, got mode=%s err=%v", mode, err)
	}
	if strings.Contains(deltaBuf.String(), "first") || strings.Contains(deltaBuf.String(), "second") {
		t.Fatalf("delta should not re-export old message_nodes: %s", deltaBuf.String())
	}
	if _, err := b.importDevinSegments("s1", [][]byte{deltaBuf.Bytes()}); err != nil {
		t.Fatal(err)
	}
	// Verify existing row_id was NOT deleted/reassigned on B!
	afterRowID := queryInt(b, `SELECT row_id FROM message_nodes WHERE session_id='s1' AND node_id=1`)
	if afterRowID != origRowID {
		t.Fatalf("delta import reassigned existing row_id: %d -> %d", origRowID, afterRowID)
	}
	if n := queryInt(b, `SELECT count(*) FROM message_search WHERE message_search MATCH 'narwhal'`); n != 1 {
		t.Fatalf("FTS missing delta message: %d", n)
	}
	if n := queryInt(b, `SELECT count(*) FROM sessions WHERE id='s1' AND title='v2'`); n != 1 {
		t.Fatalf("sessions title did not update in place")
	}
	if n := queryInt(b, `SELECT count(*) FROM tool_call_state WHERE session_id='s1' AND j='{"status":"done"}'`); n != 1 {
		t.Fatalf("tool_call_state did not update")
	}
	if n := queryInt(b, `SELECT count(*) FROM message_nodes WHERE session_id='own'`); n != 1 {
		t.Fatalf("B's own session touched")
	}

	// 2b. Tool-call rows are compared by content: a delta carries the ones
	// that changed and the keys that are gone, not the whole table.
	exec(a, `INSERT INTO tool_call_state VALUES ('s1','tc2','{"status":"kept as it is"}'),('s1','tc3','{"status":"to be removed"}')`)
	var d2 bytes.Buffer
	wmA2b, mode, err := a.exportDevinDelta("s1", wmA2, &d2)
	if err != nil || mode != "delta" {
		t.Fatalf("delta 2b: mode=%s err=%v", mode, err)
	}
	if strings.Contains(d2.String(), `{\"status\":\"done\"}`) || !strings.Contains(d2.String(), "kept as it is") {
		t.Fatalf("delta must hold the two new tool calls and not the unchanged one: %s", d2.String())
	}
	if _, err := b.importDevinSegments("s1", [][]byte{d2.Bytes()}); err != nil {
		t.Fatal(err)
	}
	exec(a, `UPDATE tool_call_state SET j='{"status":"redone"}' WHERE session_id='s1' AND tool_call_id='tc1'`)
	exec(a, `DELETE FROM tool_call_state WHERE session_id='s1' AND tool_call_id='tc3'`)
	var d3 bytes.Buffer
	wmA2, mode, err = a.exportDevinDelta("s1", wmA2b, &d3)
	if err != nil || mode != "delta" {
		t.Fatalf("delta 2c: mode=%s err=%v", mode, err)
	}
	if strings.Contains(d3.String(), "kept as it is") || !strings.Contains(d3.String(), "redone") || !strings.Contains(d3.String(), `"d":{`) {
		t.Fatalf("delta must hold the rewritten row and the deletion only: %s", d3.String())
	}
	wmB, err := b.importDevinSegments("s1", [][]byte{d3.Bytes()})
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]int{"tc1": 1, "tc2": 1, "tc3": 0} {
		if n := queryInt(b, `SELECT count(*) FROM tool_call_state WHERE session_id='s1' AND tool_call_id='`+id+`'`); n != want {
			t.Fatalf("tool call %s on B: %d rows, want %d", id, n, want)
		}
	}
	if n := queryInt(b, `SELECT count(*) FROM tool_call_state WHERE session_id='s1' AND tool_call_id='tc1' AND j='{"status":"redone"}'`); n != 1 {
		t.Fatalf("rewritten tool call did not reach B")
	}
	// B can now continue the chain itself: with nothing changed since the
	// import, its delta is the session row alone.
	var fromB bytes.Buffer
	if _, mode, err := b.exportDevinDelta("s1", wmB, &fromB); err != nil || mode != "delta" {
		t.Fatalf("delta from the importing box: mode=%s err=%v", mode, err)
	}
	if strings.Contains(fromB.String(), "tool_call_state") || strings.Contains(fromB.String(), "message_nodes") {
		t.Fatalf("delta from the importing box repeats rows it imported: %s", fromB.String())
	}

	// 2c. A message already sent is rewritten in place to another length:
	// no row is new and none is gone, yet the next segment must be a full
	// one, or the rewrite never leaves this box. The cheap probe that
	// decides whether to export at all must see such a rewrite too.
	fp := func() string {
		t.Helper()
		items, err := a.devinItems([]string{"s1"}, map[string]bool{})
		if err != nil || len(items) != 1 {
			t.Fatalf("devinItems = %v, %v", items, err)
		}
		return items[0].fp
	}
	before := fp()
	exec(a, `UPDATE tool_call_state SET j='{"status":"redone, and longer"}' WHERE session_id='s1' AND tool_call_id='tc1'`)
	if fp() == before {
		t.Fatal("fingerprint unchanged after a tool call was rewritten in place")
	}
	before = fp()
	if fp() != before {
		t.Fatal("fingerprint moved with nothing written")
	}
	exec(a, `UPDATE message_nodes SET chat_message='{"content":"first, edited"}' WHERE session_id='s1' AND node_id=1`)
	if fp() == before {
		t.Fatal("fingerprint unchanged after a message was rewritten in place")
	}
	var rewritten bytes.Buffer
	if wmA2, mode, err = a.exportDevinDelta("s1", wmA2, &rewritten); err != nil || mode != "full" {
		t.Fatalf("segment after an in-place rewrite: mode=%s err=%v, want full", mode, err)
	}
	if _, err := b.importDevinSegments("s1", [][]byte{rewritten.Bytes()}); err != nil {
		t.Fatal(err)
	}
	if n := queryInt(b, `SELECT count(*) FROM message_nodes WHERE session_id='s1' AND chat_message='{"content":"first, edited"}'`); n != 1 {
		t.Fatal("the rewritten message did not reach B")
	}

	// The probe's answer is kept per list of ids, not per its spelling:
	// one id with a comma in it is not the two ids around the comma.
	if items, err := a.devinItems([]string{"s1,nobody"}, map[string]bool{}); err != nil || len(items) != 0 {
		t.Fatalf("devinItems for an id no session has = %v, %v", items, err)
	}
	if items, err := a.devinItems([]string{"s1", "nobody"}, map[string]bool{}); err != nil || len(items) != 1 {
		t.Fatalf("devinItems = %v, %v: two ids got the answer kept for one id with a comma in it", items, err)
	}

	// 2d. Two messages already sent trade a byte: the count and the plain
	// sum of the lengths are where they were.
	before = fp()
	sum := func() int {
		return queryInt(a, `SELECT sum(octet_length(chat_message)) FROM message_nodes WHERE session_id='s1'`)
	}
	plain := sum()
	exec(a, `UPDATE message_nodes SET chat_message = json_set(chat_message, '$.content', json_extract(chat_message, '$.content') || 'x') WHERE rowid = (SELECT min(rowid) FROM message_nodes WHERE session_id='s1')`)
	exec(a, `UPDATE message_nodes SET chat_message = json_set(chat_message, '$.content', substr(json_extract(chat_message, '$.content'), 2)) WHERE rowid = (SELECT max(rowid) FROM message_nodes WHERE session_id='s1')`)
	if sum() != plain {
		t.Fatalf("the two rewrites changed the summed length from %d to %d; the case is not the one meant", plain, sum())
	}
	if fp() == before {
		t.Fatal("fingerprint unchanged after two messages traded a byte")
	}
	var traded bytes.Buffer
	if wmA2, mode, err = a.exportDevinDelta("s1", wmA2, &traded); err != nil || mode != "full" {
		t.Fatalf("segment after two messages traded a byte: mode=%s err=%v, want full", mode, err)
	}
	if _, err := b.importDevinSegments("s1", [][]byte{traded.Bytes()}); err != nil {
		t.Fatal(err)
	}

	// 3. Delete a prior message_node on A -> exporter must detect deletion and fall back to "full".
	exec(a, `DELETE FROM message_nodes WHERE session_id='s1' AND node_id=2`)
	var resetBuf bytes.Buffer
	if _, mode, err := a.exportDevinDelta("s1", wmA2, &resetBuf); err != nil || mode != "full" {
		t.Fatalf("expected fallback to full after delete, got mode=%s err=%v", mode, err)
	}
	if _, err := b.importDevinSegments("s1", [][]byte{resetBuf.Bytes()}); err != nil {
		t.Fatal(err)
	}
	if n := queryInt(b, `SELECT count(*) FROM message_nodes WHERE session_id='s1'`); n != 2 {
		t.Fatalf("expected 2 nodes after full reset import, got %d", n)
	}
	if n := queryInt(b, `SELECT count(*) FROM message_search WHERE message_search MATCH 'second'`); n != 0 {
		t.Fatalf("FTS kept deleted message after full reset")
	}
}

// A delta names a row that is gone by its primary key, and the importing box
// checks the session in that key. A table whose key does not carry the
// session cannot be sent that way: the delta's deletion was refused on the
// other box. Such a table is not compared row by row; with it in the
// database, sessions go out in full.
func TestDevinTableKeyedWithoutItsSession(t *testing.T) {
	mk := func() *Syncer {
		home := t.TempDir()
		p := filepath.Join(home, ".local/share/devin/cli/sessions.db")
		os.MkdirAll(filepath.Dir(p), 0o755)
		db, err := openSQLite(p, false)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		for _, q := range []string{
			`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, last_activity_at INTEGER)`,
			`CREATE TABLE notes (call_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, j TEXT)`,
		} {
			if _, err := db.Exec(q); err != nil {
				t.Fatal(q, err)
			}
		}
		return &Syncer{home: home, log: slog.Default()}
	}
	exec := func(s *Syncer, q string) {
		t.Helper()
		db, _ := openSQLite(s.devinDB(), false)
		defer db.Close()
		if _, err := db.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	a, b := mk(), mk()
	exec(a, `INSERT INTO sessions VALUES ('s1','v1',1)`)
	exec(a, `INSERT INTO notes VALUES ('c1','s1','one'), ('c2','s1','two')`)
	var first bytes.Buffer
	wm, _, err := a.exportDevinDelta("s1", nil, &first)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.importDevinSegments("s1", [][]byte{first.Bytes()}); err != nil {
		t.Fatal(err)
	}

	exec(a, `DELETE FROM notes WHERE call_id = 'c2'`)
	exec(a, `UPDATE sessions SET last_activity_at = 2 WHERE id = 's1'`)
	var second bytes.Buffer
	_, mode, err := a.exportDevinDelta("s1", wm, &second)
	if err != nil || mode != "full" {
		t.Fatalf("segment after a row of notes went: mode=%s err=%v, want a full one", mode, err)
	}
	if _, err := b.importDevinSegments("s1", [][]byte{second.Bytes()}); err != nil {
		t.Fatal("import of the segment after a row of notes went:", err)
	}
	db, _ := openSQLite(b.devinDB(), true)
	defer db.Close()
	var left string
	if err := db.QueryRow(`SELECT group_concat(call_id) FROM notes WHERE session_id = 's1'`).Scan(&left); err != nil || left != "c1" {
		t.Fatalf("notes on the other box: %q (%v), want c1 alone", left, err)
	}
}

// Such a table makes every export a full one, which nothing else in the log
// explains: the pass that first sees it says so once, by name, and says
// nothing of the tables it can send as deltas.
func TestDevinTableKeyedWithoutItsSessionIsWarnedAboutOnce(t *testing.T) {
	home := t.TempDir()
	p := filepath.Join(home, ".local/share/devin/cli/sessions.db")
	os.MkdirAll(filepath.Dir(p), 0o755)
	db, err := openSQLite(p, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range []string{
		`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, last_activity_at INTEGER)`,
		`CREATE TABLE message_nodes (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, j TEXT)`,
		`CREATE TABLE tool_calls (session_id TEXT NOT NULL, call_id TEXT NOT NULL, j TEXT, PRIMARY KEY (session_id, call_id))`,
		`CREATE TABLE notes (call_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, j TEXT)`,
		`INSERT INTO sessions VALUES ('s1','v1',1)`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	var logged bytes.Buffer
	s := &Syncer{home: home, log: slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{Level: slog.LevelWarn}))}
	// The probe keeps its last answer while neither the database nor the
	// list of sessions has changed, so each of these is a list it has not
	// seen and reads the tables again.
	for _, ids := range [][]string{{"s1"}, {"s1", "s2"}, {"s1", "s3"}} {
		if items, err := s.devinItems(ids, map[string]bool{}); err != nil || len(items) != 1 {
			t.Fatalf("probe of %v: %d items, err %v", ids, len(items), err)
		}
	}
	if n := strings.Count(logged.String(), "table=notes"); n != 1 {
		t.Fatalf("three probes warned %d times about notes, want once:\n%s", n, logged.String())
	}
	if n := strings.Count(logged.String(), "level=WARN"); n != 1 {
		t.Fatalf("%d warnings, want the one about notes:\n%s", n, logged.String())
	}
}

// Prune deletes the packs the manifest does not name, whichever tenure wrote
// them: manifest.json is replaced in place, so a pack that only an earlier
// manifest named can never be read again. It leaves the packs of a later
// epoch alone.
func TestPackGC(t *testing.T) {
	b, ms := newTestBucket(t)
	ctx := context.Background()

	putPack := func(k string) {
		if _, err := b.Put(ctx, k, strings.NewReader("data"), 4, "", false); err != nil {
			t.Fatal(err)
		}
	}
	putPack("packs/e1-000001.pack") // from the last tenure, still named
	putPack("packs/e1-000002.pack") // from the last tenure, no longer named
	putPack("packs/e2-000002.pack")
	putPack("packs/e0-orphan.pack")

	m := &Manifest{
		Epoch: 2,
		Files: map[string]Entry{
			".bb/a": {Blob: &BlobRef{Pack: "packs/e2-000002.pack"}},
			".bb/b": {Blob: &BlobRef{Pack: "packs/e1-000001.pack"}},
		},
	}
	putPack("packs/e3-000001.pack") // from an owner that took over after us
	deleted, err := prunePacks(ctx, b, m, 2, 0)
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 2 {
		t.Fatalf("expected 2 packs deleted, got %d", deleted)
	}
	for _, k := range []string{"packs/e3-000001.pack", "packs/e1-000001.pack", "packs/e2-000002.pack"} {
		if _, ok := ms.objs["bbd/"+k]; !ok {
			t.Errorf("%s is named by the manifest or from a later epoch, and was deleted", k)
		}
	}
	for _, k := range []string{"packs/e1-000002.pack", "packs/e0-orphan.pack"} {
		if _, ok := ms.objs["bbd/"+k]; ok {
			t.Errorf("%s is named by nothing, and was kept", k)
		}
	}
}

func TestPackCompaction(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx := context.Background()

	homeA, stateA := t.TempDir(), t.TempDir()
	homeB, stateB := t.TempDir(), t.TempDir()
	dbA := filepath.Join(homeA, ".bb", "bb.db")
	os.MkdirAll(filepath.Dir(dbA), 0o755)
	db, err := openSQLite(dbA, false)
	if err != nil {
		t.Fatal(err)
	}
	db.Exec(`PRAGMA journal_mode=WAL;
		CREATE TABLE threads (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, deleted_at INTEGER);
		CREATE TABLE events (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT, type TEXT NOT NULL);`)
	db.Close()

	syA := newSyncer(homeA, stateA, b, slog.Default())
	syB := newSyncer(homeB, stateB, b, slog.Default())
	m := &Manifest{Files: map[string]Entry{}}
	etag := ""

	// Create 2 sparse packs by inflating their recorded PackSizes so
	// compactPacks triggers without allocating 64 MB in a unit test.
	mustWrite(t, filepath.Join(homeA, ".bb/f1.txt"), "file-one-v1")
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(homeA, ".bb/f2.txt"), "file-two-v1")
	if _, err := syA.Upload(ctx, m, &etag, 1, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	for p := range m.PackSizes {
		m.PackSizes[p] = 40 * 1024 * 1024 // mark sparse (>32 MB dead, <50% live)
	}
	compacted, err := syA.compactPacks(ctx, m, &etag, 1, syA.bbRecipe)
	if err != nil || !compacted {
		t.Fatalf("compactPacks: compacted=%v err=%v", compacted, err)
	}
	if len(m.PackSizes) != 1 {
		t.Fatalf("expected 1 compacted pack, got %v", m.PackSizes)
	}
	if deleted, err := prunePacks(ctx, b, m, 1, 0); err != nil || deleted != 2 {
		t.Fatalf("expected 2 old sparse packs pruned, got deleted=%d err=%v", deleted, err)
	}
	// The file table's chunks were in the packs that are gone now, so what
	// the bucket holds must have been written again into the new one.
	stored, _, err := loadManifest(ctx, b)
	if err != nil {
		t.Fatalf("manifest after compaction and prune: %v", err)
	}
	if len(stored.Files) != 2 {
		t.Fatalf("file table after compaction: %v", stored.Files)
	}
	if err := syB.Apply(ctx, stored); err != nil {
		t.Fatal(err)
	}
	b1, _ := os.ReadFile(filepath.Join(homeB, ".bb/f1.txt"))
	b2, _ := os.ReadFile(filepath.Join(homeB, ".bb/f2.txt"))
	if string(b1) != "file-one-v1" || string(b2) != "file-two-v1" {
		t.Fatalf("compacted restore mismatch: %q %q", b1, b2)
	}
}

// A fetch that is cancelled part-way must say so. It used to return nil with
// some blobs never delivered, and restore then wrote an empty file over a
// real one.
func TestFetchBlobsReportsCancellation(t *testing.T) {
	b, _ := newTestBucket(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// Two blobs in packs of their own, so they are two requests.
	var refs []BlobRef
	for i := range 2 {
		pw := newPackWriter(ctx, b, func() string { return taggedPackKey(1, int64(i+1), "t") }, t.TempDir(), nil)
		ref, err := pw.AddBytes([]byte(strings.Repeat("payload ", 100+i)))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pw.Finish(); err != nil {
			t.Fatal(err)
		}
		refs = append(refs, ref)
	}
	got := 0
	err := FetchBlobs(ctx, b, refs, 1, func(int, []byte) error {
		got++
		cancel() // the caller gives up after the first blob
		return nil
	})
	if got == len(refs) {
		t.Skip("both blobs arrived before the cancel took effect")
	}
	if err == nil {
		t.Fatalf("FetchBlobs returned nil after delivering %d of %d blobs", got, len(refs))
	}
}

// A range read whose body stops arriving, on a connection that stays open,
// has to fail. It used to block for good: nothing bounded a body once its
// headers were in.
func TestStalledRangeReadFails(t *testing.T) {
	defer func(d time.Duration) { stallTimeout = d }(stallTimeout)
	stallTimeout = 100 * time.Millisecond
	b, ms := newTestBucket(t)
	// Cancelled when the test ends, before the server is closed: if the
	// watchdog ever stops firing, the stalled GET must not keep the server,
	// and with it the test, from going down.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	pw := newPackWriter(ctx, b, func() string { return taggedPackKey(1, 1, "t") }, t.TempDir(), nil)
	ref, err := pw.AddBytes(bytes.Repeat([]byte("a blob that is long enough to be cut in half "), 50))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pw.Finish(); err != nil {
		t.Fatal(err)
	}
	fetch := func() error {
		result := make(chan error, 1)
		go func() { result <- FetchBlobs(ctx, b, []BlobRef{ref}, 1, func(int, []byte) error { return nil }) }()
		select {
		case err := <-result:
			return err
		case <-time.After(5 * time.Second):
			t.Fatal("the fetch is still waiting for a body that stopped")
			return nil
		}
	}
	if err := fetch(); err != nil {
		t.Fatalf("a healthy read: %v", err)
	}
	ms.stallGet = "bbd/" + ref.Pack
	if err := fetch(); !errors.Is(err, errStalled) {
		t.Fatalf("a stalled read = %v, want it reported as stalled", err)
	}
}

// scanFile reads the database file past SQLite, so it must give the snapshot
// SQLite gives. Both scans run inside one read transaction and are compared
// block for block. In WAL mode a second connection writes and a third
// checkpoints between the blocks of the first scan, so that pages move from
// the WAL into the file, and new frames arrive, under it. A rollback-journal
// database lets no writer in under a reader, so there the writes come
// between the scans.
func TestFileScanMatchesPageScan(t *testing.T) {
	writes := []string{
		`UPDATE t SET body = randomblob(700) WHERE id = abs(random()) % 600 + 1`,
		`INSERT INTO t(body) VALUES (randomblob(3000))`,
		`UPDATE t SET body = randomblob(5000) WHERE id = abs(random()) % 600 + 1`,
		`DELETE FROM t WHERE id = (SELECT max(id) FROM t WHERE id > 600)`,
		`UPDATE t SET body = randomblob(700) WHERE id = abs(random()) % 600 + 1`,
		`INSERT INTO t(body) VALUES (randomblob(9000))`,
	}
	for _, mode := range []string{"WAL", "DELETE"} {
		t.Run(mode, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "x.db")
			open := func() *sql.DB {
				db, err := openSQLite(p, false)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { db.Close() })
				return db
			}
			w := open()
			exec := func(q string) {
				t.Helper()
				if _, err := w.Exec(q); err != nil {
					t.Fatal(q, err)
				}
			}
			exec(`PRAGMA page_size=1024`)
			exec(`PRAGMA journal_mode=` + mode)
			exec(`PRAGMA wal_autocheckpoint=0`) // pages move only when the test says so
			exec(`PRAGMA synchronous=OFF`)      // the test does not pull the plug
			exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, body BLOB)`)
			exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 600) INSERT INTO t SELECT i, randomblob(700) FROM n`)
			ck := open()
			for _, q := range []string{
				`PRAGMA synchronous=OFF`,
				`PRAGMA busy_timeout=0`, // a checkpoint under a scan gives up, it does not wait
			} {
				if _, err := ck.Exec(q); err != nil {
					t.Fatal(q, err)
				}
			}
			wal := mode == "WAL"

			var mixed, short, clean, copied, edge int
			for round := range 16 {
				// What the scan finds: a log just truncated, a log with a
				// few frames, a log partly copied into the file, a log
				// with everything in it.
				for k := range 3 {
					exec(writes[(round+k)%len(writes)])
				}
				switch {
				case round%8 == 7:
					exec(`VACUUM`)
				case !wal:
				case round%4 == 0:
					exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
				case round%4 == 1:
					exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
					exec(writes[round%len(writes)])
					exec(writes[1])
				case round%4 == 2:
					exec(`PRAGMA wal_checkpoint(PASSIVE)`)
					exec(writes[round%len(writes)])
				default:
					// The line between what the file has and what it has not:
					// under a reader that keeps the log from restarting, a
					// checkpoint copies every frame so far, and one more
					// frame follows, of a page nothing else writes.
					hold := open()
					tx, err := hold.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
					if err != nil {
						t.Fatal(err)
					}
					var n int
					if err := tx.QueryRow(`SELECT count(*) FROM t`).Scan(&n); err != nil {
						t.Fatal(err)
					}
					exec(`PRAGMA wal_checkpoint(PASSIVE)`)
					exec(`UPDATE t SET body = randomblob(700) WHERE id = 5`)
					tx.Rollback()
					hold.Close()
				}
				// What readDBBlocks itself gives, whichever scan it picks,
				// while nothing else is writing.
				var whole [][]byte
				if _, _, _, err := readDBBlocks(p, 4096, func(_ int, blk []byte) error {
					whole = append(whole, bytes.Clone(blk))
					return nil
				}); err != nil {
					t.Fatalf("round %d: %v", round, err)
				}
				func() {
					// The raw descriptor is closed after the connection, as
					// in readDBBlocks.
					var files held
					defer files.close()
					db, err := openSQLite(p, true)
					if err != nil {
						t.Fatal(err)
					}
					defer db.Close()
					done := walBackfilled(p, &files) // before the snapshot
					tx, err := db.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
					if err != nil {
						t.Fatal(err)
					}
					defer tx.Rollback()
					sh, err := shapeOf(tx, 4096)
					if err != nil {
						t.Fatal(err)
					}
					inWAL, ok := walOnly(p, sh.pageSize, done)
					if !ok {
						t.Fatalf("round %d: WAL not readable", round)
					}
					if all, _, _ := walPages(p+"-wal", sh.pageSize); len(inWAL) < len(all) {
						copied++ // some of the log's pages are in the file already
						for _, frame := range all {
							if frame == done.frames+1 {
								edge++ // and the first frame that is not has a page to itself
								break
							}
						}
					}
					f, err := files.open(p)
					if err != nil {
						t.Fatal(err)
					}
					if st, _ := f.Stat(); st.Size() < sh.fileSize {
						short++
					}
					switch n := len(inWAL); {
					case n == 0:
						clean++
					case n < int(sh.pageCount)/2:
						mixed++
					}

					var direct [][]byte
					if err := scanFile(tx, f, sh, inWAL, func(idx int, blk []byte) error {
						direct = append(direct, bytes.Clone(blk))
						if !wal || idx%16 != 3 {
							return nil
						}
						exec(writes[(round+idx)%len(writes)])
						// Busy when the scan's snapshot is in the way.
						ck.Exec([]string{`PRAGMA wal_checkpoint(PASSIVE)`, `PRAGMA wal_checkpoint(TRUNCATE)`}[idx/16%2])
						return nil
					}); err != nil {
						t.Fatalf("round %d: %v", round, err)
					}
					n := 0
					if err := scanPages(tx, sh, func(idx int, blk []byte) error {
						if idx >= len(direct) || !bytes.Equal(direct[idx], blk) {
							t.Fatalf("round %d: block %d of %d differs (%d pages in the WAL)", round, idx, sh.numBlocks, len(inWAL))
						}
						if idx >= len(whole) || !bytes.Equal(whole[idx], blk) {
							t.Fatalf("round %d: readDBBlocks gave another block %d of %d (%d pages in the WAL)", round, idx, sh.numBlocks, len(inWAL))
						}
						n++
						return nil
					}); err != nil {
						t.Fatalf("round %d: %v", round, err)
					}
					if n != len(direct) || n != len(whole) {
						t.Fatalf("round %d: %d blocks from SQLite, %d from the file, %d from readDBBlocks", round, n, len(direct), len(whole))
					}
				}()
			}
			// Without these the comparison proved less than it says.
			if wal && (mixed == 0 || short == 0 || clean == 0 || copied == 0 || edge == 0) {
				t.Errorf("scans: %d with part of the database in the WAL, %d of a file shorter than the database, %d with an empty WAL, %d with pages of the WAL left to the file, %d of those with a page in the first frame not copied; want some of each", mixed, short, clean, copied, edge)
			}
			if !wal && clean == 0 {
				t.Error("no scan read the whole database from the file")
			}
		})
	}
}

// A WAL that cannot be read is not an empty one. Taken for empty, every page
// would come from the database file, without the commits that are still in
// the log.
func TestUnreadableWALIsNotEmpty(t *testing.T) {
	dir := t.TempDir() // opens, and every read of it fails
	if _, _, ok := walPages(dir, 4096); ok {
		t.Fatal("a WAL whose header cannot be read was taken for an empty one")
	}
	if _, _, ok := walPages(filepath.Join(dir, "none"), 4096); !ok {
		t.Fatal("a database with no WAL file was taken for one whose WAL cannot be read")
	}
}

// TestScanWriterProcess is not a test. Started by
// TestFileScanAgainstAnotherProcess with a database path in the
// environment, it is the other process: it writes, checkpoints and vacuums
// until its stdin is closed.
func TestScanWriterProcess(t *testing.T) {
	p := os.Getenv("BBD_TEST_SCAN_WRITER")
	if p == "" {
		t.Skip("only as the child of TestFileScanAgainstAnotherProcess")
	}
	db, err := openSQLite(p, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	stop := make(chan struct{})
	go func() { io.Copy(io.Discard, os.Stdin); close(stop) }()
	steps := []string{
		`UPDATE t SET body = randomblob(700) WHERE id = abs(random()) % 600 + 1`,
		`INSERT INTO t(body) VALUES (randomblob(3000))`,
		`UPDATE t SET body = randomblob(5000) WHERE id = abs(random()) % 600 + 1`,
		`PRAGMA wal_checkpoint(PASSIVE)`,
		`DELETE FROM t WHERE id = (SELECT max(id) FROM t WHERE id > 600)`,
		`PRAGMA incremental_vacuum(50)`, // the database shrinks, with no VACUUM
		`UPDATE t SET body = randomblob(700) WHERE id = abs(random()) % 600 + 1`,
		`PRAGMA wal_checkpoint(TRUNCATE)`,
	}
	for i := 0; ; i++ {
		select {
		case <-stop:
			return
		case <-time.After(200 * time.Microsecond):
		}
		q := steps[i%len(steps)]
		if i%500 == 499 {
			q = `VACUUM`
		}
		db.Exec(q) // busy is a normal answer while a scan holds its snapshot
	}
}

// The same comparison as TestFileScanMatchesPageScan, with the writer in
// another process. There the three connections are in one process, where
// SQLite keeps them apart itself; what scanFile rests on is what the locks
// between two processes let a checkpoint do under a snapshot, and on this
// process keeping its own locks while it reads the file by itself.
func TestFileScanAgainstAnotherProcess(t *testing.T) {
	p := filepath.Join(t.TempDir(), "x.db")
	w, err := openSQLite(p, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`PRAGMA page_size=1024`,
		`PRAGMA auto_vacuum=INCREMENTAL`,
		`PRAGMA journal_mode=WAL`,
		`CREATE TABLE t (id INTEGER PRIMARY KEY, body BLOB)`,
		`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 600) INSERT INTO t SELECT i, randomblob(700) FROM n`,
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	// No other connection of this process stays open on the database: the
	// scan's own descriptors would take its locks with them.
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}

	child := exec.Command(os.Args[0], "-test.run=^TestScanWriterProcess$")
	child.Env = append(os.Environ(), "BBD_TEST_SCAN_WRITER="+p)
	child.Stderr = os.Stderr
	stdin, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { stdin.Close(); child.Wait() }()

	var fromFile, fromSQLite int
	for round := range 60 {
		time.Sleep(3 * time.Millisecond) // the log restarts only while no scan holds it
		func() {
			var files held // closed after the connection, as in readDBBlocks
			defer files.close()
			db, err := openSQLite(p, true)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			done := walBackfilled(p, &files) // before the snapshot
			tx, err := db.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			sh, err := shapeOf(tx, 4096)
			if err != nil {
				t.Fatal(err)
			}
			inWAL, ok := walOnly(p, sh.pageSize, done)
			if !ok {
				return // the child is writing the log's header; readDBBlocks falls back here
			}
			f, err := files.open(p)
			if err != nil {
				t.Fatal(err)
			}
			fromSQLite += len(inWAL)
			fromFile += max(int(sh.pageCount)-len(inWAL), 0)
			var direct [][]byte
			if err := scanFile(tx, f, sh, inWAL, func(_ int, blk []byte) error {
				direct = append(direct, bytes.Clone(blk))
				if len(direct)%32 == 0 {
					time.Sleep(200 * time.Microsecond) // room for the child's checkpoints
				}
				return nil
			}); err != nil {
				t.Fatalf("round %d: %v", round, err)
			}
			if err := scanPages(tx, sh, func(idx int, blk []byte) error {
				if idx >= len(direct) || !bytes.Equal(direct[idx], blk) {
					t.Fatalf("round %d: block %d of %d differs (%d pages left to SQLite)", round, idx, sh.numBlocks, len(inWAL))
				}
				return nil
			}); err != nil {
				t.Fatalf("round %d: %v", round, err)
			}
		}()
	}
	if fromFile == 0 || fromSQLite == 0 {
		t.Errorf("%d pages came from the file and %d through SQLite; want some of each", fromFile, fromSQLite)
	}
}

// A checkpoint copies each page once, from its last frame in the log, and
// skips the page when that frame is past what it may copy, or when the page
// is past the end of the database as it is by then. nBackfill moves over
// the skipped frames all the same. Read while the snapshot is open, it can
// therefore cover a frame the snapshot needs and the file lacks; that is
// why readDBBlocks reads it before the snapshot begins.
//
// Each case runs twice. Once through readDBBlocks, with the other
// connection's work done once the snapshot is fixed, against an image taken
// just before. And once step by step inside one transaction, which also
// shows that the reading taken under the snapshot does go wrong, so that
// the test cannot pass on a case that never arose.
func TestFileScanWhenACheckpointSkipsAPage(t *testing.T) {
	// setup makes a database whose log has been copied in part: nBackfill
	// is above 0, the log has not restarted, and what prepare writes is in
	// frames that are not copied.
	setup := func(t *testing.T, prepare []string) (p string, exec func(string)) {
		p = filepath.Join(t.TempDir(), "x.db")
		open := func() *sql.DB {
			db, err := openSQLite(p, false)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { db.Close() })
			return db
		}
		w := open()
		exec = func(q string) {
			t.Helper()
			if _, err := w.Exec(q); err != nil {
				t.Fatal(q, err)
			}
		}
		for _, q := range []string{
			`PRAGMA page_size=1024`,
			`PRAGMA auto_vacuum=INCREMENTAL`,
			`PRAGMA journal_mode=WAL`,
			`PRAGMA wal_autocheckpoint=0`,
			`PRAGMA synchronous=OFF`,
			`CREATE TABLE t (id INTEGER PRIMARY KEY, body BLOB)`,
			// Large enough for the pages below to stay under the 1 in 16 of
			// the database past which readDBBlocks reads all through SQLite.
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 2000) INSERT INTO t SELECT i, randomblob(700) FROM n`,
			`CREATE TABLE big (id INTEGER PRIMARY KEY, body BLOB)`, // at the end of the file
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 40) INSERT INTO big SELECT i, randomblob(700) FROM n`,
			`PRAGMA wal_checkpoint(TRUNCATE)`,
			`UPDATE t SET body = randomblob(700) WHERE id = 1`,
		} {
			exec(q)
		}
		// A checkpoint copies what is in the log so far, under a reader
		// that keeps the log from restarting, and the frames the snapshot
		// will need from the log come after it.
		hold := open()
		htx, err := hold.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
		if err != nil {
			t.Fatal(err)
		}
		var n int
		if err := htx.QueryRow(`SELECT count(*) FROM t`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		exec(`PRAGMA wal_checkpoint(PASSIVE)`)
		for _, q := range prepare {
			exec(q)
		}
		htx.Rollback()
		hold.Close()
		return p, exec
	}
	// reader opens the scan's connection and reads nBackfill, in the order
	// of readDBBlocks; begin then takes the snapshot.
	type reader struct {
		files held
		db    *sql.DB
		done  backfill
		tx    *sql.Tx
		sh    dbShape
		f     *os.File
	}
	open := func(t *testing.T, p string) *reader {
		r := &reader{}
		t.Cleanup(r.files.close) // registered first, so it runs after the connection is closed
		var err error
		if r.db, err = openSQLite(p, true); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { r.db.Close() })
		r.done = walBackfilled(p, &r.files)
		return r
	}
	begin := func(t *testing.T, p string, r *reader) {
		var err error
		if r.tx, err = r.db.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { r.tx.Rollback() })
		if r.sh, err = shapeOf(r.tx, 4096); err != nil {
			t.Fatal(err)
		}
		if r.f, err = r.files.open(p); err != nil {
			t.Fatal(err)
		}
	}
	pages := func(t *testing.T, r *reader) (img [][]byte) {
		if err := scanPages(r.tx, r.sh, func(_ int, blk []byte) error {
			img = append(img, bytes.Clone(blk))
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		return img
	}
	wrong := func(t *testing.T, r *reader, want [][]byte, inWAL map[int64]uint32) (n int) {
		if err := scanFile(r.tx, r.f, r.sh, inWAL, func(idx int, blk []byte) error {
			if !bytes.Equal(want[idx], blk) {
				n++
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		return n
	}

	for _, c := range []struct {
		name           string
		prepare, under []string
	}{
		// The snapshot sees page Q in a frame not yet copied. A commit
		// writes Q again and a checkpoint follows: Q's last frame is past
		// the snapshot, so Q is skipped.
		{"the page has a later frame",
			[]string{`UPDATE t SET body = randomblob(700) WHERE id = 7`},
			[]string{`UPDATE t SET body = randomblob(700) WHERE id = 7`, `PRAGMA wal_checkpoint(PASSIVE)`}},
		// The snapshot sees the pages of big in frames not yet copied. The
		// table goes, the database shrinks, and a checkpoint follows: those
		// pages are past the new end, so they are skipped.
		{"the page is past the new end",
			[]string{`UPDATE big SET body = randomblob(700)`},
			[]string{`DROP TABLE big`, `PRAGMA incremental_vacuum`, `PRAGMA wal_checkpoint(PASSIVE)`}},
	} {
		t.Run(c.name, func(t *testing.T) {
			p, exec := setup(t, c.prepare)
			before := open(t, p)
			begin(t, p, before)
			want := pages(t, before) // nothing is written until readDBBlocks has its snapshot
			before.tx.Rollback()
			before.db.Close()
			before.files.close()

			underSnapshot = func() {
				for _, q := range c.under {
					exec(q)
				}
			}
			defer func() { underSnapshot = nil }()
			differ, n := 0, 0
			if _, _, _, err := readDBBlocks(p, 4096, func(idx int, blk []byte) error {
				if idx >= len(want) || !bytes.Equal(want[idx], blk) {
					differ++
				}
				n++
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if differ != 0 || n != len(want) {
				t.Fatalf("readDBBlocks gave %d blocks, %d of them not as its snapshot has them (of %d)", n, differ, len(want))
			}
		})

		t.Run(c.name+", step by step", func(t *testing.T) {
			p, exec := setup(t, c.prepare)
			r := open(t, p)
			begin(t, p, r)
			if r.done.frames == 0 {
				t.Fatal("nothing had been copied before the snapshot; the reading is not put to use")
			}
			// The log as it is before and after the other connection's work.
			early, okEarly := walOnly(p, r.sh.pageSize, r.done)
			allEarly, _, _ := walPages(p+"-wal", r.sh.pageSize)
			for _, q := range c.under {
				exec(q)
			}
			after, okAfter := walOnly(p, r.sh.pageSize, r.done)
			allAfter, _, _ := walPages(p+"-wal", r.sh.pageSize)
			if !okEarly || !okAfter {
				t.Fatal("WAL not readable")
			}
			if len(after) == len(allAfter) {
				t.Fatal("no page of the log was left to the file; the reading is not put to use")
			}
			if int64(len(after)) > r.sh.pageCount/16 {
				t.Fatalf("%d of %d pages are left to SQLite: readDBBlocks would not scan the file for this", len(after), r.sh.pageCount)
			}
			late := walBackfilled(p, &r.files) // what a reading under the snapshot says
			if late.frames <= r.done.frames {
				t.Fatalf("the checkpoint under the snapshot did not move nBackfill (%d, then %d)", r.done.frames, late.frames)
			}
			want := pages(t, r)
			if n := wrong(t, r, want, early); n != 0 {
				t.Errorf("%d blocks differ from the snapshot, with the log read before the other connection's work", n)
			}
			if n := wrong(t, r, want, after); n != 0 {
				t.Errorf("%d blocks differ from the snapshot, with the log read after the other connection's work", n)
			}
			// With the late reading, one of the two readings of the log
			// leaves to the file a page the file does not have.
			drop := func(all map[int64]uint32) map[int64]uint32 {
				out := map[int64]uint32{}
				for pgno, frame := range all {
					if frame > late.frames {
						out[pgno] = frame
					}
				}
				return out
			}
			if wrong(t, r, want, drop(allEarly))+wrong(t, r, want, drop(allAfter)) == 0 {
				t.Error("a reading of nBackfill under the snapshot gave the right image too: the case did not arise")
			}
		})
	}

	// nBackfill counts frames of one log. Everything is copied, the reading
	// is taken, and the next commit starts the log again from frame 1:
	// that frame is below the reading and not in the file. The salts tell
	// the two logs apart.
	t.Run("the log restarted after the reading", func(t *testing.T) {
		p, exec := setup(t, nil)
		exec(`PRAGMA wal_checkpoint(PASSIVE)`)
		r := open(t, p)
		if r.done.frames == 0 {
			t.Fatal("nothing had been copied; the reading is not put to use")
		}
		exec(`UPDATE t SET body = randomblob(700) WHERE id = 9`)
		begin(t, p, r)
		all, salts, ok := walPages(p+"-wal", r.sh.pageSize)
		if !ok || salts == r.done.salts || len(all) == 0 {
			t.Fatalf("the log did not restart with a frame in it (%d pages, readable %v)", len(all), ok)
		}
		inWAL, _ := walOnly(p, r.sh.pageSize, r.done)
		if n := wrong(t, r, pages(t, r), inWAL); n != 0 || len(inWAL) != len(all) {
			t.Fatalf("%d blocks differ from the snapshot; %d of the new log's %d pages were left to SQLite", n, len(inWAL), len(all))
		}
	})
}
