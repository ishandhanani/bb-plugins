# Shared setup for the e2e scripts: MinIO, two fake boxes, a stub systemctl.
cd "$(dirname "$0")/.."

WORK=${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/bbd-e2e.XXXX")}
PORT=${PORT:-19000}
BIN=$WORK/bbd
go build -trimpath -ldflags="-s -w" -o "$BIN" .
echo "work dir: $WORK"

export MINIO_ROOT_USER=bbdtest MINIO_ROOT_PASSWORD=bbdtestsecret
minio server "$WORK/minio" --address 127.0.0.1:$PORT --console-address 127.0.0.1:$((PORT+1)) >"$WORK/minio.log" 2>&1 &
PIDS=($!)
cleanup() { kill "${PIDS[@]}" 2>/dev/null || true; wait 2>/dev/null || true; }
trap cleanup EXIT
for _ in $(seq 50); do curl -sf "http://127.0.0.1:$PORT/minio/health/live" && break; sleep 0.2; done
export MC_CONFIG_DIR=$WORK/mc
mc alias set t "http://127.0.0.1:$PORT" bbdtest bbdtestsecret >/dev/null
mc mb -q t/bbd >/dev/null

export BBD_S3_ENDPOINT=http://127.0.0.1:$PORT BBD_S3_ACCESS_KEY_ID=bbdtest BBD_S3_SECRET_ACCESS_KEY=bbdtestsecret
export BBD_PREFIX=e2e BBD_RENEW=1s BBD_POLL=2s BBD_UPLOAD_EVERY=2s BBD_STALE=8s BBD_TAKE_WAIT=30s

pass() { echo "PASS: $*"; }
die() { echo "FAIL: $*" >&2; exit 1; }

mkbox() { # name
  local h=$WORK/$1
  mkdir -p "$h/.bb" "$h/.local/state"
  # Each box has its own fake bb-app install that its stub unit points at.
  mkdir -p "$h/bbapp/dist"
  echo '{"name":"bb-app","version":"0.46.1"}' >"$h/bbapp/package.json"
  touch "$h/bbapp/dist/bb-app.js"
  cat >"$h/systemctl" <<EOF
#!/usr/bin/env bash
# Stub: remembers whether "bb-app" runs in a file and logs every call.
shift # --user
echo "\$*" >>"$h/systemctl.log"
case "\$1" in
  cat) printf '[Service]\nExecStart=/usr/bin/node $h/bbapp/dist/bb-app.js --server-bind-host 0.0.0.0\n' ;;
  start) echo active >"$h/bb.state" ;;
  stop) echo inactive >"$h/bb.state" ;;
  is-active) [ "\$(cat "$h/bb.state" 2>/dev/null)" = active ] ;;
esac
EOF
  chmod +x "$h/systemctl"
}
box() { # name cmd...
  local n=$1; shift
  BBD_HOME=$WORK/$n BBD_HOST=$n BBD_SYSTEMCTL=$WORK/$n/systemctl "$BIN" "$@"
}
daemon() { # name
  box "$1" run >>"$WORK/$1.daemon.log" 2>&1 &
  eval "DPID_$1=$!"
  PIDS+=($!)
}
running() { [ "$(cat "$WORK/$1/bb.state" 2>/dev/null)" = active ]; }
q() { sqlite3 "$1" "$2"; }
