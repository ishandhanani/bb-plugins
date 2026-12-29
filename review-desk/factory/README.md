# PR Factory (Review Graph Engine)

The PR factory runs pull requests through a declarative **Review Graph**: a pure state machine over pluggable nodes (`agent`, `fork`, `join`, `wait`, `decision`, `idle`) executed by a thin IO runner.

## System Architecture

```mermaid
flowchart LR
    subgraph Inputs["External Events (server.ts)"]
        GH["GitHub Sync<br/>(head, CI, threads)"]
        TH["BB Thread Idle / Fail"]
        UI["Board Drag / CLI / Slack"]
        TM["Timers<br/>(grace, settle, bot wait)"]
        WT["Worktree Watcher<br/>(takeover.ts)"]
    end

    subgraph Core["Pure Graph Core (0 IO, 0 DB)"]
        ENG["engine.ts<br/>dispatch(workflows, state, event)"]
        WF["workflows.ts<br/>author_loop · review_loop · babysit_only"]
        PROJ["projectColumn()<br/>board column projection"]
    end

    subgraph Runner["IO Runner (runner.ts)"]
        ST["store.ts<br/>factory_runs · factory_threads"]
        EX["nodes/*<br/>review · perf · fix · check · babysit"]
        FX["Side Effects<br/>GitHub · Slack · pings · telemetry"]
    end

    GH & TH & UI & TM & WT --> ENG
    WF -. defines graph .-> ENG
    ENG -- "{ nextState, effects[] }" --> ST & EX & FX
    ST -. state .-> PROJ
```

| Layer | File | Responsibility |
| --- | --- | --- |
| Graph DSL | `graph.ts` | Types for nodes, workflows, `FactoryRunState`, `PrSnapshot`, `FactoryEvent`, `FactoryEffect`, mutations |
| Pure Engine | `engine.ts` | Deterministic `dispatch()`, `createRunState()`, `projectColumn()`, `projectCard()`, fork/join barriers, reload policies |
| Workflows | `workflows.ts` | Composable workflow graphs (`author_loop`, `review_loop`, `babysit_only`) built from shared node builders |
| Node Executors | `nodes/{review,fix,check,babysit}.ts` | Pluggable `{ fence, start, complete, onAbort }` implementations registered in `nodes/index.ts` |
| Storage | `store.ts` | Append-only SQLite tables (`factory_runs`, `factory_threads`) + domain history queries |
| IO Driver | `runner.ts` | Executes effects, manages concurrency pools, timers, `stillWorking` nudges, and reload recovery |
| Takeover | `takeover.ts` | Polls branch worktrees and emits `hold` / `release` events into the runner |
| Telemetry & Learn | `telemetry.ts`, `learn.ts` | Appends JSONL job/outcome records and runs post-merge recall matching |

---

## Graph Primitives

Every workflow in `workflows.ts` is a map of named nodes (`WorkflowDef.nodes`) with six node kinds:

```
  decision  ──▶ synchronous pure router (guarded by MAX_SYNC_HOPS = 24)
  wait      ──▶ timed/conditional gate (grace delay, push settle, bot settle)
  agent     ──▶ runs a NodeExecutor on a named thread slot (e.g. "reviewer", "reviewer:fresh", "fixer", "checker")
  fork      ──▶ spawns N concurrent branches into state.active with a ForkBarrier (mode: "all" | "any")
  join      ──▶ waits for the ForkBarrier, reduces BranchOutcomes, and routes to the next node
  idle      ──▶ resting state mapped to a board column, with optional onEnter hook (e.g. immediate CI check)
```

- **Foreground vs. background tracks**: `state.active` holds a map of active `ActiveNodeRun` entries instead of a single stage string. Background nodes (`background: true`, `column: "keep"`) like `ci_babysit`, `ci_sync`, and `ci_fix_*` run alongside resting states without clobbering `currentNode`.
- **Dynamic thread slots**: `factory_threads` is keyed by `(review_id, slot)`. Any new node with a new slot name (such as `reviewer:codex` or `security`) gets its own thread lifecycle and automatic `thread.idle` routing with zero SQLite migrations.
- **Pure board projection**: `projectColumn()` derives the card's column from the active foreground node (or `currentNode` when idle). Nothing mutates board columns ad hoc.
- **Pure card projection**: `projectCard()` derives what the card says from the same state: `needsYou` (with no foreground job: the stored reason while the card rests in the column of its needs-you node or in its Babysit node, where only CI care writes one; for someone else's approved PR that the board shows in Babysit, only what CI care said when it handed CI over at this head, since the stored reason may be the hand-off to Your review), `working` (every queued or running node as a job, the foreground job first), and `questions` (the question items of the Waiting-on-the-author list, on your own open PR). `state.needsYou` is the reason of the current stop: the engine clears it when a foreground job or wait starts, and background CI work leaves it.

---

## Built-in Workflows

### 1. `author_loop` (your own PRs)

```mermaid
flowchart TD
    IN["entry_router"] --> GW["grace_wait (10s)"]
    GW --> RG["review_gate<br/>(reset cap on person push or fresh pass)"]
    RG -- "cap hit" --> NY["needs_you"]
    RG -- "conflicting" --> SG["sync_gate → loop_sync<br/>(merge base, cap 2)"]
    SG -- "merged" --> RG
    SG -- "ASK / fail / cap" --> NY
    RG --> REV["review<br/>(slot: reviewer | reviewer:fresh)"]
    REV -- "touches hot path" --> PERF["perf"]
    REV -- "no perf" --> AR["after_review<br/>(set reviewedHead, loop_rounds++)"]
    PERF --> AR

    AR -- "progress or human threads<br/>(below cap; sync_gate if conflicting)" --> FW["fix_work"]
    FW -- "local commits" --> FC["fix_check<br/>(fresh context, then rechecks)"]
    FW -- "0 commits (fix)" --> FP["fix_publish"]
    FC -- "new objections<br/>(below MAX_CHECKS)" --> FR["fix_revise<br/>(fix, drop, or dispute)"] --> FC
    FC -- "repeated objection,<br/>or MAX_CHECKS" --> NY
    FC -- "pass" --> FP["fix_publish<br/>(push & reply)"]
    FP -- "head moved" --> RG
    FP -- "head moved, settled<br/>(was ready or round cap spent)" --> CG
    FP -- "no push + ASK" --> NY
    FP -- "no push" --> CG

    AR -- "converged / capped" --> CG["convergence_gate"]
    CG -- "bots still running" --> BW["bot_settle_wait"] --> CG
    CG -- "open bot/NIT threads<br/>(below settle_runs cap)" --> FW
    CG -- "bot stuck open" --> NY
    CG -- "1st ready: deslop" --> FW
    CG -- "1st ready: commits since full" --> RG
    CG -- "ready" --> READY["ready_gate"]
    READY -- "unresolved ASK" --> NY
    READY -- "clean" --> BS["babysit (idle)<br/>onEnter: ciTickDecision"]

    BS -- "human / bot comment" --> FW
    BS -- "new push settled" --> RG
```

A card you drag into Babysit yourself leaves this loop for `babysit_only` (below); the `babysit` node here is reached only through `ready_gate`.

### 2. `review_loop` (teammates' PRs)

An approval does not skip the loop and does not move the card by itself: an approved PR is reviewed when it is added and after every push, like any other.

```mermaid
flowchart TD
    IN["entry_router<br/>(approved or not)"] --> GW["grace_wait"] --> RG["review_gate"] --> REV["review"]
    REV -- "touches hot path" --> PERF["perf"] --> AR["after_review"]
    REV --> AR
    AR -- "findings still moving" --> RI["review_idle<br/>(wait for author push)"]
    RI -- "author pushes" --> RG
    AR -- "0 high / stalled / capped" --> CG["convergence_gate"]
    CG -- "commits since full" --> RG
    CG -- "ready" --> HR["human_review (Your review)"]
    HR -- "your non-approval review" --> CR["changes_requested"]
    HR & CR -- "author pushes" --> RG
    HR & CR & RI -. "approved by a person AND<br/>reviewedHead = current head" .-> BSP["card shows Babysit<br/>(projection only; CI watched)"]
    BSP -. "author pushes" .-> RG
```

`projectColumn()` shows the card in Babysit only while a person's approval stands and the factory's review of the current head is posted (`reviewedAtHead()`); until then the card is in the factory's stage. A PR that is not in the factory keeps GitHub's column.

A card that rests in Your review with no round at all (added while an approval still skipped review) is reviewed on the next tick.

Dragging an approved and reviewed card out of Babysit moves the run, and the projection still says Babysit; `pinForDrop()` tells `server.ts` to pin the card to the column it was dropped on (the board-stage pin), which holds until the projection changes.

### 3. `babysit_only` (CI care you choose, no AI review)

You set it: drag the card into Babysit by hand, or add the PR with `bb review-desk open <PR> --babysit`. You clear it: drag the card to any other column, which returns it to the normal loop at that column's node. The factory's own Babysit at the end of `author_loop` (`ready_gate`) does not set it. The card carries a **CI only** badge (`factory.babysitOnly`, from `isBabysitOnly()`); the mode is the run's `workflowId` in `factory_runs`.

```mermaid
flowchart TD
    DRAG["card dragged into Babysit<br/>(onMove: switchWorkflow)"] --> BS
    OPEN["open PR --babysit<br/>(never starts round 1)"] --> BS["babysit (idle)<br/>onEnter: ciTickDecision"]
    BS -- "PR added, or anyone pushes" --> BS
    BS -- "your PR: a person's review,<br/>or bot threads quiet for botSettle" --> FW["fix_work"]
    FW -- "local commits" --> FC["fix_check<br/>(fresh context, then rechecks)"]
    FW -- "0 commits" --> FP
    FC -- "new objections<br/>(below MAX_CHECKS)" --> FR["fix_revise<br/>(fix, drop, or dispute)"] --> FC
    FC -- "pass" --> FP["fix_publish<br/>(push & reply)"]
    FP --> FD["fix_done<br/>(no review round)"]
    FD -- "done" --> BS
    FD -- "ASK" --> NY["needs_you"]
    FC -- "repeated objection,<br/>or MAX_CHECKS" --> NY
    FW -- "agent stopped" --> NY
    BS -- "bot threads answered maxRounds times in a row" --> NY
    NY -- "a person's review" --> FW
    NY -- "drag back to Babysit" --> BS
    BS & NY -- "drag to any other column,<br/>or an AI round asked for outright" --> OUT["author_loop / review_loop<br/>(that column's node)"]
    BS -. "conflict / failing CI" .-> CI["Background CI Babysit Track"]
```

| Event | Normal loop | `babysit_only` |
| --- | --- | --- |
| PR added, or anyone pushes | AI review round | Nothing; CI only |
| A person submits a review, or a review bot opens a thread (your own PR) | author's agent: fix, check, push, then an AI review round | author's agent: fix, check, push, then straight back to Babysit, no AI round |
| Branch conflicts with the base, or CI fails | CI babysitter | CI babysitter, unchanged: re-runs, base merges, small CI fixes where the repository's `ci.act` allows, pings when blocked |

- Built from the same `fixSubgraphNodes` and `ciBabysitNodes` as the normal loops; only `fix_done` differs (back to `babysit`, not `review_gate`). The commit check runs on every fix. The round cap, the deslop pass, and the whole-PR fresh pass do not apply.
- Bot threads follow `author_loop`'s rule (the bot quiet for `botSettleMs`). At a head the factory itself pushed (its fix, a CI fix, a base merge), only a thread a bot opened since the agent's last run on bot threads started counts, so answered threads are not answered again.
- No round cap bounds the mode, so runs on bot threads are counted (`counters.bot_runs`): after `maxRounds` in a row the card goes to Needs you with a ping. A person's push, a person's review, or your drag back into Babysit starts the count again.
- On someone else's PR the author's agent never runs: CI care only. A fix asked for by hand is refused there (`manualFixRefusal()`).
- Takeover works as in the normal loops; on release, a stopped fix restarts when the head is still the one it ran on, and your own push during the hold is not reviewed.
- Asking for an AI round outright (`factory start`, the Slack `review` word) leaves the mode, like a drag into Review.

### 4. Background CI Babysit Track (all workflows)

Runs as `background: true` whenever a PR is in `babysit`, approved and reviewed at its current head (your own PR: approved), or waiting in `needs_you`/`human_review` with `canAct`.

```mermaid
flowchart TD
    T["ciTickDecision"] -- "all green" --> CLR["clear CI cause & babysit needs_you"]
    T -- "conflict & canAct" --> SYNC["ci_sync<br/>(merge base, preserve reviewedHead)"]
    T -- "blocked + fix PR merged" --> SYNC
    T -- "new failures / recheck" --> SIT["ci_babysit"]
    SIT -- "rerun" --> CMT["post rerun comment"]
    SIT -- "merge_base" --> SYNC
    SIT -- "fix (< 2 tries)" --> CIF["ci_fix_work → check → publish"]
    SIT -- "blocked" --> BLK["record fixedBy PRs; ping once if fix open"]
    SIT -- "needs_human / cap" --> PING["ci_ping (deduped by cause & 3h cooldown)"]
    SIT & SYNC & CIF -. "cannot start" .-> NS["CI state: needs_human + reason<br/>column unchanged"] --> PING
```

### 5. Takeover Lifecycle (`hold` / `release`)

```mermaid
stateDiagram-v2
    [*] --> FactoryOwned
    FactoryOwned --> Held: hold (CLI / card / Slack / dirty worktree)
    note right of Held
        Writable nodes (fixer, checker, sync) stop immediately.
        Interrupted node is saved in state.taken.interrupted.
        Read-only review/babysit finishes & posts without advancing.
    end note
    Held --> FactoryOwned: release (explicit or worktree clean+pushed for idle window)
    note right of FactoryOwned
        On release:
        - Head moved while looping -> reset loop cap & force review
        - Same head + interrupted write -> restart interrupted job
        - Otherwise -> resume via onRelease / onTick
    end note
```

### 6. A Job That Cannot Start (all workflows)

A job cannot start when its thread cannot be created, or when anything else in the executor's `start` throws. The runner reports that as `node_failed` with `atStart`, and the pure code decides the rest.

```mermaid
flowchart TD
    ADD["PR added / tick / drag / factory start / factory fix"] --> BS{"beforeStart:<br/>bb project has a checkout?"}
    BS -- "no (hasProject = false)" --> NP["needs_you / human_review<br/>reason: no bb project has a checkout of owner/repo<br/>notify once, no job tried"]
    NP -- "tick with hasProject = true" --> RES["carries on by itself:<br/>review_gate (loops) · babysit (babysit_only)"]
    BS -- "yes" --> START["start_node -> executor.start"]
    START -- "threw: node_failed { atStart }" --> AB["stop_node: executor.onAbort closes its record<br/>(ai_rounds / fix_runs row -> failed, with the error)"]
    AB -- "perf turn" --> AR["after_review (the round has posted)<br/>notify once"]
    AB -- "other foreground node" --> NY["needs_you / human_review<br/>reason: could not start JOB: error<br/>notify once"]
    AB -- "background CI node" --> CI["column unchanged<br/>ci.outcome = needs_human, ci.note = reason<br/>ci_ping once"]
    NY -- "factory start / drag into Review or Fix and check / factory fix" --> START
```

- **A fix for a person's review is read again**: a `fix_publish` whose trigger is `human` goes to `review_gate` for one delta round even when the loop is settled, so the person does not re-read code no AI round saw (factory-learn 2026-12-21: 17 of 30 reviewer comments were on such heads). The fix for that round's findings is settled and gets no further round.
- **Babysit passes are bounded by what changed**: a new head or a change in the failing checks starts a pass. With neither, a `blocked` PR is looked at again after six hours and a `needs_human` one after a day. The babysitter starts a new thread on the first pass at each head.
- **Nits are raised once**: only a whole-PR round (round 1 and the fresh-eyes pass) posts NITs; `postedInRound()` drops them from a targeted round, and the round prompt says so. On 28 merged PRs, 130 of 151 rounds after round 1 found nothing above a nit, and 233 of 460 NITs came from those rounds. The default round cap is 2 (one round, one round that reads the fixes); the last round of a loop still hands a new finding to the author's agent, and that fix is settled.
- **Settled loops push without a round**: once the PR was ready or the round cap is spent (`isSettled()`), a fix the commit check passed goes from `fix_done` to `convergence_gate` with `reviewedHead` at the pushed head, not to `review_gate`; a deslop still gets its round. Spent rounds no longer stop the agent answering bot threads; `settle_runs` (fix pushes without a round, reset when a round starts) bounds a bot that comments on every push. The fix agent decides choices that are cheap to undo (FIX, reason "Decided: ...", reply "Reply here to change it") and asks only for public API, wire or storage formats, security, data loss, or a person reviewer who disagrees.
- **The check converges instead of starting over**: the first `fix_check` is a fresh adversarial review. After `fix_revise` (which may fix, drop, or dispute a rejection with evidence in its summary), the same checker thread gets the `check@recheck` prompt: `git range-diff` against the head it read, its own rejections, and the agent's answer, so it settles what it raised and reads only changed commits. The card stops only on an objection the checker marks `repeat` (a real disagreement) or after `MAX_CHECKS`. The PR description is out of the check's scope because `fix_publish` corrects it after the push.
- **One hook for the record**: a start failure emits the same `stop_node` effect as any stopped node, so `onAbort` closes what the executor opened (`review`: the `ai_rounds` row; `perf`: the round's perf state; `fix_work`, `fix_revise`, `fix_publish`, `fix_check`, `ci_sync`: the `fix_runs` row; `ci_babysit` opens none), the thread slot is freed, and the review queue moves on. Nothing shows as running with no thread behind it.
- **Where the card goes** (`startFailed()` in `workflows.ts`, through `WorkflowDef.onStartFailed`): the needs-you node of the workflow, `needs_you` in `author_loop` and `babysit_only`, `human_review` in `review_loop`. A job that started and then failed keeps its node's own `onFail`.
- **The perf turn carries on**: its round has already posted, so a perf turn that cannot start takes the node's `onFail` edge to `after_review` (the head counts as reviewed, the findings reach the author's agent) and adds one notify. The commit check does not carry on: its fix run is closed, the commits stay local, and the card goes to the needs-you node.
- **No retry on a tick**: the card rests with the reason until you restart the job by hand, the head moves, or a person reviews. A manual restart clears the reason and tries again. A push after a round 1 that could not start is reviewed once it settles; a card you parked by hand before any round finished is still left alone.
- **No bb project** (`PrSnapshot.hasProject`, from `reviews.project_id`): no thread can start on a PR that runs from Review Desk's private clone, so none is tried. `WorkflowDef.beforeStart` is asked before every agent node, the entry of each workflow checks it when the PR is added, and each `onTick` checks it first, so a card already on the board stops on its next tick. While it is stopped, ticks start nothing, CI care included.
- **A project added later**: every sync looks for a project with a checkout of the repository (`rehome()` in `server.ts`, one projects list per board refresh) and ticks the factory. The move drops the thread environments and the cached branch worktree, and `repo_prepare` fetches when the new checkout lacks the commit or the base ref, so a first sync that failed is made good by the next refresh. The tick sees `hasProject`, clears the reason, and carries on where the card would have started: the review round in the loops (`resumeLoop()`), Babysit and its CI check in `babysit_only`.
- **Not in the PR description**: both reasons are about your machine (`isLocalReason()`), so the Waiting-on-the-author section leaves them out, as the stop reason and as the CI item.

---

## How to Extend the Graph

### Add a new workflow mode (as `babysit_only` does)

Compose a new `WorkflowDef` in `factory/workflows.ts` from `fixSubgraphNodes` + `ciBabysitNodes` (without `reviewNodes`), add it to `WORKFLOWS`, and transition into it via `{ switchWorkflow: "babysit_only" }`. Zero engine, DB, or runner changes required.

### Slot in a parallel `fork` / `join` (e.g. multi-model review)

Replace any single `agent` edge in `factory/workflows.ts` with a `fork` node pointing to a `join` node:

```ts
review_fork: {
  kind: "fork",
  id: "review_fork",
  column: "ai_review",
  mode: "all", // or "any" to cancel slower branches on first completion
  branches: (ctx) => [
    { id: "claude", node: "review_claude", params: ctx.params },
    { id: "codex",  node: "review_codex",  params: ctx.params },
  ],
  join: "join_reviews",
},
```

Assign distinct `slot` names (`"reviewer:claude"`, `"reviewer:codex"`). `factory_threads` tracks both automatically, and `join_reviews.next(results, ctx)` receives every `BranchOutcome` (`{ ok: true, output }` or `{ ok: false, error }`).

### Add a new pluggable node executor

1. Create `factory/nodes/<name>.ts` exporting a `NodeExecutor` (`{ fence, start, complete, onAbort? }`).
2. Register it in `factory/nodes/index.ts`.
3. Reference its key via `executor: "<name>"` in `factory/workflows.ts`.

---

## Storage & Testing

- **SQLite tables** (`factory/store.ts`): `factory_runs` (serialized `FactoryRunState` per PR) and `factory_threads` (unified `(review_id, slot)` thread registry). Domain history stays in `ai_rounds`, `ai_findings`, `fix_runs`, and `learn_jobs`.
- **Verification**:
  ```sh
  npm test            # Node 24 native test runner (factory/__tests__/*.test.ts, ~250ms)
  npm run typecheck   # tsc --noEmit
  bb plugin build .   # bundles server.js, app.js, host.js
  ```
