#!/usr/bin/env bash
# End-to-end test: two fake HOMEs, a local MinIO, a stub systemctl.
# Needs: minio, mc, sqlite3, go. Optional real data:
#   BB_DB=/path/bb.db        seed box A's bb.db with a copy of a real one
#   DEVIN_DB=/path/sessions.db  seed box A's Devin db with a copy of a real one
set -euo pipefail
. "$(dirname "$0")/lib.sh"
go test -count=1 -run TestBucketConditional -v . | grep -E '^(---|ok|FAIL)'

mkbox A
mkbox B
A=$WORK/A B=$WORK/B
CL=11111111-2222-3333-4444-555555555555
CX=019a0000-1111-7222-8333-944444444444
CL2=aaaaaaaa-2222-3333-4444-555555555555

# --- seed box A ---------------------------------------------------------
if [ -n "${BB_DB:-}" ]; then
  sqlite3 "file:$BB_DB?immutable=1" ".backup '$A/.bb/bb.db'"
else
  q "$A/.bb/bb.db" "PRAGMA journal_mode=WAL;
    CREATE TABLE threads (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, deleted_at INTEGER);
    CREATE TABLE events (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT, type TEXT NOT NULL);" >/dev/null
fi
q "$A/.bb/bb.db" "PRAGMA journal_mode=WAL;" >/dev/null
# Rows that point at the sessions we create below (columns bb requires get
# dummies). The event is a thread/identity one, the kind bbd reads.
insert_thread() { # db id provider session
  local cols vals
  cols=$(sqlite3 "$1" "SELECT group_concat(name) FROM pragma_table_info('threads') WHERE (\"notnull\"=1 AND dflt_value IS NULL) OR pk>0")
  vals=$(sqlite3 "$1" "SELECT group_concat(CASE name WHEN 'id' THEN '''$2''' WHEN 'provider_id' THEN '''$3''' ELSE CASE WHEN type LIKE 'int%' THEN '0' ELSE '''x''' END END) FROM pragma_table_info('threads') WHERE (\"notnull\"=1 AND dflt_value IS NULL) OR pk>0")
  sqlite3 "$1" "PRAGMA foreign_keys=OFF; INSERT INTO threads ($cols) VALUES ($vals);"
  cols=$(sqlite3 "$1" "SELECT group_concat(name) FROM pragma_table_info('events') WHERE (\"notnull\"=1 AND dflt_value IS NULL) OR pk>0")
  vals=$(sqlite3 "$1" "SELECT group_concat(CASE name WHEN 'id' THEN '''ev-$2''' WHEN 'thread_id' THEN '''$2''' WHEN 'scope_kind' THEN '''thread''' WHEN 'type' THEN '''thread/identity''' ELSE CASE WHEN type LIKE 'int%' THEN '0' ELSE '''x''' END END) FROM pragma_table_info('events') WHERE (\"notnull\"=1 AND dflt_value IS NULL) OR pk>0")
  sqlite3 "$1" "PRAGMA foreign_keys=OFF; INSERT INTO events ($cols, provider_thread_id) VALUES ($vals, '$4');"
}
insert_thread "$A/.bb/bb.db" e2e-cl claude-code $CL
insert_thread "$A/.bb/bb.db" e2e-cx codex $CX
insert_thread "$A/.bb/bb.db" e2e-dv acp-devin e2e-devin-session

mkdir -p "$A/.bb/thread-storage/t1" "$A/.bb/logs" "$A/.bb/bin" "$A/.bb/plugins/review-desk" "$A/.bb/runtime"
echo hello >"$A/.bb/thread-storage/t1/notes.md"
echo doomed >"$A/.bb/thread-storage/t1/delete-me.md"
printf '#!/bin/sh\necho hi\n' >"$A/.bb/thread-storage/t1/run.sh"; chmod 755 "$A/.bb/thread-storage/t1/run.sh"
ln -s notes.md "$A/.bb/thread-storage/t1/link.md"
echo '{"secret":1}' >"$A/.bb/auth.json"
echo boxA >"$A/.bb/config.json"
echo log >"$A/.bb/logs/x.log"
echo bin >"$A/.bb/bin/bb"
head -c 3000000 /dev/urandom | base64 >"$A/.bb/thread-storage/t1/big.txt"
q "$A/.bb/plugins/review-desk/data.db" "PRAGMA journal_mode=WAL; CREATE TABLE cards(id INTEGER PRIMARY KEY, title TEXT); INSERT INTO cards(title) VALUES ('one'),('two');" >/dev/null
mkdir -p "$A/.claude/projects/-home-ubuntu-proj/$CL/subagents" "$A/.codex/sessions/2026/12/01"
echo '{"type":"user","message":"hi"}' >"$A/.claude/projects/-home-ubuntu-proj/$CL.jsonl"
echo '{"sub":1}' >"$A/.claude/projects/-home-ubuntu-proj/$CL/subagents/a.jsonl"
echo '{"unreferenced":1}' >"$A/.claude/projects/-home-ubuntu-proj/99999999-0000-0000-0000-000000000000.jsonl"
echo '{"codex":1}' >"$A/.codex/sessions/2026/12/01/rollout-2026-12-01T00-00-00-$CX.jsonl"

DV=.local/share/devin/cli/sessions.db
mkdir -p "$A/$(dirname $DV)" "$B/$(dirname $DV)"
if [ -n "${DEVIN_DB:-}" ]; then
  sqlite3 "file:$DEVIN_DB?immutable=1" ".backup '$A/$DV'"
  sqlite3 "file:$DEVIN_DB?immutable=1" ".backup '$B/$DV'"
  q "$A/$DV" "PRAGMA journal_mode=WAL" >/dev/null; q "$B/$DV" "PRAGMA journal_mode=WAL" >/dev/null
  # Use the biggest real session, renamed so B's copy of it is "B's own".
  DSESS=$(q "$A/$DV" "SELECT session_id FROM message_nodes GROUP BY 1 ORDER BY count(*) DESC LIMIT 1")
  q "$A/.bb/bb.db" "UPDATE events SET provider_thread_id='$DSESS' WHERE provider_thread_id='e2e-devin-session'"
  # B has its own session that must survive every import.
  BOWN=$(q "$B/$DV" "SELECT id FROM sessions WHERE id != '$DSESS' ORDER BY last_activity_at DESC LIMIT 1")
  q "$B/$DV" "DELETE FROM message_nodes WHERE session_id='$DSESS'; DELETE FROM tool_call_state WHERE session_id='$DSESS'; DELETE FROM sessions WHERE id='$DSESS';"
else
  for h in "$A" "$B"; do
    q "$h/$DV" "PRAGMA journal_mode=WAL;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, last_activity_at INTEGER NOT NULL);
      CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, UNIQUE(session_id,node_id));
      CREATE VIRTUAL TABLE message_search USING fts5(content, content='', contentless_delete=1);
      CREATE TRIGGER ai AFTER INSERT ON message_nodes BEGIN INSERT INTO message_search(rowid,content) VALUES (new.row_id, json_extract(new.chat_message,'\$.content')); END;
      CREATE TRIGGER ad AFTER DELETE ON message_nodes BEGIN DELETE FROM message_search WHERE rowid=old.row_id; END;" >/dev/null
  done
  DSESS=e2e-devin-session BOWN=b-own-session
  q "$A/$DV" "INSERT INTO sessions VALUES ('$DSESS','t',1); INSERT INTO message_nodes(session_id,node_id,chat_message) VALUES ('$DSESS',1,'{\"content\":\"xylophone\"}');"
  q "$B/$DV" "INSERT INTO sessions VALUES ('$BOWN','b',1); INSERT INTO message_nodes(session_id,node_id,chat_message) VALUES ('$BOWN',1,'{\"content\":\"keepme\"}');"
fi
BOWN_ROWS=$(q "$B/$DV" "SELECT count(*) FROM message_nodes WHERE session_id='$BOWN'")
DSESS_ROWS=$(q "$A/$DV" "SELECT count(*) FROM message_nodes WHERE session_id='$DSESS'")
echo "devin session $DSESS ($DSESS_ROWS nodes); B's own $BOWN ($BOWN_ROWS nodes)"

devin_sig() { # home session -> content signature without row ids
  q "$1/$DV" "SELECT count(*), sum(length(chat_message)), group_concat(node_id) FROM (SELECT * FROM message_nodes WHERE session_id='$2' ORDER BY node_id)"
}
fts_sig() { # home session -> how many FTS rows belong to the session's nodes
  q "$1/$DV" "SELECT count(*) FROM message_search WHERE rowid IN (SELECT row_id FROM message_nodes WHERE session_id='$2')"
}
tree_sig() { # home -> sorted list of synced ~/.bb files with hashes
  (cd "$1/.bb" && find . \( -path ./logs -o -path ./bin -o -path ./runtime \) -prune -o \( -type f -o -type l \) -print \
    | grep -vE '^\./(bb\.db|config\.json|daemon\.lock)|\.db(-wal|-shm)?$' | sort | while read -r f; do
      if [ -L "$f" ]; then echo "$f -> $(readlink "$f")"; else echo "$f $( (sha256sum 2>/dev/null || shasum -a 256) <"$f" | cut -c1-16) $(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")"; fi
    done)
}

# --- 1. init on A ---------------------------------------------------------
echo active >"$A/bb.state" # bb already runs on the box with the state
box A init
box A status
[ "$(mc cat t/bbd/e2e/lease.json | grep -c '"epoch": 1')" = 1 ] || die "lease epoch 1 not written"
pass "init"

# Conditional writes: a second init must be refused by If-None-Match.
if box A init 2>/dev/null; then die "second init succeeded"; fi
pass "second init refused"

daemon A
daemon B
sleep 4
running A || die "A should run bb"
running B && die "B should not run bb"

# --- 2. A writes while replicating, then B takes ---------------------------
q "$A/.bb/bb.db" "CREATE TABLE IF NOT EXISTS e2e_marks(v TEXT); INSERT INTO e2e_marks VALUES ('from-A');"
echo changed-on-A >"$A/.bb/thread-storage/t1/notes.md"
q "$A/.bb/plugins/review-desk/data.db" "INSERT INTO cards(title) VALUES ('three');"
sleep 4
box B take
running B || die "B should run bb after take"
sleep 3
running A && die "A should have stopped bb"
[ "$(q "$B/.bb/bb.db" "SELECT v FROM e2e_marks")" = from-A ] || die "bb.db change from A missing on B"
[ "$(q "$B/.bb/bb.db" "PRAGMA integrity_check")" = ok ] || die "B bb.db integrity"
[ "$(q "$B/.bb/plugins/review-desk/data.db" "SELECT count(*) FROM cards")" = 3 ] || die "plugin db not copied"
[ "$(tree_sig "$A")" = "$(tree_sig "$B")" ] || { diff <(tree_sig "$A") <(tree_sig "$B"); die "~/.bb trees differ after take"; }
[ -f "$B/.bb/config.json" ] && die "config.json must not sync"
[ -e "$B/.bb/logs/x.log" ] && die "logs must not sync"
cmp -s "$A/.claude/projects/-home-ubuntu-proj/$CL.jsonl" "$B/.claude/projects/-home-ubuntu-proj/$CL.jsonl" || die "claude session"
[ -f "$B/.claude/projects/-home-ubuntu-proj/$CL/subagents/a.jsonl" ] || die "claude session dir"
[ -e "$B/.claude/projects/-home-ubuntu-proj/99999999-0000-0000-0000-000000000000.jsonl" ] && die "unreferenced session synced"
[ -f "$B/.codex/sessions/2026/12/01/rollout-2026-12-01T00-00-00-$CX.jsonl" ] || die "codex session"
[ "$(devin_sig "$A" "$DSESS")" = "$(devin_sig "$B" "$DSESS")" ] || die "devin session differs after import"
[ "$(fts_sig "$A" "$DSESS")" = "$(fts_sig "$B" "$DSESS")" ] || die "devin FTS rows differ: A $(fts_sig "$A" "$DSESS") B $(fts_sig "$B" "$DSESS")"
[ "$(q "$B/$DV" "SELECT count(*) FROM message_nodes WHERE session_id='$BOWN'")" = "$BOWN_ROWS" ] || die "B's own devin session changed"
q "$B/$DV" "PRAGMA integrity_check" | grep -qx ok || die "B devin integrity"
q "$B/$DV" "INSERT INTO message_search(message_search) VALUES('integrity-check')" || die "B FTS integrity-check"
box B status
pass "take A -> B"

# --- 3. B changes things -------------------------------------------------
q "$B/.bb/bb.db" "INSERT INTO e2e_marks VALUES ('from-B');"
echo changed-on-B >"$B/.bb/thread-storage/t1/notes.md"
rm "$B/.bb/thread-storage/t1/delete-me.md"
mkdir -p "$B/.bb/thread-storage/t2"; echo new >"$B/.bb/thread-storage/t2/new.md"
q "$B/.bb/plugins/review-desk/data.db" "INSERT INTO cards(title) VALUES ('four');"
insert_thread "$B/.bb/bb.db" e2e-cl2 claude-code $CL2
mkdir -p "$B/.claude/projects/-home-ubuntu-other"
echo '{"from":"B"}' >"$B/.claude/projects/-home-ubuntu-other/$CL2.jsonl"
echo '{"more":1}' >>"$B/.claude/projects/-home-ubuntu-proj/$CL.jsonl"
MAXNODE=$(q "$B/$DV" "SELECT max(node_id) FROM message_nodes WHERE session_id='$DSESS'")
q "$B/$DV" "INSERT INTO message_nodes(session_id,node_id,chat_message,created_at) VALUES ('$DSESS',$MAXNODE+1,'{\"role\":\"assistant\",\"content\":\"quokkaword from B\"}',1);"
# A must keep its own (unreferenced) Devin session through the import.
AOWN_ROWS=$(q "$A/$DV" "SELECT count(*) FROM message_nodes WHERE session_id!='$DSESS'")
sleep 4
lu() { mc cat t/bbd/e2e/lease.json | sed -n 's/.*"last_upload_at": "\(.*\)".*/\1/p'; }
LU_B=$(lu)

# --- 4. take back on A ---------------------------------------------------
box A take
sleep 3
running A || die "A should run bb"
running B && die "B should have stopped bb"
[ "$(q "$A/.bb/bb.db" "SELECT group_concat(v) FROM e2e_marks")" = from-A,from-B ] || die "bb.db change from B missing on A"
[ "$(cat "$A/.bb/thread-storage/t1/notes.md")" = changed-on-B ] || die "file change from B"
[ -e "$A/.bb/thread-storage/t1/delete-me.md" ] && die "deleted file came back"
[ "$(q "$A/.bb/plugins/review-desk/data.db" "SELECT count(*) FROM cards")" = 4 ] || die "plugin db from B"
[ -f "$A/.claude/projects/-home-ubuntu-other/$CL2.jsonl" ] || die "new claude session from B"
grep -q more "$A/.claude/projects/-home-ubuntu-proj/$CL.jsonl" || die "appended claude session"
[ "$(devin_sig "$A" "$DSESS")" = "$(devin_sig "$B" "$DSESS")" ] || die "devin session differs after take back"
[ "$(fts_sig "$A" "$DSESS")" = "$(fts_sig "$B" "$DSESS")" ] || die "devin FTS differs after take back"
[ "$(q "$A/$DV" "SELECT count(*) FROM message_search WHERE message_search MATCH 'quokkaword'")" = 1 ] || die "FTS missing B's new message"
[ "$(q "$A/$DV" "SELECT count(*) FROM message_nodes WHERE session_id!='$DSESS'")" = "$AOWN_ROWS" ] || die "A's other devin sessions changed"
q "$A/$DV" "INSERT INTO message_search(message_search) VALUES('integrity-check')" || die "A FTS integrity-check"
[ "$(tree_sig "$A")" = "$(tree_sig "$B")" ] || { diff <(tree_sig "$A") <(tree_sig "$B"); die "trees differ after take back"; }
box A status
sleep 3
LU_AFTER=$(lu)
[[ ! "$LU_AFTER" < "$LU_B" ]] || die "last_upload_at went back: $LU_B -> $LU_AFTER"
pass "change on B, take back on A"

# --- 5. version mismatch is refused ----------------------------------------
echo '{"name":"bb-app","version":"0.47.0"}' >"$B/bbapp/package.json"
if box B take 2>"$WORK/ver.err"; then die "take with a different bb version succeeded"; fi
grep -q "version differs" "$WORK/ver.err" || die "wrong refusal: $(cat "$WORK/ver.err")"
pass "version mismatch refused"

# The owner upgrades too. Its renewals carry the version it runs now, so the
# lease follows and the forced take below is not refused.
echo '{"name":"bb-app","version":"0.47.0"}' >"$A/bbapp/package.json"
sleep 4
mc cat t/bbd/e2e/lease.json | grep -q '"bb_version": "0.47.0"' || die "lease did not follow the owner's bb-app upgrade"
pass "lease follows the owner's bb-app version"

# --- 6. owner dies, forced take, the old owner notices it lost -------------
kill "$DPID_A"; wait "$DPID_A" 2>/dev/null || true
echo active >"$A/bb.state" # bb keeps running on the dead daemon's box
box B take --force
running B || die "B should run bb after forced take"
daemon A
sleep 4
running A && die "A kept bb running after losing the lease"
box A status | grep -q LOST || die "A status should say LOST"
grep -q "lease lost" "$WORK/A.daemon.log" || die "A did not log the loss"
pass "forced take fences the old owner"

echo "ALL PASSED"
