---
name: review-desk-dev
description: Develop, extend, test, and safely deploy changes to the Review Desk plugin and its Review Graph PR factory (bb-plugins/review-desk). Use when editing review-desk, adding workflow nodes, parallel forks/joins, or workflow modes, changing SQLite migrations, or debugging the PR factory.
---

# Review Desk Development Guide

Use this skill whenever working on `bb-plugins/review-desk`, especially the PR factory under `review-desk/factory/`. Read `review-desk/factory/README.md` for workflow diagrams before changing transitions.

## Architecture Boundaries (Non-Negotiable)

Keep pure control flow strictly separated from IO so every transition stays unit-testable in milliseconds:

```
  server.ts             ──▶ Thin wiring only (sync, RPC, CLI, Slack, UI summaries). Never add factory state machines or branching here.
  factory/graph.ts      ──▶ Pure types & DSL (NodeDef, WorkflowDef, FactoryRunState, PrSnapshot, FactoryEvent, FactoryEffect).
  factory/engine.ts     ──▶ 100% pure state machine (dispatch, createRunState, projectColumn, projectCard). Zero DB, BB SDK, fs, or network imports.
  factory/workflows.ts  ──▶ Declarative graphs (author_loop, review_loop, babysit_only, future modes) built from shared node builders.
  factory/nodes/*.ts    ──▶ Pluggable NodeExecutor implementations ({ fence, start, complete, onAbort? }), registered in nodes/index.ts.
  factory/runner.ts     ──▶ Thin effect executor (threads, GitHub, timers, concurrency pump, reload recovery, telemetry).
  factory/store.ts      ──▶ SQLite persistence (factory_runs, factory_threads, domain history).
  factory/takeover.ts   ──▶ Worktree watcher emitting hold/release into runner.
```

- **Never put branching flags back into `server.ts` or ad-hoc Maps.** Every decision ("should this head be reviewed?", "which board column?", "does the loop cap reset?") belongs in `factory/workflows.ts` or `factory/engine.ts` as a pure function of `(state, pr, config, now)`.
- **Board columns are a pure projection.** Compute them in `projectColumn()` (`factory/engine.ts`) from active/current nodes; never mutate columns from scattered call sites.
- **What a card says is a pure projection too.** `projectCard()` (`factory/engine.ts`) decides the stop (`needsYou`), the running jobs (`working`), and the open questions (`questions`); `board.tsx`, `slack-blocks.ts`, and the runner's summaries only show its result. Never read `state.needsYou` to show a status: a reason counts only where `projectCard()` says the card is stopped.
- **New agent roles do NOT get new SQLite tables.** Use a new `slot` string (e.g. `"reviewer:codex"`, `"security"`) on the `AgentNodeDef`; `factory_threads` stores `(review_id, slot)` dynamically and `runner.ts` routes `thread.idle` / `thread.failed` and `stillWorking` nudges automatically via `executor.fence`.

## Recipes for Extending the Factory

### 1. Add a new workflow mode (as `babysit_only`, the reactive CI-care mode, does)
1. Define a new `WorkflowDef` in `factory/workflows.ts` composing existing `fixSubgraphNodes` / `ciBabysitNodes` / `reviewNodes`, overriding only the decision node(s) whose edges differ.
2. Register it in `WORKFLOWS` (`factory/workflows.ts`).
3. Transition into or out of it with `{ switchWorkflow: "<id>", entry?: "<node>" }` from `onMove` or a CLI/RPC entrypoint.
4. Add table-driven tests in `factory/__tests__/workflows.test.ts`.

### 2. Add a parallel `fork` / `join`
1. Add a `fork` node (`mode: "all" | "any"`, `branches: (ctx) => [...]`, `join: "<joinId>"`) and a `join` node (`next: (results, ctx) => EdgeResult`) in `factory/workflows.ts`.
2. Give each branch its own `slot` name so their BB threads run concurrently without colliding in `factory_threads`.
3. A branch's `onDone` returns `{ stop: true }` when finished (settling into the `ForkBarrier`), or `{ to: "<nextNode>" }` to continue a multi-step chain inside the same branch before joining.
4. Test both happy-path fan-in and partial branch failure (`BranchOutcome` with `ok: false`) in `factory/__tests__/engine.test.ts`.

### 3. Add a new pluggable node executor
1. Create `factory/nodes/<name>.ts` implementing `NodeExecutor` (`fence`, `start`, `complete`, optional `onAbort`).
2. Register it in `factory/nodes/index.ts`.
3. Wire it in `factory/workflows.ts` via `executor: "<name>"`.
4. Add a prompt file under `prompts/<name>.md` (process only — never repo-specific rules) and wire its hash in `factory/telemetry.ts` if telemetry tracks it.

## Hard Invariants & Codebase Gotchas

### SQLite `MIGRATIONS` are hash-checked and append-only
- `bb.storage.migrate(db, MIGRATIONS)` hashes every historical entry in `MIGRATIONS` (`server.ts`). **Never edit, reorder, or delete any existing migration string** (including removed-feature tables). Always append new DDL to `FACTORY_MIGRATIONS` (`factory/store.ts`) or the end of `MIGRATIONS`.

### Node 24 native TypeScript test runner rules
- `npm test` runs `node --test factory/__tests__/*.test.ts` directly with Node 24's built-in type stripping (no build step, <300ms).
- Inside `factory/`, **always include `.ts` extensions on relative imports** (`from "./graph.ts"`, `from "../board-spec.ts"`) and use `import type` for type-only imports.
- **Do not use TypeScript `enum` or constructor parameter properties** inside `factory/` (incompatible with strip-types).
- Keep `"allowImportingTsExtensions": true` and `"noEmit": true` in `tsconfig.json`.

### Runtime subtleties to preserve
- **Refresh GitHub threads before convergence checks**: timers like `bot_settle_wait` and completions of `review`/`perf`/`fix_publish`/`fix_work` must call `deps.refreshThreads(row)` before dispatching into `convergence_gate`, or open bot/NIT threads will be evaluated against stale cache.
- **Persist executor-mutated `run.params` before `sendSlot`**: `makeExecContext.sendSlot` saves `run.params` (such as newly created `fix_runs.run`) to SQLite before sending the thread turn so fast replies can never race with param persistence.
- **Immediate CI check on entering `babysit`**: `babysit` uses `IdleNodeDef.onEnter = ciTickDecision` so entering `babysit` (from `ready_gate` or a card drag) kicks conflict merges or failing-CI checks immediately instead of waiting 15 minutes for the next `boardRefresh` cron.
- **Base merges preserve `reviewedHead`**: `ci_sync` records the new head in `factoryHeads` and advances `reviewedHead` when `state.reviewedHead === headBefore`, so merging `main` does not trigger a redundant AI review round or reset the round cap.
- **Background CI nodes stay off the foreground track**: `ci_babysit`, `ci_sync`, and `ci_fix_*` set `background: true` and `column: "keep"` so CI actions never clobber `currentNode`.
- **Keep telemetry compatible with `factory-learn`**: `~/.review-desk/telemetry/events.jsonl` records (`job`, `outcome`, `pr_closed`, `recall`, `takeover`, `handback`) are consumed by `skills/factory-learn/SKILL.md`. Keep field names stable when editing `factory/telemetry.ts` or `factory/learn.ts`.
- **Prompt / skill placement rule**: repo-specific review rules belong in that repo's `AGENTS.md` or repo skills; general personal rules belong in `~/.claude/skills/`; stage process belongs in `prompts/*.md`.

## Safe Worktree & Deployment Workflow

Live `~/bb-plugins/review-desk` actively manages open PRs on the board. Never hack directly on `main` while PRs are live.

1. **Create an isolated worktree**:
   ```sh
   git -C ~/bb-plugins worktree add -b idhanani/<purpose> ~/bb-plugins-wt/<purpose> main
   ln -s ~/bb-plugins/review-desk/node_modules ~/bb-plugins-wt/<purpose>/review-desk/node_modules
   ```
2. **Watch out for the `node_modules` symlink in git**: `review-desk/.gitignore` ignores `node_modules/` (directory), not a symlink. Stage explicit paths (`git add review-desk/factory/ review-desk/server.ts ...`) and never run `git add -A`.
3. **Mandatory verification before committing or opening a PR**:
   ```sh
   cd ~/bb-plugins-wt/<purpose>/review-desk
   npm test            # all unit tests pass
   npm run typecheck   # tsc --noEmit passes with 0 errors
   bb plugin build .   # server.js, app.js, host.js bundle cleanly
   ```
4. **Open a draft PR first** on `ishandhanani/bb-plugins` with commit titles matching `Review Desk: <concise summary>`.
5. **Deploy only after merge to `main`**: pull `main` in `~/bb-plugins`, rebuild if needed, then run `bb plugin reload review-desk` and check `bb plugin logs review-desk`.
