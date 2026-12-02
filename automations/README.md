# BB Automations

Declarative source of truth for scheduled BB automations (`agent` prompts and `script` jobs), reconciled against the local BB server with `sync.py`.

## Layout

Each automation lives in `definitions/<slug>/`:

- `automation.json`: project name, display name, enabled state, cron trigger, and execution settings (with optional `id` so updates preserve run history on the existing host while still restoring cleanly by `project` + `name` on a fresh host).
- `prompt.md` (for `agent` mode) or `<script>.sh` (for `script` mode): the prompt or script body stored as a plain version-controlled file.

| Slug | Project | Mode | Schedule |
| --- | --- | --- | --- |
| [`factory-learn`](definitions/factory-learn/) | `Personal` | agent | `0 8 * * 1` (`America/Los_Angeles`) |
| [`sglang-api-v1-tracking`](definitions/sglang-api-v1-tracking/) | `sglang` | agent | `0 8 * * *` (`America/Los_Angeles`) |
| [`memory-dream`](definitions/memory-dream/) | `work-vault` | agent | `0 3 * * *` (`Asia/Shanghai`) |
| [`memory-dream-watchdog`](definitions/memory-dream-watchdog/) | `work-vault` | script | `0 7 * * *` (`Asia/Shanghai`) |
| [`memory-vault-eval`](definitions/memory-vault-eval/) | `work-vault` | script | `15 7 * * *` (`Asia/Shanghai`) |

## Workflow

Edit files under `definitions/<slug>/`, then apply them to BB:

```sh
./automations/sync.py diff                  # check drift between repo and live BB (exit 1 on drift)
./automations/sync.py apply --dry-run       # preview bb automation commands
./automations/sync.py apply                 # push changes to live BB (create/update/pause/resume)
./automations/sync.py apply --only <slug>   # push a single automation
./automations/sync.py apply --prune         # also delete live BB automations removed from definitions/
```

If an automation was created or edited directly in the BB UI/CLI, pull it back into git:

```sh
./automations/sync.py export
```

## Portability

- Projects are resolved by `name` (via `bb project list --include-personal --json`) rather than hardcoded project IDs.
- For `reuse` environments, `automation.json` stores both `environmentId` and a fallback `path`. On a host where `environmentId` does not exist, `sync.py` automatically falls back to `--environment <path>`.
- For `script` automations, `sync.py apply` copies the tracked script into BB via `bb automation update --script-file`, and `sync.py diff` verifies byte-for-byte equality against BB's stored script.

## Tests

```sh
python3 -m unittest discover -s automations -v
```
