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
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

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

// referencedSessions returns provider -> provider session ids for every bb
// thread that still exists. Agent session files are only worth syncing when
// a bb thread points at them; everything else in ~/.claude is noise.
//
// A thread gets a provider session through a thread/identity event, and bb
// keeps a partial index on those (events_provider_identity_idx), so this
// reads a few thousand index entries where a scan of every event with a
// provider_thread_id reads most of bb.db: 5 ms against 630 ms on a 1.5 GB
// bb.db with 2.1 M events, for the same 703 pairs. That is cheap enough to
// run in full on every pass, so there is no rowid watermark to keep (SQLite
// is free to renumber the rowids of events in a VACUUM).
func referencedSessions(bbDB string) (map[string][]string, error) {
	db, err := openSQLite(bbDB, true)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	rows, err := db.Query(`SELECT DISTINCT t.provider_id, e.provider_thread_id
		FROM events e JOIN threads t ON t.id = e.thread_id
		WHERE e.type = 'thread/identity' AND e.provider_thread_id IS NOT NULL
		AND t.deleted_at IS NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]string{}
	for rows.Next() {
		var p, id string
		if err := rows.Scan(&p, &id); err != nil {
			return nil, err
		}
		// Ids become path parts; refuse anything that could escape.
		if id == "" || strings.ContainsAny(id, "/\\") || strings.HasPrefix(id, ".") {
			continue
		}
		out[p] = append(out[p], id)
	}
	for p := range out {
		sort.Strings(out[p])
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
	refs, err := referencedSessions(filepath.Join(s.home, ".bb", "bb.db"))
	if err != nil {
		return nil, nil, fmt.Errorf("read bb.db threads: %w", err)
	}
	found := map[string]bool{}

	// claude-code: ~/.claude/projects/<project>/<id>.jsonl and <id>/...
	if ids := refs["claude-code"]; len(ids) > 0 {
		want := set(ids)
		root := filepath.Join(s.home, ".claude", "projects")
		projects, err := os.ReadDir(root)
		s.unread(".claude/projects", err)
		for _, p := range projects {
			if !p.IsDir() {
				continue
			}
			ents, err := os.ReadDir(filepath.Join(root, p.Name()))
			s.unread(".claude/projects/"+p.Name(), err)
			for _, e := range ents {
				id := strings.TrimSuffix(e.Name(), ".jsonl")
				if !want[id] {
					continue
				}
				if e.IsDir() != (id == e.Name()) {
					continue // <id>.jsonl must be a file, <id> a dir
				}
				found[id] = true
				items = append(items, markAppendable(s.walkPlain(filepath.Join(root, p.Name(), e.Name()), 0, s.unread))...)
			}
		}
	}

	// codex: ~/.codex/{sessions,archived_sessions}/**/rollout-*-<id>.jsonl
	if ids := refs["codex"]; len(ids) > 0 {
		for _, sub := range []string{"sessions", "archived_sessions"} {
			root := filepath.Join(s.home, ".codex", sub)
			_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
				if err != nil {
					rel, _ := filepath.Rel(s.home, p)
					s.unread(filepath.ToSlash(rel), err)
					return nil
				}
				if d.IsDir() {
					return nil
				}
				n := d.Name()
				if !strings.HasPrefix(n, "rollout-") || !strings.HasSuffix(n, ".jsonl") {
					return nil
				}
				base := strings.TrimSuffix(n, ".jsonl")
				for _, id := range ids {
					if strings.HasSuffix(base, "-"+id) {
						found[id] = true
						items = append(items, markAppendable(s.walkPlain(p, 0, s.unread))...)
						break // one item per file, whatever else its name ends in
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

// Devin keeps every session in one SQLite file, so whole-file sync would
// clobber the other box's own sessions. We move rows instead as a chain of
// JSON-lines segments: an initial "full" snapshot followed by small "delta"
// segments. A delta holds the new rows of the append-only tables (rowid >
// watermark), the session row, and, for the tables Devin rewrites in place
// (tool_call_state, subagent_heads, live_row_times, ...), only the rows
// whose content changed since the last segment and the keys of rows that
// are gone. Those tables hold every tool call and its result; sending them
// whole made each delta as large as the session's tool-call history.
//
// The FTS index (message_search, fts5 with contentless_delete=1) is fed
// by AFTER INSERT/DELETE/UPDATE triggers on message_nodes keyed by
// row_id. Applying incremental deltas inserts only new message_nodes, so FTS
// only indexes the new messages instead of wiping and rebuilding the whole
// session on every take.

func (s *Syncer) devinDB() string {
	return filepath.Join(s.home, ".local", "share", "devin", "cli", "sessions.db")
}

// tableWM is what one segment leaves behind about a table, so that the next
// one can be a delta. For an append-only table (rowid primary key) it is the
// highest rowid sent and how many rows lie at or below it. For a table whose
// rows are rewritten in place it is a hash of every row, by primary key: the
// next delta carries the rows whose hash changed and the keys that are gone.
type tableWM struct {
	MaxRowid int64 `json:"max_rowid"`
	Count    int64 `json:"count"`
	// Bytes is lenExpr summed over the rows at or below MaxRowid. Rows of
	// an append-only table are not sent twice, so one that Devin rewrites
	// in place would never reach the other box. A rewrite that changes a
	// value's length changes this sum, and the next segment is then a full
	// one. A rewrite that keeps the row's length is not seen.
	Bytes int64             `json:"bytes"`
	Rows  map[string]string `json:"rows"`
}

// lenExpr is SQL for the byte length of the columns of t that are copied.
// SQLite takes it from the row's header and does not read the values.
func lenExpr(t devinTable) string {
	parts := make([]string, len(t.cols))
	for i, c := range t.cols {
		parts[i] = `ifnull(octet_length(` + qident(c) + `),0)`
	}
	// Weighted by the row, so that two rows which trade a byte (one grows
	// by what the other shrinks) do not leave the sum where it was. The
	// weight is small enough for the sum of a table of any real size to
	// stay inside an integer.
	return `((` + strings.Join(parts, `+`) + `)*(rowid%8191+1))`
}

type devinTable struct {
	name    string
	key     string   // "id" for sessions, else "session_id"
	cols    []string // columns we copy (rowid aliases left out)
	pk      []string // primary key columns
	rowidPK bool
}

// tracked says t's rows are compared by content from one segment to the
// next: tool-call state and the other small tables Devin rewrites in place.
// The primary key has to say which session a row is of: a delta names a row
// that is gone by that key alone, and the box that imports it deletes only
// rows of the session the segment is for. A table keyed by something else
// is not tracked. It has no watermark either, and a segment can be a delta
// only when every table has one: while the database has such a table, every
// session is sent in full each time, with or without rows in that table.
func (t devinTable) tracked() bool {
	return !t.rowidPK && t.name != "sessions" && slices.Contains(t.pk, t.key)
}

// devinRowKey names a row of a tracked table by its primary key values, and
// devinRowSum is a hash of its contents. Both sides compute them from the
// same JSON form, so a row that was exported and imported hashes the same.
func devinRowKey(t devinTable, row map[string]any) string {
	vals := make([]any, len(t.pk))
	for i, c := range t.pk {
		vals[i] = row[c]
	}
	b, _ := json.Marshal(vals)
	return string(b)
}

func devinRowSum(row map[string]any) string {
	b, _ := json.Marshal(row)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

type querier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// devinRows calls fn for each row of session id in t, in rowid order; with
// after set, only for rows above that rowid.
func devinRows(ctx context.Context, q querier, t devinTable, id string, after *int64, fn func(rowid int64, row map[string]any) error) error {
	query := `SELECT rowid, ` + qcols(t.cols) + ` FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ?`
	args := []any{id}
	if after != nil {
		query += ` AND rowid > ?`
		args = append(args, *after)
	}
	rows, err := q.QueryContext(ctx, query+` ORDER BY rowid`, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	vals := make([]any, len(t.cols)+1)
	ptrs := make([]any, len(vals))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return err
		}
		rowid, _ := vals[0].(int64)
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
		if err := fn(rowid, row); err != nil {
			return err
		}
	}
	return rows.Err()
}

func devinTables(ctx context.Context, q querier) ([]devinTable, error) {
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
		if !t.rowidPK {
			t.pk = pks
		}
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
	if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
		return nil, nil // Devin was never run on this box
	} else if err != nil {
		return nil, err
	}
	// The probes below read every referenced session, about 30 ms for a
	// dozen real ones, and Devin is idle on most passes: when neither the
	// database nor its WAL has been written since the last pass, the last
	// answer stands.
	// The ids are quoted: joined bare, "a,b" and the pair "a", "b" would
	// be one key.
	key := statFP(path) + "|" + statFP(path+"-wal") + "|" + fmt.Sprintf("%q", ids)
	if key == s.devinKey {
		for _, it := range s.devinSeen {
			found[it.abs] = true
		}
		return s.devinSeen, nil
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
	for _, t := range tabs {
		// Said once for a table: it costs a full segment of every session
		// each time one changes, and nothing else in the log says why the
		// uploads grew.
		if t.rowidPK || t.name == "sessions" || t.tracked() || s.devinFull[t.name] {
			continue
		}
		if s.devinFull == nil {
			s.devinFull = map[string]bool{}
		}
		s.devinFull[t.name] = true
		s.log.Warn("a devin table has no primary key that names its session: every devin session is sent in full while the database has it", "table", t.name)
	}
	var items []item
	for _, id := range ids {
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM sessions WHERE id = ?`, id).Scan(&n); err != nil {
			return items, fmt.Errorf("look up session %s: %w", id, err)
		} else if n == 0 {
			continue
		}
		// Per table: the row count, the highest rowid, and the byte
		// length of the rows (lenExpr), which moves when Devin rewrites a
		// row in place to another length, a tool call going from running
		// to done for one. For sessions, the whole row: Devin bumps
		// last_activity_at as it works. A rewrite that keeps every length
		// and leaves the session row alone is not seen here.
		h := sha256.New()
		for _, t := range tabs {
			parts := []string{"count(*)", "ifnull(max(rowid),0)"}
			if t.name == "sessions" {
				for _, c := range t.cols {
					parts = append(parts, "ifnull(quote("+qident(c)+"),'')")
				}
			} else {
				parts = append(parts, "ifnull(sum("+lenExpr(t)+"),0)")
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
	s.devinKey, s.devinSeen = key, items
	return items, nil
}

type devinLine struct {
	Op    string         `json:"op,omitempty"` // "full" or "delta" on header line
	Table string         `json:"t,omitempty"`
	Row   map[string]any `json:"r,omitempty"`
	// Del, in a delta, is the primary key of a tracked table's row that no
	// longer exists.
	Del map[string]any `json:"d,omitempty"`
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
			if t.name == "sessions" {
				continue
			}
			pw, has := prevWM[t.name]
			if !has {
				ok = false
				break
			}
			if !t.rowidPK {
				// Rows are compared by hash; without a primary key or the
				// last segment's hashes there is nothing to compare.
				if !t.tracked() || pw.Rows == nil {
					ok = false
					break
				}
				continue
			}
			// The rows already sent must all still be there, and none of
			// them rewritten to another length.
			var cnt, size int64
			q := `SELECT count(*), ifnull(sum(` + lenExpr(t) + `),0) FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ? AND rowid <= ?`
			if err := tx.QueryRowContext(ctx, q, id, pw.MaxRowid).Scan(&cnt, &size); err != nil {
				return nil, "", err
			}
			if cnt != pw.Count || size != pw.Bytes {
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
		var wm tableWM
		var after *int64
		var before map[string]string
		switch {
		case mode == "delta" && t.rowidPK:
			// Append-only: only what lies above the last segment.
			wm = prevWM[t.name]
			after = &wm.MaxRowid
		case t.tracked():
			wm.Rows = map[string]string{}
			if mode == "delta" {
				before = prevWM[t.name].Rows
			}
		}
		err := devinRows(ctx, tx, t, id, after, func(rowid int64, row map[string]any) error {
			wm.MaxRowid = max(wm.MaxRowid, rowid)
			wm.Count++
			if wm.Rows != nil {
				key, sum := devinRowKey(t, row), devinRowSum(row)
				wm.Rows[key] = sum
				if before != nil && before[key] == sum {
					return nil // as the last segment left it
				}
			}
			return enc.Encode(devinLine{Table: t.name, Row: row})
		})
		if err != nil {
			return nil, "", err
		}
		var gone []string
		for key := range before {
			if _, ok := wm.Rows[key]; !ok {
				gone = append(gone, key)
			}
		}
		sort.Strings(gone)
		for _, key := range gone {
			var vals []any
			dec := json.NewDecoder(strings.NewReader(key))
			dec.UseNumber()
			if err := dec.Decode(&vals); err != nil || len(vals) != len(t.pk) {
				return nil, "", fmt.Errorf("bad row key %q for %s", key, t.name)
			}
			del := make(map[string]any, len(t.pk))
			for i, c := range t.pk {
				del[c] = vals[i]
			}
			if err := enc.Encode(devinLine{Table: t.name, Del: del}); err != nil {
				return nil, "", err
			}
		}
		if t.rowidPK {
			q := `SELECT ifnull(sum(` + lenExpr(t) + `),0) FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ? AND rowid <= ?`
			if err := tx.QueryRowContext(ctx, q, id, wm.MaxRowid).Scan(&wm.Bytes); err != nil {
				return nil, "", err
			}
		}
		if t.rowidPK || t.tracked() {
			newWM[t.name] = wm
		}
	}
	if err := bw.Flush(); err != nil {
		return nil, "", err
	}
	return newWM, mode, nil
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
				// A delta names what changed: rows to insert or update and
				// keys to delete. Nothing is cleared.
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
			if ln.Del != nil {
				if mode != "delta" || !t.tracked() || len(ln.Del) != len(t.pk) || fmt.Sprint(ln.Del[t.key]) != id {
					return nil, fmt.Errorf("bundle deletes a row of %s it may not: %v", ln.Table, ln.Del)
				}
				where := make([]string, len(t.pk))
				args := make([]any, len(t.pk))
				for i, c := range t.pk {
					v, has := ln.Del[c]
					if !has {
						return nil, fmt.Errorf("bundle delete in %s lacks key column %s", ln.Table, c)
					}
					where[i], args[i] = qident(c)+` IS ?`, fromJSON(v)
				}
				if _, err := conn.ExecContext(ctx, `DELETE FROM `+qident(t.name)+` WHERE `+strings.Join(where, ` AND `), args...); err != nil {
					return nil, fmt.Errorf("delete from %s: %w", t.name, err)
				}
				continue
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
		if t.tracked() {
			// The hashes the exporter would have for these rows, so this
			// box's next segment can be a delta too.
			rows := map[string]string{}
			if err := devinRows(ctx, conn, t, id, nil, func(_ int64, row map[string]any) error {
				rows[devinRowKey(t, row)] = devinRowSum(row)
				return nil
			}); err != nil {
				return nil, err
			}
			wm[t.name] = tableWM{Rows: rows}
			continue
		}
		if !t.rowidPK {
			continue
		}
		var cnt, maxR, size int64
		q := `SELECT count(*), ifnull(max(rowid),0), ifnull(sum(` + lenExpr(t) + `),0) FROM ` + qident(t.name) + ` WHERE ` + qident(t.key) + ` = ?`
		if err := conn.QueryRowContext(ctx, q, id).Scan(&cnt, &maxR, &size); err != nil {
			return nil, err
		}
		wm[t.name] = tableWM{MaxRowid: maxR, Count: cnt, Bytes: size}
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
		if t.tracked() {
			// A changed row of a tracked table replaces the one with its key.
			var sets []string
			for _, c := range cols {
				if !slices.Contains(t.pk, c) {
					sets = append(sets, qident(c)+`=excluded.`+qident(c))
				}
			}
			do := `NOTHING`
			if len(sets) > 0 {
				do = `UPDATE SET ` + strings.Join(sets, ",")
			}
			return `INSERT INTO ` + qident(t.name) + ` (` + qcols(cols) + `) VALUES (` + phs + `) ON CONFLICT(` + qcols(t.pk) + `) DO ` + do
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
