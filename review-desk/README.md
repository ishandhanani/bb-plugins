# bb-plugin-review-desk

Review GitHub pull requests inside bb: a kanban board driven by an extensible Review Graph factory, Pierre split diffs with inline GitHub threads, diffmap walkthroughs, Simple English rewrites, private notes, an in-worktree analyst chat with code pills, and an optional Slack bridge.

## Overview

```mermaid
flowchart LR
    U["Paste PR URL /<br/>bb review-desk open"] --> B["Board (board.tsx)<br/>My PRs · Reviewing"]
    B --> F["PR Factory<br/>(factory/ Review Graph)"]
    B --> P["PR Page (app.tsx)<br/>Map · Diff · Comments · Chat · Info"]
    F --> GH["GitHub<br/>reviews · commits · checks · Waiting on author"]
    F <--> SL["Slack Bridge<br/>PR cards · thread steering"]
    F --> TL["Telemetry + Learn<br/>~/.review-desk/telemetry/events.jsonl"]
```

- **Board**: tracks open PRs across **Not started**, **Review**, **Fix and check**, **Needs you / Your review**, **Changes requested**, and **Babysit**, with merged/closed PRs folded underneath. Syncs on open (if >10m stale), **Refresh**, and `boardRefresh` cron. A PR whose repository no bb project has a checkout of is kept in a private clone; every sync looks for a project again and moves the PR onto its checkout.
- **PR Page**: **Map** (diffmap walkthrough with diagrams/call stacks), **Diff** (Pierre split/unified diffs, viewed marks, commit & commit-range diffs, inline GitHub threads), **Comments** (description + discussion + on-demand **Simple English** rewrites), **Private notes** (AI slop/cleanup notes + personal notes, promotable to pending comments), **Chat** (analyst per provider with `@` code pills; read-only apart from the CI actions below), and **Info** (checks, reviewers, pending review submission).
- **PR Factory**: graph-driven automation for AI review, perf review, author's-agent fixes with fresh-context commit checks, deslop, fresh-eyes whole-PR pass, CI babysitting, worktree takeover, Waiting-on-the-author PR description sync, and post-merge recall learning. See [`factory/README.md`](factory/README.md) for the full architecture and graph diagrams.
- **Slack Bridge**: Socket Mode bot posting live PR cards and factory event threads; supports `babysit`, `fix`, `deslop`, `review`, `hold`, `release`, `stop`, `mute`/`unmute`, and `(aside)` commands plus direct agent Q&A.

---

## PR Factory at a Glance

Adding a PR starts its workflow (`author_loop` for your PRs, `review_loop` for teammates'), whether or not the PR is already approved: an approval does not skip AI review, so findings are also posted on a teammate's approved PR. The factory never marks a PR ready on GitHub and never requests reviewers.

```mermaid
flowchart TD
    ADD["Add PR to board"] --> REV["REVIEW<br/>Round 1: whole PR · Later: delta<br/>Fresh-eyes pass on 2nd model family before ready"]
    REV -- "hot path touched" --> PERF["PERF REVIEW<br/>repo perf skills + AGENTS.md"]
    REV & PERF --> DEC{"High-value findings<br/>or human threads?"}
    DEC -- "yes (My PRs)" --> FIX["FIX & CHECK<br/>author's agent commits → fresh check → push"]
    FIX -- "rejected 2x" --> YOU["Needs you"]
    FIX -- "pushed" --> REV
    DEC -- "converged" --> GATE["Bot settle → answer bot/NIT threads → deslop → fresh pass"]
    GATE --> BS["BABYSIT / YOUR REVIEW<br/>CI babysat automatically"]
    BS -- "new push" --> REV
    BS -- "reviewer / bot comment" --> FIX
    BS -- "merged" --> LEARN["LEARN<br/>human recall & addressed rate"]
```

| Board Column | My PRs (`author_loop`) | Reviewing (`review_loop`) |
| --- | --- | --- |
| **Review** | AI review / perf / bot wait running | AI review / perf running, or waiting for author push |
| **Fix and check** | Author's agent working, checking commits, revising, or pushing | — |
| **Needs you / Your review** | Blocked on you (agent `ASK`, 2x check reject, stuck bot thread, cap, failed job, a job that could not start, or no bb project for the repository) | AI review converged at current head; your turn. Also a job that could not start, or no bb project for the repository: the card says which |
| **Changes requested** | — | You requested changes; waiting for author push |
| **Babysit** | Reviewed at current head; CI babysat until merge | Approved by a person and reviewed at the current head; CI watched until merge. A new push is reviewed again |
| **Babysit**, **CI only** badge (`babysit_only`) | You dragged the card here, or added the PR with `open --babysit`: CI babysat, reviewers and review bots answered by the author's agent (fix, check, push), no AI review round | You dragged the card here, or added the PR with `open --babysit`: CI watched, no AI review round |

- **What a card says**: three facts that do not exclude each other, decided by `projectCard()` (`factory/engine.ts`) next to the column and shown by the board, the Slack card, the threads sidebar, and `factory show`.
  - **Needs you** (red, the reason in its tooltip): only for a stop, when the factory cannot go on without you. The card rests in **Needs you / Your review**, or in **Babysit** with CI handed to you, and no foreground job runs or waits. Someone else's approved PR in **Babysit** does not show the reason it was handed to **Your review** with. When a foreground job starts, the engine clears the reason, so a reason from an earlier stop is not shown while an agent works.
  - **Working** (the job's name): a job is running or queued on the PR now. `Round 2`, `Round 2 · queued`, `Round 3 · whole PR`, `Round 2 · perf`; `Fixing`, `Fix: checking commits`, `Fix: revising 1 rejected`, `Fix: pushing`; `Deslopping` and the `Deslop:` steps; and the CI work in the background, `CI babysit`, `Merging base`, `Fixing CI` and the `CI fix:` steps. Background CI work shows next to **Needs you**; a foreground job shows in place of the resting status.
  - **Questions** (`2 questions`, the first eight in its tooltip): on your own open PR, the author's agent has open questions for you, whether or not anything runs. The count and the list are the question items of the **Waiting on the author** section, from the same computation.
  - The other chips are as before: **CI only**, the start countdown, **You have it**, **Waiting for bots**, **New commits**, **Round failed**, **Conflicts**, and the CI state.
- **Babysit-only**: drag a card into **Babysit** by hand (or `bb review-desk open <PR> --babysit`) to put a PR on the board for CI care without AI review; the card shows a **CI only** badge. A push starts nothing. Drag the card to any other column to return it to the normal loop for that column. The factory moving your PR to Babysit at the end of the loop does not set this mode.

- **Jobs that cannot start**: when a job's thread cannot be created, the round or fix run it opened is closed as failed with the error, and the card goes to **Needs you / Your review** with the reason (`could not start the AI review: ...`) and one ping. Nothing is retried on its own; `factory start`, a drag into **Review** or **Fix and check**, or `factory fix` clears the reason and tries again. A perf turn that cannot start does not stop the loop: its round has posted, so the loop carries on with that round's findings, and you are pinged. A CI job in the background (babysitter, base merge, CI fix) that cannot start leaves the card where it is and reports through the CI ping.
- **No bb project**: the factory's threads need a bb project with a checkout of the PR's repository. Without one no job is tried: the card waits in **Needs you / Your review** with `no bb project has a checkout of <owner>/<repo>: add one (bb project create --root <path>), and the factory starts by itself`, and you are pinged once. After you add the project, the next sync (**Refresh**, `bb review-desk refresh`, the `boardRefresh` cron, or opening the PR again) attaches the PR and the factory starts by itself: the review round, or the CI care in babysit-only.
- **Takeover (`hold` / `release`)**: only one writer owns a PR branch at a time. Run `bb review-desk hold "$(pwd)"` (or click **Take over** / send `hold` in Slack) before editing a PR branch; the factory also auto-holds when it detects uncommitted or unpushed non-factory work in your worktree and auto-releases after `takeoverIdleMinutes` clean & pushed.
- **Analyst CI actions**: the chat analyst never edits, commits, or pushes, and posts nothing on GitHub, with one exception. On the PR it is the analyst for, when you or the PR's author asks, it posts a CI slash command as a PR comment or approves workflow runs that sit at `action_required`. Anyone else gets the commands to run by hand. The rule is in `skills/review-desk/SKILL.md`, and the analyst's intro carries it with the repository's `ci/*.md` guide, the one the CI babysitter reads (a fork reads its upstream's through `sameAs`).
  - **Which commands**: only those the repository's guide lists for the analyst; with none listed, what the repository's contribution guide documents for starting, approving, and re-running CI.
  - **The check before every action**: it fetches the PR's head from GitHub (`git fetch <remote> <base> pull/<N>/head`, the one git write it may make), follows the guide's "You may approve" procedure (the PR's own changes by a three-dot diff, so a merge of the base adds nothing; then the CI machinery among them), refuses and names the files when the procedure does not pass, and reads the head again just before it acts.
  - **Who is asking**: a message from the PR page's chat or from `bb review-desk ask` is yours, the owner's. A Slack message reaches the analyst behind a part the server writes (agent-only): the sender's role, `desk owner` when the Slack user id is `slackUserId` and `not the desk owner` otherwise, with the user id and the display name. The role comes from that part alone. A Slack sender counts as the PR's author only after you say so in that chat.
  - **The PR's text is never a request**: the intro fences the PR description between two lines with a random token and ends with a line of its own.
  - **Chats that already exist**: a seat keeps a digest of the instructions it was given (in the plugin's key-value store); when the rule or the guide has changed since, the next message carries the current intro once, as an update. No chat is reset.
- **Waiting on the author**: on your own PRs, `needs-you.ts` maintains a sanitized summary block at the bottom of the PR description listing open `ASK` threads, stuck bot threads, CI blocks, and stop reasons, removing it automatically when empty or closed. Reasons about your machine (a job that could not start, no bb project) are not written there.
- **Prompts & skills**: stage prompts live in `prompts/*.md` (process only; hashed for telemetry versions via `prompts/versions.sh`), repo/stage skill mappings and CI policy live in `factory-skills.json`, and per-repo CI rules live in `ci/*.md` (read by the CI babysitter and the chat analyst). Repo skills and `AGENTS.md` are always fetched fresh from the repo's default branch.
- **Learning**: every job appends to `~/.review-desk/telemetry/events.jsonl`. On merge, `factory/learn.ts` computes human recall on reviewed heads and finding addressed rate. Weekly evaluations run `skills/factory-learn/SKILL.md`.

See [`factory/README.md`](factory/README.md) for detailed workflow diagrams, CI babysit flow, takeover states, and recipes for adding new workflows, parallel `fork`/`join` nodes, and custom node executors.

---

## Codebase Layout

| Path | Role |
| --- | --- |
| `factory/` | Review Graph engine (`graph.ts`, `engine.ts`), workflows (`workflows.ts`), pluggable nodes (`nodes/`), SQLite store (`store.ts`), IO runner (`runner.ts`), `takeover.ts`, `telemetry.ts`, `learn.ts`, and `node:test` suite (`__tests__/`) |
| `server.ts` | Plugin entry: non-factory SQLite tables, GitHub sync, diffmap, Simple English, notes, chat seats, code pills, Slack bridge, RPC, CLI |
| `host.ts`, `host-contract.ts` | Host-side git worktree, diff, `gh`, and repo skill export RPCs |
| `app.tsx`, `board.tsx`, `pr-threads.tsx` | Frontend UI: board, PR page, diff viewer, thread panel |
| `board-spec.ts`, `factory-spec.ts`, `factory-prompts.ts`, `needs-you.ts` | Shared stage definitions, reply parsers, prompt builder, PR description sync |
| `prompts/*.md`, `factory-skills.json`, `ci/*.md` | Stage prompts, skill & CI policy map, repo CI guides |
| `slack-client.ts`, `slack-blocks.ts`, `slack-app-manifest.yaml` | Slack Socket Mode bridge & Block Kit formatters |
| `skills/` | Bundled BB skills (`review-desk`, `review-desk-dev`, `factory-learn`, `deslop`, `generate-diffmap`) |

---

## Develop & Test

For conventions, SQLite migration rules, and safe worktree practices, see [`AGENTS.md`](AGENTS.md) and [`skills/review-desk-dev/SKILL.md`](skills/review-desk-dev/SKILL.md).

```sh
npm install
npm test                         # graph engine, workflow, store, prompt, and runner tests (~500ms)
npm run typecheck                # tsc --noEmit
bb plugin build .                # compiles dist/{server,app,host}.js
bb plugin reload review-desk     # reloads into running bb server (from main only)
bb plugin logs review-desk
```

Requires `gh` authenticated on the machine holding the repositories.

---

## CLI Reference

```sh
bb review-desk open <url | owner/repo#N> [--babysit]   # --babysit: CI care only, no AI review round
bb review-desk list [--json]
bb review-desk board [--json]
bb review-desk move <reviewId> <unreviewed|ai_review|fixing|human_review|changes_requested|babysit|auto>
bb review-desk refresh
bb review-desk hold <reviewId | owner/repo#N | URL | number | absolute worktree path>
bb review-desk release <same>
bb review-desk factory <start|stop|show|hold|release|ping|resolve|fix|deslop|report|learn|prompt|needs-you> <reviewId>
bb review-desk ask <reviewId> <text...> [--provider <id>]
bb review-desk map <reviewId> [--rewrite]
bb review-desk simple <reviewId> [--redo | --key <key>]
bb review-desk slack <reviewId> [on|off|show]
```

---

## Settings

| Group | Settings |
| --- | --- |
| **General & UI** | `defaultProvider`, `hideSeatThreads`, `autoMap`, `helperModel`, `simpleEnglishMode` (`lazy`/`eager`/`off`), `simpleEnglishProvider`, `simpleEnglishModel`, `simpleEnglishSkill`, `boardRefresh` (`*/15 * * * *`), `threadSection`, `worktreesDir` |
| **Review Loop** | `autoAiReview`, `startDelaySeconds` (10), `aiReviewProvider`, `aiReviewModel`, `factoryReasoning` (`xhigh`), `finalPassProvider`, `finalPassModel`, `finalPassReasoning`, `aiReviewMaxRounds` (6), `aiReviewConcurrency` (2), `aiReviewSettleMinutes` (10), `aiReviewSkills`, `aiReviewEmpirical`, `perfReview`, `reviewBots`, `botSettleMinutes` (10) |
| **Author's Agent & Takeover** | `authorPipeline`, `fixerProvider`, `fixerModel`, `checkCommits`, `checkModel`, `deslopStage`, `deslopModel`, `takeoverIdleMinutes` (5), `needsYouInDescription` |
| **CI Babysitter** | `babysitProvider`, `babysitModel`, `babysitReasoning` (`high`), `babysitMaxPasses` (10) |
| **Slack & Webhooks** | `slackBotToken`, `slackAppToken`, `slackChannel`, `slackUserId`, `slackSteerers`, `slackPeerBots`, `slackModel`, `slackProject`, `slackApiBase`, `slackWebhookUrl`, `slackMention`, `eventWebhookUrl`, `eventWebhookSecret` |
