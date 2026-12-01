Review a GitHub pull request inside bb the way you would online, backed by a declarative Review Graph PR factory and an in-worktree chat analyst.

## What you get

- **Kanban board & PR factory**: paste a PR link to run an extensible review graph (AI review, hot-path perf review, author's-agent fix + fresh-context commit check on your own PRs, bot/NIT gate, deslop, second-model fresh pass, and automatic CI babysitting), with one-click worktree takeover (`hold`/`release`) and live Waiting-on-the-author PR description sync.
- **Map, Diff, and Comments**: a [diffmap](https://github.com/tanishqkancharla/diffmap) walkthrough first, then split/unified Pierre diffs with viewed marks, commit-range diffs, inline GitHub threads, private slop/cleanup notes, and on-demand Simple English comment rewrites.
- **Analyst chat with code pills**: one thread per provider in the PR worktree, read-only apart from CI actions you or the PR's author ask for, with `@` mentions for line ranges, files, symbols, commits, and review threads; turn answers into pending GitHub comments or send them to Roundtable.
- **Slack bridge & post-merge learning**: optional Socket Mode PR cards and thread steering, plus JSONL telemetry and post-merge human-recall evaluation.

## How it works

The host daemon manages PR worktrees, git diffs, `gh` calls, and fresh default-branch skill exports. The server runs a pure Review Graph state machine (`factory/engine.ts` + `factory/workflows.ts`) over pluggable agent nodes (`factory/nodes/`) persisted in SQLite (`factory_runs`, `factory_threads`).
