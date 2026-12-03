# bbd

Keeps one person's bb state on whichever of two Linux boxes they are using.
Only one box runs bb at a time. Both boxes reach a Cloudflare R2 bucket and
often cannot reach each other, so everything goes through the bucket.

One static Go binary. Litestream is linked in as a library (no child
process, nothing else to install). SQLite is the pure-Go modernc driver
that Litestream already uses.

## Commands

| | |
| --- | --- |
| `bbd run` | The daemon (a systemd user service on each box). |
| `bbd take [--force]` | Run on the box you want to use. |
| `bbd status` | Owner, epoch, last renew, bb version, last upload, this box. |
| `bbd init` | Once, on the box with the real state, while the bucket is empty. |

## How it works

`lease.json` in the bucket names the owner box and an epoch. It is only
written with `If-Match` (or `If-None-Match: *` to create it), so two boxes
can never both win a write.

The owner's daemon:

- keeps `bb-app.service` running and renews the lease every 10 s;
- replicates `~/.bb/bb.db` with Litestream, in process, to
  `litestream/e<epoch>/` (a new path per tenure, so a box that lost the
  lease but has not noticed yet cannot write into the new owner's replica);
- every 60 s uploads changed files: `~/.bb` (minus bb.db, logs, runtime,
  worktrees, bin, locks and per-box json), plus the Claude Code, Codex and
  Devin sessions that live bb threads point at;
- on a takeover request: stops bb-app, flushes Litestream, uploads files,
  stops Litestream, and marks the lease released to the requester.

Every other daemon keeps bb-app stopped and polls every 30 s. If a daemon
finds that the lease it thought it held now has another owner or epoch, it
stops bb at once and uploads nothing until a `take`.

`take` writes a takeover request, waits up to 2 min for the release (or goes
ahead if the owner has not renewed in 2 min, or with `--force`), restores
bb.db and the files, takes the lease with the next epoch, and starts bb-app.
It refuses when the two boxes have different bb-app versions (read from the
`package.json` of the `bb-app.js` in the unit's `ExecStart`).

### Files

Paths are relative to `$HOME`, so the boxes may keep home in different
places. `manifest.json` lists each file's size, mtime, mode and sha256;
the bytes live at `files/<path>@<sha prefix>.lz4`. A pass reads only files
whose size or mtime changed, uploads only changed content, and deletes what
is gone. Other SQLite files under `~/.bb` (plugin `data.db`) are copied with
SQLite's online backup API, never read off disk.

Sessions: for claude-code, `~/.claude/projects/*/<id>.jsonl` and the `<id>/`
directory beside it; for codex, `~/.codex/{sessions,archived_sessions}/**/rollout-*-<id>.jsonl`.
Devin keeps all sessions in one SQLite file, so bbd moves rows, not the
file: every row keyed by that session id goes into a JSON-lines bundle, and
import replaces that one session's rows in a single transaction. Other
sessions, including the other box's own, are never touched. Devin's FTS
index is kept in step by its own triggers on `message_nodes`.

## Setup

You need, before anything runs:

1. **An R2 bucket** (default name `bbd`) and an R2 API token with Object Read
   & Write on that bucket only. R2 must enforce conditional writes on PUT,
   which it does; bbd relies on them for the lease.
2. **A 1Password item** (default `op://ssh/bbd-r2`) with the fields
   `access-key-id` (the token id), `secret-access-key` (SHA-256 of the token
   value) and `endpoint` (`https://<account>.r2.cloudflarestorage.com`).
3. **A 1Password service-account token on each box** that can read that
   item, at `~/.config/op/ssh-agent-token`. bbd reads the credentials with
   `op read` at startup and never writes them to disk.
4. **The same home path on both boxes,** because bb and the agents store
   absolute paths. A box whose user differs bind-mounts its home there.
5. **The same bb-app version on both boxes;** `take` refuses otherwise.

```ini
# ~/.config/systemd/user/bbd.service
[Unit]
Description=bbd: hand bb between boxes
After=network-online.target

[Service]
ExecStart=%h/.local/bin/bbd run
# bb runs with HOME=/home/ubuntu on both boxes; bbd must see the same home.
Environment=HOME=/home/ubuntu
Environment=BBD_HOST=workbox
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

Then on the box with the real state: `bbd init`, and `systemctl --user
enable --now bbd` on both boxes.

Settings (environment, defaults in brackets): `BBD_HOME` [$HOME],
`BBD_HOST` [short hostname], `BBD_BUCKET` [bbd], `BBD_PREFIX` [bbd],
`BBD_REGION` [auto], `BBD_STATE_DIR` [~/.local/state/bbd],
`BBD_UNIT` [bb-app.service], `BBD_SYSTEMCTL` [systemctl],
`BBD_OP` [op], `BBD_OP_ITEM` [op://ssh/bbd-r2],
`BBD_OP_FIELD_KEY_ID` [access-key-id], `BBD_OP_FIELD_SECRET`
[secret-access-key], `BBD_OP_FIELD_ENDPOINT` [endpoint],
`BBD_OP_TOKEN_FILE` [~/.config/op/ssh-agent-token]. Timers: `BBD_RENEW`
[10s], `BBD_POLL` [30s], `BBD_UPLOAD_EVERY` [1m], `BBD_TAKE_WAIT` [2m],
`BBD_STALE` [2m]. `BBD_DEBUG=1` for verbose logs.

## Build and test

```sh
nix-build                 # default.nix, buildGoModule
go test ./...             # lease rules, manifest diff, Devin round trip
e2e/run.sh                # two fake boxes against a local MinIO
BB_DB=... DEVIN_DB=... e2e/run.sh   # same, seeded with copies of real dbs
BB_DB=... BETTER_SQLITE3=... e2e/litestream.sh   # Litestream vs. bb's WAL and VACUUM
```

The e2e scripts need `go`, `minio`, `mc`, `sqlite3` and `curl` on PATH
(MinIO left nixpkgs; `nix shell github:NixOS/nixpkgs/nixos-25.05#minio
github:NixOS/nixpkgs/nixos-25.05#minio-client` still works).
`e2e/litestream.sh` also needs node and a `better-sqlite3` module, such as
the one in bb-app's own install, so the writer behaves like bb.

## Known limits

- Litestream keeps a read transaction open on bb.db and checkpoints it
  itself, holding the write lock while it does. Normally the WAL is a few
  MB and that is instant. Right after bb compacts bb.db (VACUUM, when 128 MB
  and 15% is reclaimable) the WAL is as large as the database, and in the
  test one bb write waited out its 5 s busy_timeout and failed. bbd turns
  off Litestream's blocking TRUNCATE checkpoint so this is the only stall.
- Litestream adds two small tables to bb.db, `_litestream_seq` and
  `_litestream_lock`.
- Each tenure starts a fresh replica, so every `take` uploads a full
  snapshot of bb.db, and Litestream rewrites it once more per compaction
  level in its first hour (about 750 MB compressed per copy for a 1.5 GB
  bb.db). Replicas older than the previous tenure are deleted.
- A Devin session is exported whole whenever it changes, so a very large
  session that is in active use costs a full upload each minute.
