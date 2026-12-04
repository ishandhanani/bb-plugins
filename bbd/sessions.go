package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// openSQLite opens with the pure-Go modernc driver so the binary stays static
// with CGO_ENABLED=0. busy_timeout matters: bb and Devin keep writing while
// we read.
func openSQLite(path string, readOnly bool) (*sql.DB, error) {
	dsn := "file:" + path + "?_pragma=busy_timeout(10000)"
	if readOnly {
		dsn += "&mode=ro"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	if readOnly {
		// A read-only open of a WAL database fails when no -shm exists
		// (nobody has it open). Opening read-write then is harmless: we
		// only read, and SQLite tidies the sidecars on close.
		if _, err := db.Exec("SELECT count(*) FROM sqlite_master"); err != nil {
			db.Close()
			return openSQLite(path, false)
		}
	}
	// One connection keeps a transaction and its reads on the same
	// snapshot, and keeps memory down.
	db.SetMaxOpenConns(1)
	return db, nil
}

// refScan remembers which provider sessions each bb thread has used. A full
// scan of events reads all of bb.db (seconds on a 1.5 GB db), so after the
// first one we only read events past the highest rowid seen, and redo the
// full scan hourly in case bb's VACUUM renumbered rowids or pruned events.
type refScan struct {
	lastRowid int64
	fullAt    time.Time
	byThread  map[string]map[string]bool
}

// referencedSessions returns provider -> provider session ids for every bb
// thread that still exists. Agent session files are only worth syncing when
// a bb thread points at them; everything else in ~/.claude is noise.
func (r *refScan) referencedSessions(bbDB string) (map[string][]string, error) {
	db, err := openSQLite(bbDB, true)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	var maxRowid int64
	if err := db.QueryRow(`SELECT ifnull(max(rowid),0) FROM events`).Scan(&maxRowid); err != nil {
		return nil, err
	}
	if r.byThread == nil || maxRowid < r.lastRowid || time.Since(r.fullAt) > time.Hour {
		r.byThread, r.lastRowid, r.fullAt = map[string]map[string]bool{}, 0, time.Now()
	}
	rows, err := db.Query(`SELECT rowid, thread_id, provider_thread_id FROM events
		WHERE rowid > ? AND provider_thread_id IS NOT NULL`, r.lastRowid)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var rowid int64
		var th, id string
		if err := rows.Scan(&rowid, &th, &id); err != nil {
			rows.Close()
			return nil, err
		}
		if r.byThread[th] == nil {
			r.byThread[th] = map[string]bool{}
		}
		r.byThread[th][id] = true
		r.lastRowid = max(r.lastRowid, rowid)
	}
	rows.Close()
	r.lastRowid = max(r.lastRowid, maxRowid)

	// Threads are few; read them fresh so deletions apply at once.
	rows, err = db.Query(`SELECT id, provider_id FROM threads WHERE deleted_at IS NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]string{}
	for rows.Next() {
		var th, p string
		if err := rows.Scan(&th, &p); err != nil {
			return nil, err
		}
		for id := range r.byThread[th] {
			// Ids become path parts; refuse anything that could escape.
			if id == "" || strings.ContainsAny(id, "/\\") || strings.HasPrefix(id, ".") {
				continue
			}
			out[p] = append(out[p], id)
		}
	}
	for p := range out {
		sort.Strings(out[p])
		out[p] = slices.Compact(out[p])
	}
	return out, rows.Err()
}

// markAppendable upgrades regular .jsonl session logs to kindAppend so only
// newly appended trailing bytes are uploaded per tick.
func markAppendable(items []item) []item {
	for i := range items {
		if items[i].kind == kindPlain && strings.HasSuffix(items[i].rel, ".jsonl") {
			items[i].kind = kindAppend
		}
	}
	return items
}

// sessionItems turns referenced ids into sync items. It also returns the ids
// it could not find on this box, so their copies in the bucket are kept: a
// missing file here is not a reason to delete the other box's copy.
func (s *Syncer) sessionItems() (items []item, missing []string, err error) {
	refs, err := s.refs.referencedSessions(filepath.Join(s.home, ".bb", "bb.db"))
	if err != nil {
		return nil, nil, fmt.Errorf("read bb.db threads: %w", err)
	}
	found := map[string]bool{}

	// claude-code: ~/.claude/projects/<project>/<id>.jsonl and <id>/...
	if ids := refs["claude-code"]; len(ids) > 0 {
		want := set(ids)
		root := filepath.Join(s.home, ".claude", "projects")
		projects, _ := os.ReadDir(root)
		for _, p := range projects {
			if !p.IsDir() {
				continue
			}
			ents, _ := os.ReadDir(filepath.Join(root, p.Name()))
			for _, e := range ents {
				id := strings.TrimSuffix(e.Name(), ".jsonl")
				if !want[id] {
					continue
				}
				if e.IsDir() != (id == e.Name()) {
					continue // <id>.jsonl must be a file, <id> a dir
				}
				found[id] = true
				items = append(items, markAppendable(s.walkPlain(filepath.Join(root, p.Name(), e.Name())))...)
			}
		}
	}

	// codex: ~/.codex/{sessions,archived_sessions}/**/rollout-*-<id>.jsonl
	if ids := refs["codex"]; len(ids) > 0 {
		want := set(ids)
		for _, sub := range []string{"sessions", "archived_sessions"} {
			root := filepath.Join(s.home, ".codex", sub)
			_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return nil
				}
				n := d.Name()
				if !strings.HasPrefix(n, "rollout-") || !strings.HasSuffix(n, ".jsonl") {
					return nil
				}
				base := strings.TrimSuffix(n, ".jsonl")
				for _, id := range ids {
					if want[id] && strings.HasSuffix(base, "-"+id) {
						found[id] = true
						items = append(items, markAppendable(s.walkPlain(p))...)
					}
				}
				return nil
			})
		}
	}

	// acp-devin: rows in Devin's sessions.db, incremental delta segments per session.
	if ids := refs["acp-devin"]; len(ids) > 0 {
		dv, derr := s.devinItems(ids, found)
		if derr != nil {
			s.log.Warn("devin sessions skipped", "err", derr)
			s.failed = append(s.failed, "devin sessions: "+derr.Error())
		}
		items = append(items, dv...)
	}

	for _, ids := range refs {
		for _, id := range ids {
			if !found[id] {
				missing = append(missing, id)
			}
		}
	}
	return items, missing, nil
}

func set(xs []string) map[string]bool {
	m := make(map[string]bool, len(xs))
	for _, x := range xs {
		m[x] = true
	}
	return m
}

// --- Devin ---------------------------------------------------------------
//
// Devin keeps every session in one SQLite file, so whole-file sync would
// clobber the other box's own sessions. We move rows instead as a chain of
// JSON-lines segments: an initial "full" snapshot followed by small "delta"
// segments containing only new append-only rows (rowid > watermark) plus the
// tiny mutable tables (sessions, tool_call_state, subagent_heads).
//
// The FTS index (message_search, fts5 with contentless_delete=1) is fed
// by AFTER INSERT/DELETE/UPDATE triggers on message_nodes keyed by
// row_id. Applying incremental deltas inserts only new message_nodes, so FTS
// only indexes the new messages instead of wiping and rebuilding the whole
// session on every take.

func (s *Syncer) devinDB() string {
	return filepath.Join(s.home, ".local", "share", "devin", "cli", "sessions.db")
}

type tableWM struct {
	MaxRowid int64 `json:"max_rowid"`
	Count    int64 `json:"count"`
}

type devinTable struct {
	name    string
	key     string   // "id" for sessions, else "session_id"
	cols    []string // columns we copy (rowid aliases left out)
	rowidPK bool
}

func devinTables(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}) ([]devinTable, error) {
	rows, err := q.QueryContext(ctx, `SELECT name FROM sqlite_master WHERE type='table'
		AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name`)
	if err != nil {
		return nil, err
	}
	var names []string
	for rows.Next() {
		var n string
		rows.Scan(&n)
		names = append(names, n)
	}
	rows.Close()
	var out []devinTable
	for _, n := range names {
		r, err := q.QueryContext(ctx, `SELECT name, type, pk FROM pragma_table_info(?)`, n)
		if err != nil {
			return nil, err
		}
		t := devinTable{name: n}
		var pks []string
		var pkType string
		var all []string
		for r.Next() {
			var c, typ string
			var pk int
			r.Scan(&c, &typ, &pk)
			all = append(all, c)
			if pk > 0 {
				pks, pkType = append(pks, c), typ
			}
		}
		r.Close()
		// A lone INTEGER PRIMARY KEY is the rowid: let the target assign it.
		alias := ""
		if len(pks) == 1 && strings.EqualFold(pkType, "INTEGER") {
			alias = pks[0]
		}
		for _, c := range all {
			if c == "session_id" && t.key == "" {
				t.key = "session_id"
			}
			if c != alias {
				t.cols = append(t.cols, c)
			}
		}
		if n == "sessions" {
			t.key = "id"
		}
		if t.key == "" {
			continue
		}
		t.rowidPK = alias != ""
		out = append(out, t)
	}
	// sessions first so foreign keys line up on insert.
	sort.SliceStable(out, func(i, j int) bool { return out[i].name == "sessions" && out[j].name != "sessions" })
	return out, nil
}

func qcols(cols []string) string {
	q := make([]string, len(cols))
	for i, c := range cols {
		q[i] = `"` + strings.ReplaceAll(c, `"`, `""`) + `"`
	}
	return strings.Join(q, ",")
}

func qident(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }

// devinItems returns one item per referenced session present locally. Its
// fingerprint is a cheap SQL probe so an unchanged session is not exported.
func (s *Syncer) devinItems(ids []string, found map[string]bool) ([]item, error) {
	path := s.devinDB()
	if _, err := os.Stat(path); err != nil {
		return nil, nil
	}
	db, err := openSQLite(path, true)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	ctx := context.Background()
	tabs, err := devinTables(ctx, db)
	if err != nil {
		return nil, err
	}
	var items []item
	for _, id := range ids {
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM sessions WHERE id = ?`, id).Scan(&n); err != nil || n == 0 {
			continue
		}
		// Row counts and the highest rowid per table, plus the whole
		// sessions row (Devin bumps last_activity_at as it works). Reading
		// every row's length instead costs seconds on a 700 MB db.
		h := sha256.New()
		for _, t := range tabs {
			parts := []string{"count(*)", "ifnull(max(rowid),0)"}
			if t.name == "sessions" {
				for _, c := range t.cols {
					parts = append(parts, "ifnull(quote("+qident(c)+"),'')")
				}
			}
			var probe string
			q := `SELECT ` + strings.Join(parts, "||','||") + ` FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ?`
			if err := db.QueryRow(q, id).Scan(&probe); err != nil {
				return items, fmt.Errorf("probe %s: %w", t.name, err)
			}
			fmt.Fprintf(h, "%s=%s;", t.name, probe)
		}
		found[id] = true
		items = append(items, item{rel: "@devin/" + id + ".jsonl", kind: kindDevin, abs: id, fp: hex.EncodeToString(h.Sum(nil))[:32]})
	}
	return items, nil
}

type devinLine struct {
	Op    string         `json:"op,omitempty"` // "full" or "delta" on header line
	Table string         `json:"t,omitempty"`
	Row   map[string]any `json:"r,omitempty"`
}

func (s *Syncer) exportDevin(id string, w io.Writer) error {
	_, _, err := s.exportDevinDelta(id, nil, w)
	return err
}

// exportDevinDelta writes either a "delta" segment (if prevWM is valid and no
// append-only rows were deleted) or a "full" snapshot segment. Runs in one
// read transaction for snapshot consistency even while Devin is writing.
func (s *Syncer) exportDevinDelta(id string, prevWM map[string]tableWM, w io.Writer) (newWM map[string]tableWM, mode string, err error) {
	db, err := openSQLite(s.devinDB(), true)
	if err != nil {
		return nil, "", err
	}
	defer db.Close()
	ctx := context.Background()
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, "", err
	}
	defer tx.Rollback()
	tabs, err := devinTables(ctx, tx)
	if err != nil {
		return nil, "", err
	}

	mode = "full"
	if len(prevWM) > 0 {
		ok := true
		for _, t := range tabs {
			if !t.rowidPK {
				continue
			}
			pw, has := prevWM[t.name]
			if !has {
				ok = false
				break
			}
			var cnt int64
			q := `SELECT count(*) FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ? AND rowid <= ?`
			if err := tx.QueryRowContext(ctx, q, id, pw.MaxRowid).Scan(&cnt); err != nil {
				return nil, "", err
			}
			if cnt != pw.Count {
				ok = false
				break
			}
		}
		if ok {
			mode = "delta"
		}
	}

	bw := bufio.NewWriter(w)
	enc := json.NewEncoder(bw)
	if err := enc.Encode(devinLine{Op: mode}); err != nil {
		return nil, "", err
	}

	newWM = map[string]tableWM{}
	for _, t := range tabs {
		var (
			rows *sql.Rows
			qerr error
		)
		if mode == "delta" && t.rowidPK {
			pw := prevWM[t.name]
			q := `SELECT rowid, ` + qcols(t.cols) + ` FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ? AND rowid > ? ORDER BY rowid`
			rows, qerr = tx.QueryContext(ctx, q, id, pw.MaxRowid)
			newWM[t.name] = pw
		} else {
			q := `SELECT rowid, ` + qcols(t.cols) + ` FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ? ORDER BY rowid`
			rows, qerr = tx.QueryContext(ctx, q, id)
		}
		if qerr != nil {
			return nil, "", qerr
		}
		vals := make([]any, len(t.cols)+1)
		ptrs := make([]any, len(t.cols)+1)
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		wm := newWM[t.name]
		for rows.Next() {
			if err := rows.Scan(ptrs...); err != nil {
				rows.Close()
				return nil, "", err
			}
			if rid, ok := vals[0].(int64); ok && rid > wm.MaxRowid {
				wm.MaxRowid = rid
			}
			wm.Count++
			row := make(map[string]any, len(t.cols))
			for i, c := range t.cols {
				switch v := vals[i+1].(type) {
				case []byte:
					// Keep blobs distinct from text so they round-trip.
					row[c] = map[string]string{"$b64": base64.StdEncoding.EncodeToString(v)}
				default:
					row[c] = v
				}
			}
			if err := enc.Encode(devinLine{Table: t.name, Row: row}); err != nil {
				rows.Close()
				return nil, "", err
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, "", err
		}
		if t.rowidPK {
			newWM[t.name] = wm
		}
	}
	if err := bw.Flush(); err != nil {
		return nil, "", err
	}
	return newWM, mode, nil
}

func (s *Syncer) importDevin(id string, r io.Reader) error {
	raw, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	_, err = s.importDevinSegments(id, [][]byte{raw})
	return err
}

// importDevinSegments applies one or more ordered Devin segments in a single
// transaction and returns the post-import rowid watermarks so this box can
// immediately emit incremental deltas on its next upload pass.
func (s *Syncer) importDevinSegments(id string, segs [][]byte) (map[string]tableWM, error) {
	path := s.devinDB()
	if _, err := os.Stat(path); err != nil {
		return nil, fmt.Errorf("no Devin sessions.db on this box (%s); start Devin once, then take again", path)
	}
	db, err := openSQLite(path, false)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	// IMMEDIATE takes the write lock up front instead of failing halfway.
	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return nil, err
	}
	done := false
	defer func() {
		if !done {
			conn.ExecContext(ctx, "ROLLBACK")
		}
	}()
	tabs, err := devinTables(ctx, conn)
	if err != nil {
		return nil, err
	}
	byName := map[string]devinTable{}
	for _, t := range tabs {
		byName[t.name] = t
	}
	stmts := map[string]*sql.Stmt{}
	defer func() {
		for _, st := range stmts {
			st.Close()
		}
	}()

	for _, raw := range segs {
		dec := json.NewDecoder(bufio.NewReader(bytes.NewReader(raw)))
		dec.UseNumber()
		mode := ""
		prepared := false
		prep := func(m string) error {
			if prepared {
				return nil
			}
			prepared = true
			mode = m
			if mode == "delta" {
				// Refresh non-rowidPK child tables (small, no FTS triggers) so
				// updates and deletions to tool_call_state / subagent_heads apply
				// cleanly while leaving sessions + append-only tables untouched.
				for i := len(tabs) - 1; i >= 0; i-- {
					t := tabs[i]
					if t.name == "sessions" || t.rowidPK {
						continue
					}
					if _, err := conn.ExecContext(ctx, `DELETE FROM `+qident(t.name)+` WHERE `+qident(t.key)+` = ?`, id); err != nil {
						return fmt.Errorf("clear %s: %w", t.name, err)
					}
				}
				return nil
			}
			for i := len(tabs) - 1; i >= 0; i-- { // children before sessions
				t := tabs[i]
				if _, err := conn.ExecContext(ctx, `DELETE FROM `+qident(t.name)+` WHERE `+qident(t.key)+` = ?`, id); err != nil {
					return fmt.Errorf("delete %s: %w", t.name, err)
				}
			}
			return nil
		}

		for {
			var ln devinLine
			if err := dec.Decode(&ln); err == io.EOF {
				break
			} else if err != nil {
				return nil, err
			}
			if ln.Op != "" {
				if err := prep(ln.Op); err != nil {
					return nil, err
				}
				continue
			}
			if !prepared {
				if err := prep("full"); err != nil {
					return nil, err
				}
			}
			t, ok := byName[ln.Table]
			if !ok {
				return nil, fmt.Errorf("bundle has table %q that this Devin does not; versions differ", ln.Table)
			}
			if fmt.Sprint(ln.Row[t.key]) != id {
				return nil, fmt.Errorf("bundle row in %s belongs to %v, not %s", ln.Table, ln.Row[t.key], id)
			}
			cols := make([]string, 0, len(ln.Row))
			for c := range ln.Row {
				cols = append(cols, c)
			}
			sort.Strings(cols)
			known := set(t.cols)
			args := make([]any, len(cols))
			for i, c := range cols {
				if !known[c] {
					return nil, fmt.Errorf("bundle column %s.%s missing here; Devin versions differ", ln.Table, c)
				}
				args[i] = fromJSON(ln.Row[c])
			}
			q := buildDevinInsert(t, cols, mode)
			st := stmts[q]
			if st == nil {
				if st, err = conn.PrepareContext(ctx, q); err != nil {
					return nil, err
				}
				stmts[q] = st
			}
			if _, err := st.ExecContext(ctx, args...); err != nil {
				return nil, fmt.Errorf("insert %s: %w", t.name, err)
			}
		}
	}

	wm := map[string]tableWM{}
	for _, t := range tabs {
		if !t.rowidPK {
			continue
		}
		var cnt, maxR int64
		q := `SELECT count(*), ifnull(max(rowid),0) FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ?`
		if err := conn.QueryRowContext(ctx, q, id).Scan(&cnt, &maxR); err != nil {
			return nil, err
		}
		wm[t.name] = tableWM{MaxRowid: maxR, Count: cnt}
	}
	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return nil, err
	}
	done = true
	return wm, nil
}

func buildDevinInsert(t devinTable, cols []string, mode string) string {
	phs := strings.TrimSuffix(strings.Repeat("?,", len(cols)), ",")
	if mode == "delta" {
		if t.name == "sessions" {
			// Upsert in place so foreign keys referencing sessions(id) are
			// never disrupted by DELETE+INSERT.
			var sets []string
			for _, c := range cols {
				if c == t.key {
					continue
				}
				qc := qident(c)
				sets = append(sets, qc+`=excluded.`+qc)
			}
			if len(sets) == 0 {
				return `INSERT OR IGNORE INTO ` + qident(t.name) + ` (` + qcols(cols) + `) VALUES (` + phs + `)`
			}
			return `INSERT INTO ` + qident(t.name) + ` (` + qcols(cols) + `) VALUES (` + phs + `) ON CONFLICT(` + qident(t.key) + `) DO UPDATE SET ` + strings.Join(sets, ",")
		}
		if t.rowidPK {
			return `INSERT OR IGNORE INTO ` + qident(t.name) + ` (` + qcols(cols) + `) VALUES (` + phs + `)`
		}
	}
	return `INSERT INTO ` + qident(t.name) + ` (` + qcols(cols) + `) VALUES (` + phs + `)`
}

func fromJSON(v any) any {
	switch x := v.(type) {
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i
		}
		f, _ := x.Float64()
		return f
	case map[string]any:
		if b, ok := x["$b64"].(string); ok {
			d, _ := base64.StdEncoding.DecodeString(b)
			return d
		}
	}
	return v
}
