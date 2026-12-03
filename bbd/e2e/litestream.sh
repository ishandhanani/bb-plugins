#!/usr/bin/env bash
# Litestream under bb's WAL pattern. bbwriter.js writes to a copy of a real
# bb.db from a separate process with bb's own driver (better-sqlite3) and
# pragmas while bbd replicates it in process. Midway it runs bb's
# compactDatabase (TRUNCATE checkpoint, VACUUM, TRUNCATE). Then B takes and
# both databases must hash the same.
#   BB_DB=/path/bb.db (copied, never modified)  DURATION=seconds of writes
#   BETTER_SQLITE3=.../node_modules/better-sqlite3 (e.g. from bb-app's install)
set -euo pipefail
. "$(dirname "$0")/lib.sh"
: "${BB_DB:?set BB_DB to a bb.db to copy}" "${BETTER_SQLITE3:?set BETTER_SQLITE3 to a better-sqlite3 module dir}"
export BETTER_SQLITE3
DURATION=${DURATION:-90}
export BBD_DEBUG=1 # Litestream logs at info into the daemon logs

mkbox A
mkbox B
DB=$WORK/A/.bb/bb.db
sqlite3 "file:$BB_DB?immutable=1" ".backup '$DB'"
q "$DB" "PRAGMA journal_mode=WAL;" >/dev/null
echo active >"$WORK/A/bb.state"
box A init
daemon A
daemon B
sleep 3

"${NODE:-node}" "$(dirname "$0")/bbwriter.js" "$DB" "$DURATION" | tee "$WORK/writer.log"
WANT=$(sqlite3 "$DB" .sha3sum)

t0=$SECONDS
box B take
echo "take took $((SECONDS - t0))s"
GOT=$(sqlite3 "$WORK/B/.bb/bb.db" .sha3sum)
[ "$(q "$WORK/B/.bb/bb.db" 'PRAGMA integrity_check')" = ok ] || die "restored bb.db fails integrity_check"
[ "$WANT" = "$GOT" ] || die "restored bb.db differs: $WANT vs $GOT"
echo "replica objects: $(mc ls -r t/bbd/e2e/litestream/ | wc -l), $(mc du t/bbd/e2e/litestream/ | awk '{print $1}')"
echo "warnings+errors in A's log: $(grep -ciE 'level=(WARN|ERROR)' "$WORK/A.daemon.log" || true)"
grep -iE 'level=(WARN|ERROR)|checkpoint' "$WORK/A.daemon.log" | cut -c1-200 | head -20 || true
pass "Litestream kept up with bb's WAL pattern; content hash matches after take"
