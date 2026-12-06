# bbd

Keeps one person's bb state on whichever of two Linux boxes they are using.
Only one box runs bb at a time. Both boxes reach a Cloudflare R2 bucket and
often cannot reach each other, so everything goes through the bucket.

One static Go binary (`CGO_ENABLED=0`), using the pure-Go modernc SQLite
driver and zstd-compressed content-addressed packfiles in R2.

## Commands

| | |
| --- | --- |
| `bbd run` | The daemon (a systemd user service on each box). |
| `bbd take [--force]` | Run on the box you want to use. |
| `bbd status` | Owner, epoch, last renew, bb version, last upload, packs, this box. |
| `bbd init` | Once, on the box with the real state. Refused when a lease exists. |

## How it works

`lease.json` in the bucket names the owner box and an epoch. It is only
written with `If-Match` (or `If-None-Match: *` to create it), so two boxes
can never both win a write.

The owner's daemon:

- keeps `bb-app.service` running and renews the lease every 10 s;
- every 60 s (`BBD_UPLOAD_EVERY`) uploads an immutable pack
  (`packs/e<epoch>-<seq>-<tag>.pack`) containing only what changed since the last
  pass: dirty 64 KB blocks of `~/.bb/bb.db`, changed files under `~/.bb`
  (minus logs, runtime, worktrees, bin, locks and per-box json), and
  incremental deltas for the Claude Code, Codex and Devin sessions that live
  bb threads point at;
- updates `manifest.json` with `If-Match` and periodically compacts sparse packs and prunes the packs `manifest.json` no longer names. A box that lost the lease cannot replace the new owner's manifest: `take` rewrites `manifest.json` once as soon as it has the lease, which makes the ETag the old owner holds stale, and if the old owner published first, `take` restores again from what it published;
- on a takeover request: stops bb-app, runs one final upload pass, and marks the lease released to the requester. If that pass could not read an item or list a directory (the owner's log names it), the owner keeps the lease and tries again on its next tick, so a release never hands over an older copy.

Every other daemon keeps bb-app stopped and polls every 30 s. If a daemon
finds that the lease it thought it held now has another owner or epoch, it
stops bb at once and uploads nothing until a `take`.

`take` writes a takeover request, waits up to 2 min for the release (or goes ahead if the owner has not renewed in 2 min, or with `--force`), patches bb.db, files, and sessions incrementally, takes the lease with the next epoch, and starts bb-app. It refuses when this box's bb-app version differs from the one in the lease. A box reads its version from the `package.json` of the `bb-app.js` in the unit's `ExecStart`; the owner writes its own into the lease as it renews (re-read every `BBD_UPLOAD_EVERY`) and once more when it releases, so the lease follows an upgrade made during a tenure. `take` checks before it asks and again before it restores.

A take that fails or is interrupted before it has the lease undoes what it left there: it clears its request, and if the owner had already released, it gives the lease back and the owner's daemon starts bb-app again. The undo needs the bucket. A take that is killed outright, or that gives up because the bucket cannot be reached, leaves its request or the released lease behind; the second says so as it exits. A take that fails after it has written its own lease (while it fences the manifest, or reads the lease a last time) undoes nothing: the lease is this box's and bb-app is not started. In all of these bb can be down on both boxes. Check `bbd status` and run `bbd take` again.

Whether the owner has gone silent is judged from the age the bucket reports for `lease.json` and from how long `take` has watched it since. The two boxes' clocks are never compared, so they do not have to agree. `BBD_TAKE_WAIT` is the patience for an owner that is renewing; one that has not renewed once since `take` began is watched until `BBD_STALE` has passed, also when that is longer.

The owner does its part of that: when it has not been able to renew the lease for half of `BBD_STALE`, it stops bb-app, so that bb is down on that box before another may take the lease on its silence. The stop starts at that moment whatever else bbd is doing, and the second half is for it to finish, so half of `BBD_STALE` must be longer than bb-app takes to stop. It starts bb-app again with its next renewal, if the lease is still its own by then. For this to hold, `BBD_STALE` must be the same on both boxes. It does not cover a box whose bbd is not running, nor `take --force`, which does not wait for the silence.

### Content-addressed packs, bb.db, and sessions

Everything lives in immutable zstd-compressed packfiles (`packs/e<epoch>-<seq>-<tag>.pack`, the tag being random per bbd process so that no two ever write the same key) deduplicated by SHA-256 across all live blobs. Each upload pass writes one pack object plus `manifest.json` (two R2 PUTs). A pack is closed at 256 MB, so a pass with more than that to send, such as the first one, writes several packs, each its own PUT. Restores coalesce nearby blobs per pack and fetch them in parallel with HTTP `Range` requests.

`manifest.json` is only the root of a snapshot: the epoch, the live packs, the refs of the `bb.db` recipe chunks, and the refs of the file-table chunks. The table itself (one entry per mirrored file or session) is stored as those chunks inside the packs: 256 for files, and 64 more for session logs and Devin sessions, whose entries change on every pass while a session is active. An entry's chunk depends on its path and that split alone, so a pass uploads the chunks whose entries changed and leaves the rest. With the 88,000 files of a real `~/.bb` the table is 40 MB as one JSON object; as chunks, a pass that changes one file uploads a 40 KB `manifest.json` and a 29 KB pack, and one that appends a line to a session log uploads the same root and the few entries that share the log's chunk.

- **`bb.db`:** Read in one read-only transaction, so the result is one consistent snapshot, with no checkpointing by bbd and no extra tables added to `bb.db`. Pages whose latest version is in the WAL, and was not yet copied into the database file when the transaction began, come through SQLite's `sqlite_dbpage` virtual table; every other page is read straight from the database file, which no checkpoint can change for those pages while the transaction is open. The transaction lasts as long as the scan, about 0.2 s for a 1.5 GB db in a steady pass; inside it bbd only reads and hashes pages and compresses the blocks that changed, and never waits on the network. The pages are split into 64 KB blocks, and stored as a compact binary block recipe in the pack, itself in chunks of 256 block refs so that a pass uploads only the recipe chunks with a changed block. On `take`, bbd hashes the box's existing `bb.db`, clones it (`FICLONE` where supported), downloads only the blocks that differ, runs `PRAGMA quick_check`, and swaps it into place. The new tenure reuses all unchanged blocks already in R2 without re-uploading a full snapshot.
- **Files under `~/.bb`:** Paths are relative to `$HOME`. Plugin `*.db` files are read like `bb.db`, in one snapshot and in 64 KB blocks, so a pass uploads the blocks a write touched and makes no copy of the database. `take` puts one in place the way it does `bb.db`: it fetches the blocks that differ from the file that is there, writes them into a copy, checks it, and swaps it in. Unchanged files are skipped by `(size, mtime, mode)` cache, and deleted files are removed on `take`.
- **Sessions:** Only the sessions referenced by live bb threads sync.
  - Claude Code (`~/.claude/projects/*/<id>.jsonl` and `<id>/`) and Codex
    (`~/.codex/{sessions,archived_sessions}/**/rollout-*-<id>.jsonl`):
    append-only `.jsonl` logs upload only newly appended trailing bytes as
    incremental segments (resetting cleanly on truncation/rewrite or every 32
    segments).
  - Devin (`~/.local/share/devin/cli/sessions.db`): moves rows for referenced sessions as a chain of JSON-lines segments — an initial `full` snapshot followed by small `delta` segments carrying only new append-only rows (`rowid > watermark`), the session row, and the tool-call and other rewritten-in-place rows whose content changed since the last segment (plus the keys of rows that are gone). A row of an append-only table that Devin rewrites in place to another length is caught by a byte count over the rows already sent, weighted by row so that two rows cannot trade bytes unseen, and the next segment is then a full one; a rewrite that keeps a row's length is not seen. The rows of a table with no integer primary key are compared from one segment to the next, and that takes a primary key that names the session: while `sessions.db` has such a table without one, every session is sent in full each time it changes, and bbd warns once, naming the table. Import applies only unseen segments in a single transaction, updating `sessions` in place and inserting only new `message_nodes` so Devin's FTS5 triggers index only new messages and other sessions on the box are never touched.

A take writes only `~/.bb/bb.db` (from its block recipe), the rest of `~/.bb` except the parts kept for one box (`bin`, `logs`, `runtime`, `worktrees`), the Claude and Codex session directories, and Devin's `sessions.db`. A manifest that names any other path, one entry below another, a Devin session outside `@devin/`, or anything but a Devin session under it is refused before anything is written. On the way to a file bbd does not go through a directory that is a symlink on this box, and it replaces a symlink that sits where a file belongs without touching its target.

## Setup

You need, before anything runs:

1. **An R2 bucket** (default name `bbd`) and an R2 API token with Object Read
   & Write on that bucket only. R2 must enforce conditional writes on PUT,
   which it does; bbd relies on them for the lease.
2. **A 1Password item** (default `op://ssh/bbd-r2`) with the fields
   `access-key-id` (the token id), `secret-access-key` (SHA-256 of the token
   value) and `endpoint` (`https://<account>.r2.cloudflarestorage.com`).
3. **A 1Password service-account token on each box** that can read that item, at `~/.config/op/ssh-agent-token`. bbd reads the credentials with `op read` at startup and never writes them to disk. (Without 1Password: see `BBD_S3_*` under Settings.)
4. **The same home path on both boxes,** because bb and the agents store
   absolute paths. A box whose user differs bind-mounts its home there.
5. **The same bb-app version on both boxes;** `take` refuses otherwise.

```ini
# ~/.config/systemd/user/bbd.service
[Unit]
Description=bbd: hand bb between boxes

[Service]
ExecStart=%h/.local/bin/bbd run
# bb runs with HOME=/home/ubuntu on both boxes; bbd must see the same home.
Environment=HOME=/home/ubuntu
# The user manager has no network-online.target to wait for. When bbd starts
# before the network is up it exits, and this starts it again.
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

Then on the box with the real state: `bbd init`, and `systemctl --user
enable --now bbd` on both boxes.

The lease names a box by `BBD_HOST`, which defaults to the short hostname, so the two boxes must differ in it. If their hostnames are the same, set a different `BBD_HOST` on each box, both in the unit and in the shell that runs `bbd init` and `bbd take`: a box that uses one name in the service and another on the command line does not recognise its own lease.

Also run `systemctl --user disable bb-app.service` on both boxes, so that only bbd starts bb-app. An enabled `bb-app.service` comes up at boot on the standby box as well and runs on that box's stale state until bbd stops it. bbd does stop it as its first step, before it reads credentials, on a box that does not hold the lease and, after a reboot, on any box until it has read the lease again; but a bbd that is not running at all cannot.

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

When `BBD_S3_ACCESS_KEY_ID`, `BBD_S3_SECRET_ACCESS_KEY` and `BBD_S3_ENDPOINT` are all set, bbd uses them as the credentials and does not call `op`. The e2e scripts run this way; so can a box without 1Password.

`bbd init` only checks that no lease exists. It does not require an empty bucket: if an earlier run left a `manifest.json` under the prefix, init uploads what differs from it and then creates the lease, at the epoch after that manifest's.

## Build and test

```sh
nix-build                 # default.nix, buildGoModule
go test ./...             # lease rules, packs, bb.db blocks, append/Devin deltas
e2e/run.sh                # two fake boxes against a local MinIO
BB_DB=... DEVIN_DB=... e2e/run.sh   # same, seeded with copies of real dbs
BB_DB=... BETTER_SQLITE3=... e2e/wal.sh   # block sync vs. bb's WAL and VACUUM
```

The e2e scripts need `go`, `minio`, `mc`, `sqlite3` and `curl` on PATH
(MinIO left nixpkgs; `nix shell github:NixOS/nixpkgs/nixos-25.05#minio
github:NixOS/nixpkgs/nixos-25.05#minio-client` still works).
`e2e/wal.sh` also needs node and a `better-sqlite3` module, such as
the one in bb-app's own install, so the writer behaves like bb.

## Known limits

- Crash RPO is the time since the last upload pass that succeeded: `BBD_UPLOAD_EVERY` (default 1 min) while passes succeed, longer while the bucket cannot be reached (`bbd status` shows the last upload). A clean `bbd take` flushes the final state after stopping bb (zero data loss), whereas a sudden hard power loss on the owner loses writes made since that pass. Lower `BBD_UPLOAD_EVERY` (e.g. `15s`) if you want a tighter window.
- bb-app stops on the owner while that box cannot reach the bucket: after half of `BBD_STALE` without a renewal (1 min by default), until the next renewal. That is what keeps bb from running on two boxes when the other one takes the lease on the silence. If the owner's connection drops for longer than that as a matter of course, raise `BBD_STALE` on both boxes; a `take` from a box that is really gone then waits as much longer.
- A file over 4 GiB is not synced, unless it is `bb.db` or a plugin's `*.db`: those are sent as 64 KB blocks and have no such limit (Devin's sessions are not files in this sense). Any other file is one blob in one pack, a pack is one PUT, and R2 takes at most 5 GiB in a PUT. The owner's log names the file once, and again when its size changes, and the rest of each pass goes through. The file stays on the box that has it: a hand-over goes ahead without it, and a later take on that box neither removes it nor puts an older copy from the bucket in its place.
- Right after bb runs `VACUUM` on `bb.db`, pages shift across blocks, so the
  next upload pass ships a larger pack (blocks that stayed identical still
  deduplicate by hash).
