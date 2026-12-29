// Built-in PR factory workflows composed from reusable Review Graph nodes.
// Preserves exact current factory behavior while keeping every transition,
// budget reset, gate, and CI babysit rule declarative and swappable.
import type { BoardStage } from "../board-spec.ts";
import { NO_PROJECT_WHY, NO_START_WHY, hasRunningBackground, isFactoryHead, isPersonPush, reviewedAtHead, isLocalReason } from "./engine.ts";

export { isLocalReason };
import {
  m,
  type AgentNodeDef,
  type EdgeResult,
  type EvalContext,
  type FactoryConfig,
  type FactoryRunState,
  type NodeDef,
  type NodeSideEffect,
  type PrSnapshot,
  type StateMutation,
  type TakeoverState,
  type WorkflowDef,
} from "./graph.ts";

// -- Typed node outputs -------------------------------------------------------

export interface ReviewNodeOutput {
  round: number;
  kind: "full" | "delta";
  headSha: string;
  baseSha: string;
  high: number;
  newHigh: number;
  perfNeeded: boolean;
  perfWhy: string | null;
}

export interface PerfNodeOutput {
  round: number;
  kind: "full" | "delta";
  headSha: string;
  totalHigh: number;
  newHigh: number;
}

export interface FixWorkOutput {
  run: number;
  kind: "fix" | "deslop" | "ci_fix";
  trigger: string;
  headBefore: string;
  headAfter: string | null;
  localCommits: { sha: string; title: string }[];
  pushed: boolean;
  summary: string;
  asks: number;
  itemLines: string[];
}

export interface CheckNodeOutput {
  rejected: { commit: string; reason: string; repeat?: boolean }[];
  worktree: string;
  /** The last commit the check read; the recheck diffs against it. */
  head?: string;
}

/** Checks per fix run. Each recheck reads only what changed, so the cap is a backstop; a repeated objection stops sooner. */
export const MAX_CHECKS = 4;

export interface FixPublishOutput {
  run: number;
  kind: "fix" | "deslop" | "ci_fix";
  trigger: string;
  headBefore: string;
  headAfter: string;
  moved: boolean;
  summary: string;
  asks: number;
  itemLines: string[];
}

export interface SyncNodeOutput {
  run: number;
  reason: string;
  headBefore: string;
  headAfter: string;
  moved: boolean;
  summary: string;
  asks: number;
  resolvedLines: string[];
  askReasons: string[];
}

export interface BabysitNodeOutput {
  outcome: "rerun" | "merge_base" | "fix" | "waiting" | "blocked" | "needs_human" | "ok";
  cause: string;
  detail: string;
  jobs: string[];
  expected: string[];
  fixedBy: number[];
  mergedFixPr: number | null;
}

// -- Pure domain predicates ---------------------------------------------------

/** The workflow of a PR you put on the board for CI care only: a drag into Babysit by hand, or `open --babysit`. */
export const BABYSIT_ONLY = "babysit_only";

export function isBabysitOnly(state: Pick<FactoryRunState, "workflowId">): boolean {
  return state.workflowId === BABYSIT_ONLY;
}

/** Counter: runs of the author's agent on review-bot threads in a row in babysit-only, where no round cap bounds them. */
const BOT_RUNS = "bot_runs";
const LOOP_SYNCS = "loop_sync";
const MAX_LOOP_SYNCS = 2;
const BLOCKED_RECHECK_MS = 6 * 3_600_000;
const NEEDS_HUMAN_RECHECK_MS = 24 * 3_600_000;
/** Counter: fixes pushed without an AI round since the last round started; bounds a bot that answers every push. */
const SETTLE_RUNS = "settle_runs";

/**
 * The review loop is settled once the PR was ready or the round cap is spent. From then on a fix the commit check passed
 * is pushed without another AI round: the check reviewed it, and a round would only re-read it or hit the cap.
 */
export function isSettled(state: Pick<FactoryRunState, "flags" | "counters">, config: Pick<FactoryConfig, "maxRounds">): boolean {
  return state.flags.wasReady === true || (state.counters.review_loop ?? 0) >= config.maxRounds;
}

/**
 * Why a fix or deslop asked for by hand is refused, or null when it may start. The author's agent runs on your own PRs
 * only; someone else's PR has no fix_work to jump to in its loop, and babysit-only must not offer one.
 */
export function manualFixRefusal(pr: Pick<PrSnapshot, "mine">): string | null {
  return pr.mine ? null : `unknown node "fix_work" in workflow "${defaultWorkflowId(false)}"`;
}

/** The card rests in Babysit: the factory or you put it there, or a person approved someone else's PR and the factory has reviewed its current head. */
export function sitsInBabysit(state: FactoryRunState, pr: Pick<PrSnapshot, "githubStage" | "mine" | "headSha">): boolean {
  return state.currentNode === "babysit" || (!pr.mine && pr.githubStage === "babysit" && reviewedAtHead(state, pr));
}

export function needsFullLook(pr: Pick<PrSnapshot, "fullRoundCount" | "lastFullRoundHead" | "headSha">): boolean {
  return pr.fullRoundCount < 2 && pr.lastFullRoundHead !== pr.headSha;
}

export function botsWaitUntil(ctx: EvalContext): number | null {
  const settle = ctx.config.botSettleMs;
  if (settle <= 0) return null;
  const age = ctx.now - (ctx.state.headSeenAt ?? 0);
  if (age < settle) return (ctx.state.headSeenAt ?? ctx.now) + settle;
  if (ctx.pr.botCheckRunning && age < 3 * settle) return ctx.now + Math.min(settle, 5 * 60_000);
  return null;
}

export function sameCause(a: string, b: string): boolean {
  const words = (t: string) => new Set(t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  const x = words(a);
  const y = words(b);
  if (x.size === 0 || y.size === 0) return a === b;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / Math.min(x.size, y.size) >= 0.6;
}

function activeFailingChecks(state: FactoryRunState, pr: PrSnapshot): { name: string; url: string | null }[] {
  const skip = new Set(state.ci.expectedHead === pr.headSha ? state.ci.expectedNames : []);
  return pr.failingChecks.filter((c) => !skip.has(c.name));
}

function hasAnyFixRunning(state: FactoryRunState): boolean {
  return Object.values(state.active).some(
    (r) =>
      r.nodeId === "fix_work" ||
      r.nodeId === "fix_check" ||
      r.nodeId === "fix_revise" ||
      r.nodeId === "fix_publish" ||
      r.nodeId === "ci_fix_work" ||
      r.nodeId === "ci_fix_check" ||
      r.nodeId === "ci_fix_revise" ||
      r.nodeId === "ci_fix_publish" ||
      r.nodeId === "ci_sync" ||
      r.nodeId === "loop_sync",
  );
}

/** Review bots opened threads that are not answered yet, and have been quiet for the settle time. */
function botThreadsSettled(ctx: EvalContext): boolean {
  const { pr, config, now } = ctx;
  return pr.unansweredBotThreads > 0 && pr.newestUnansweredBotAt !== null && now - pr.newestUnansweredBotAt >= config.botSettleMs;
}

function needsReviewFromIdle(ctx: EvalContext): boolean {
  const { state, pr, config, now } = ctx;
  // With no head reviewed yet, only a card that stopped at a known head (failed start or loop sync) has a head to compare: a push after it is reviewed.
  const seen =
    state.reviewedHead ??
    (state.needsYou !== null && typeof state.flags.stoppedHead === "string"
      ? state.flags.stoppedHead
      : state.needsYou?.startsWith(NO_START_WHY)
        ? pr.lastRound?.headSha ?? null
        : null);
  if (seen === null || seen === pr.headSha) return false;
  const waiting = pr.mine
    ? state.currentNode === "babysit" || state.currentNode === "needs_you"
    : state.currentNode === "human_review" || state.currentNode === "changes_requested";
  if (!waiting || hasAnyFixRunning(state)) return false;
  const loops = state.counters.review_loop ?? 0;
  if ((loops >= config.maxRounds && !isPersonPush(state, pr)) || pr.lastRound?.headSha === pr.headSha) return false;
  return now - (state.headSeenAt ?? 0) >= config.settleMs;
}

// -- A job that cannot start --------------------------------------------------

/** Flag: the card is stopped because no bb project has a checkout of the PR's repository. */
const NO_PROJECT = "noProject";

/** The resting node that hands the card to you: Needs you on your own PR and in babysit-only, Your review on someone else's. */
function needsYouNode(state: Pick<FactoryRunState, "workflowId">): string {
  return state.workflowId === "review_loop" ? "human_review" : "needs_you";
}

export function noProjectReason(pr: Pick<PrSnapshot, "owner" | "repo">): string {
  return `${NO_PROJECT_WHY} ${pr.owner}/${pr.repo}: add one (bb project create --root <path>), and the factory starts by itself`;
}

/**
 * No agent thread can start on a PR with no bb project, so none is tried: the card rests at the needs-you node with the
 * reason, and you are told once. Null when the PR has a project.
 */
function stopForNoProject(ctx: EvalContext): EdgeResult | null {
  const { pr, state } = ctx;
  if (pr.hasProject) return null;
  const why = noProjectReason(pr);
  return {
    to: needsYouNode(state),
    mutations: [m.needsYou(why), m.setFlag(NO_PROJECT, true)],
    effects: state.flags[NO_PROJECT] === true ? [] : [{ type: "notify", event: "needs_you", why }],
  };
}

/**
 * The project fact, first on every tick. Without a project the card stops (once) and nothing else on the tick runs. When
 * a card stopped that way has a project, it carries on at `resume`. Undefined: the tick goes on as usual.
 */
function projectTick(ctx: EvalContext, resume: (ctx: EvalContext) => EdgeResult): EdgeResult | null | undefined {
  const stopped = ctx.state.flags[NO_PROJECT] === true;
  if (!ctx.pr.hasProject) return stopped ? null : stopForNoProject(ctx);
  if (!stopped) return undefined;
  // A job that already runs (one asked for by hand, or restarted on release) is left alone.
  if (Object.values(ctx.state.active).some((r) => !r.background)) return { stop: true, mutations: [m.setFlag(NO_PROJECT, false)] };
  const edge = resume(ctx);
  return { ...edge, mutations: [m.needsYou(null), m.setFlag(NO_PROJECT, false), ...(edge.mutations ?? [])] };
}

/** Where a review loop carries on: the round that never ran, or what follows the round that posted at this head. */
function resumeLoop(ctx: EvalContext): EdgeResult {
  const { pr, state } = ctx;
  const last = pr.lastRound;
  if (last === null || last.headSha !== pr.headSha) return { to: "review_gate" };
  // A round at this head that did not post (it could not start) runs now.
  if (last.status !== "posted") return { to: "review_gate", force: true };
  if (state.reviewedHead !== last.headSha) {
    return { to: "after_review", params: { round: last.round, kind: last.kind, headSha: last.headSha, high: last.highValue ?? 0, newHigh: 0 } };
  }
  return { to: "convergence_gate", params: { why: "AI review is done at this head" } };
}

/** What a node's job is called in the reason shown when it could not start. */
function jobName(node: AgentNodeDef, pr: Pick<PrSnapshot, "baseRef">): string {
  if (node.id === "review") return "the AI review";
  if (node.id === "perf") return "the performance review";
  if (node.id === "ci_babysit") return "the CI babysitter";
  if (node.id === "ci_sync" || node.id === "loop_sync") return `the merge of ${pr.baseRef}`;
  if (node.id.endsWith("_check")) return "the check of the agent's commits";
  return node.id.startsWith("ci_fix_") ? "the agent's CI fix" : "the author's agent";
}

/**
 * An agent node whose thread could not start. In the foreground the card goes to the needs-you node with what could not
 * start and why, and you are told. A background CI node leaves the column alone: the CI state is handed to you with the
 * reason and one CI ping, as for any CI failure the factory cannot settle. Neither is tried again until something changes.
 * The perf turn is the exception: its round has posted, so the loop carries on from that round.
 */
function startFailed(node: AgentNodeDef, error: string, ctx: EvalContext): EdgeResult {
  const { pr, state, now } = ctx;
  const why = `${NO_START_WHY} ${jobName(node, pr)}: ${error.slice(0, 300)}`;
  // The perf turn is an extra on a round that has posted: the loop carries on with that round, as when the turn fails, and you are told.
  if (node.id === "perf") {
    const edge = node.onFail(error, ctx);
    return { ...edge, effects: [...(edge.effects ?? []), { type: "notify", event: "needs_you", why: `${why}; the loop carried on with the round's own findings` }] };
  }
  if (node.background === true) {
    // CI state of an older head does not carry over to this one.
    const fresh = state.ci.head !== pr.headSha;
    return {
      stop: true,
      mutations: [
        m.patchCi({ ...(fresh ? { head: pr.headSha, key: null, passes: 0 } : {}), outcome: "needs_human", cause: "", fixedBy: [], note: why, checkedAt: now, passedAt: now }),
        ...(sitsInBabysit(state, pr) ? [m.needsYou(why)] : []),
      ],
      effects: [{ type: "ci_ping", key: why.slice(0, 120), why }],
    };
  }
  return { to: needsYouNode(state), mutations: [m.needsYou(why)], effects: [{ type: "notify", event: "needs_you", why }] };
}

/** Pure CI babysit tick evaluated whenever a PR rests in a CI-watched state. */
function ciTickDecision(ctx: EvalContext): EdgeResult | null {
  const { state, pr, config, now } = ctx;
  if (config.authorPipeline && !pr.loginKnown) return null;
  if (hasAnyFixRunning(state)) return null;

  const inBabysit = sitsInBabysit(state, pr);
  const failing = activeFailingChecks(state, pr);
  const fresh = state.ci.head !== pr.headSha;
  const passes = fresh ? 0 : state.ci.passes;
  const outcome = fresh ? null : state.ci.outcome;

  if (!pr.conflicting && failing.length === 0) {
    const stale = fresh || state.ci.key !== null || state.ci.cause !== "";
    const clearNeeds = inBabysit && state.needsYou !== null;
    if (!stale && !clearNeeds) return null;
    const mutations: StateMutation[] = [];
    if (stale) {
      mutations.push(m.patchCi({ head: pr.headSha, key: null, passes, outcome: null, ...(state.ci.cause !== "" ? { cause: "", fixedBy: [], note: "" } : {}) }));
    }
    if (clearNeeds) mutations.push(m.needsYou(null));
    return { stop: true, mutations };
  }

  // Merge base automatically on conflicts when allowed (once per head).
  if (pr.conflicting && pr.canAct && !pr.triedSyncAtHead) {
    return { to: "ci_sync", background: true, params: { trigger: `sync:the branch conflicts with ${pr.baseRef}` } };
  }

  // Blocked on base branch: if a known fix PR has merged, pull base in or ping.
  if (!fresh && outcome === "blocked" && state.ci.fixedBy.length > 0 && now - state.ci.checkedAt >= 10 * 60_000) {
    const checkMut = m.patchCi({ checkedAt: now });
    if (pr.mergedFixPr !== null) {
      if (pr.canAct && !pr.triedSyncAtHead) {
        return {
          to: "ci_sync",
          background: true,
          mutations: [checkMut],
          params: { trigger: `sync:#${pr.mergedFixPr}, which fixes ${state.ci.cause || "the CI failure"}, has merged` },
        };
      }
      return {
        stop: true,
        mutations: [checkMut],
        effects: [{ type: "ci_ping", key: `merged fix #${pr.mergedFixPr}`, why: `#${pr.mergedFixPr}, which fixes ${state.ci.cause || "the CI failure"}, has merged; ${pr.baseRef} needs merging into this PR's branch` }],
      };
    }
    return { stop: true, mutations: [checkMut] };
  }

  if (hasRunningBackground(state, ["ci_babysit"])) return null;

  const key = `${pr.conflicting ? "conflict|" : ""}${failing.map((c) => c.name).sort().join("|")}#${failing.length}`;
  const waited = outcome === "waiting" && pr.pendingChecks === 0;
  // A base branch can be fixed by someone else, so a blocked PR is looked at again every six hours. What was handed to you
  // is looked at again once a day: a new head or a change in the failing checks already starts a pass.
  const recheckAfter = outcome === "blocked" ? BLOCKED_RECHECK_MS : outcome === "needs_human" ? NEEDS_HUMAN_RECHECK_MS : null;
  const recheck = recheckAfter !== null && now - state.ci.passedAt >= recheckAfter;
  if (!fresh && key === state.ci.key && !waited && !recheck) return null;

  if (passes >= config.maxBabysitPasses) {
    if (outcome === "needs_human" || outcome === "blocked") return null;
    const why = `CI still failing after ${passes} babysit passes: ${failing.map((c) => c.name).slice(0, 8).join(", ")}`;
    return {
      stop: true,
      mutations: [
        m.patchCi({ head: pr.headSha, key, passes, outcome: "needs_human" }),
        ...(inBabysit ? [m.needsYou(why)] : []),
      ],
      effects: [{ type: "ci_ping", key: `still failing after ${passes} passes`, why }],
    };
  }

  return {
    to: "ci_babysit",
    background: true,
    mutations: [m.patchCi({ head: pr.headSha, key, passes: passes + 1, outcome: "running" })],
    params: { pass: passes + 1, failing, conflicting: pr.conflicting },
  };
}

// -- Reusable node builders ---------------------------------------------------

/** Shared review nodes: grace wait -> review_gate -> review -> [perf] -> after_review. */
function reviewNodes(opts: { conflictGate?: boolean } = {}): Record<string, NodeDef> {
  return {
    entry_router: {
      kind: "decision",
      id: "entry_router",
      decide: (ctx) => {
        const stopped = stopForNoProject(ctx);
        if (stopped !== null) return stopped;
        if (ctx.params.force === true || ctx.config.startDelayMs <= 0) return { to: "review_gate", force: ctx.params.force === true };
        return { to: "grace_wait" };
      },
    },

    grace_wait: {
      kind: "wait",
      id: "grace_wait",
      column: "ai_review",
      waitKind: "grace",
      until: (ctx) => ctx.now + ctx.config.startDelayMs,
      onReady: () => ({ to: "review_gate" }),
    },

    review_gate: {
      kind: "decision",
      id: "review_gate",
      decide: (ctx) => {
        const { pr, state, config, now } = ctx;
        const force = ctx.params.force === true;
        const last = pr.lastRound;
        if (!force && last !== null) {
          if (last.headSha === pr.headSha && state.flags.wantFull !== true) return { to: "review_idle" };
          if (last.headSha !== pr.headSha && now - (state.headSeenAt ?? 0) < config.settleMs) return { to: "review_idle" };
        }
        const mutations: StateMutation[] = [];
        let loops = state.counters.review_loop ?? 0;
        if (last !== null && last.headSha !== pr.headSha && loops > 0 && isPersonPush(state, pr)) {
          loops = 0;
          mutations.push(m.setCounter("review_loop", 0));
        }
        if ((state.counters[LOOP_SYNCS] ?? 0) > 0 && isPersonPush(state, pr) && (last === null || last.headSha !== pr.headSha)) {
          mutations.push(m.setCounter(LOOP_SYNCS, 0));
        }
        if (state.flags.stoppedHead != null) mutations.push(m.setFlag("stoppedHead", null));
        if (!force && loops >= config.maxRounds) {
          const why = `${loops} AI rounds without converging`;
          return {
            to: pr.mine ? "needs_you" : "human_review",
            mutations: [...mutations, m.needsYou(why)],
            effects: [{ type: "notify", event: "needs_you", why, slot: "reviewer" }],
          };
        }
        if (opts.conflictGate && pr.mine && pr.canAct && pr.conflicting) {
          return { to: "sync_gate", mutations, params: { returnTo: "review_gate", returnForce: force } };
        }
        const kind: "full" | "delta" = pr.postedRounds === 0 || state.flags.wantFull === true ? "full" : "delta";
        mutations.push(m.setFlag("wantFull", false), m.setCounter(SETTLE_RUNS, 0));
        // The whole-PR fresh pass runs at most once after round 1 and gets its own round budget.
        if (kind === "full" && pr.postedRounds > 0) mutations.push(m.setCounter("review_loop", 0));
        return {
          to: "review",
          mutations,
          params: { kind, round: pr.postedRounds + 1 },
        };
      },
    },

    review: {
      kind: "agent",
      id: "review",
      executor: "review",
      slot: (ctx) => (ctx.params.kind === "full" && Number(ctx.params.round ?? 1) > 1 ? "reviewer:fresh" : "reviewer"),
      column: "ai_review",
      concurrencyGroup: "review",
      onReload: "requeue",
      onDone: (raw, ctx) => {
        const out = raw as ReviewNodeOutput;
        if (ctx.config.perfReview && out.perfNeeded) {
          return {
            to: "perf",
            params: { round: out.round, kind: out.kind, headSha: out.headSha, baseSha: out.baseSha, perfWhy: out.perfWhy ?? "" },
          };
        }
        return {
          to: "after_review",
          params: { round: out.round, kind: out.kind, headSha: out.headSha, high: out.high, newHigh: out.newHigh },
        };
      },
      onFail: () => ({ to: "review_idle" }),
    },

    perf: {
      kind: "agent",
      id: "perf",
      executor: "perf",
      slot: (ctx) => (ctx.params.kind === "full" && Number(ctx.params.round ?? 1) > 1 ? "reviewer:fresh" : "reviewer"),
      column: "ai_review",
      onReload: "drop",
      onDone: (raw) => {
        const out = raw as PerfNodeOutput;
        return {
          to: "after_review",
          params: { round: out.round, kind: out.kind, headSha: out.headSha, high: out.totalHigh, newHigh: out.newHigh },
        };
      },
      onFail: (_err, ctx) => ({
        to: "after_review",
        params: { round: ctx.params.round, kind: ctx.params.kind, headSha: ctx.params.headSha },
      }),
    },

    review_idle: {
      kind: "idle",
      id: "review_idle",
      column: "ai_review",
    },
  };
}

/** Shared fix -> check -> revise -> publish subgraph (used for foreground fix/deslop and background ci_fix). */
function fixSubgraphNodes(opts: { prefix: string; background: boolean; column: BoardStage | "keep" }): Record<string, NodeDef> {
  const id = (name: string) => `${opts.prefix}_${name}`;
  const failFix = (err: string, ctx: EvalContext): EdgeResult => {
    const why = `the agent stopped: ${err.slice(0, 300)}`;
    if (opts.background) {
      const inBabysit = sitsInBabysit(ctx.state, ctx.pr);
      return {
        stop: true,
        mutations: inBabysit ? [m.needsYou(why)] : [],
        effects: [{ type: "ci_ping", key: `fix run failed: ${err.slice(0, 80)}`, why }],
      };
    }
    return {
      to: "needs_you",
      mutations: [m.needsYou(why)],
      effects: [{ type: "notify", event: "needs_you", why, slot: "fixer" }],
    };
  };

  return {
    [id("work")]: {
      kind: "agent",
      id: id("work"),
      executor: "fix_work",
      slot: "fixer",
      column: opts.column,
      writes: true,
      background: opts.background,
      onReload: "fail",
      onDone: (raw, ctx) => {
        const out = raw as FixWorkOutput;
        if (out.localCommits.length === 0) {
          if (out.kind === "deslop" || out.kind === "ci_fix") {
            return { to: id("done"), background: opts.background, params: { ...out, headAfter: out.headAfter ?? out.headBefore, moved: false } };
          }
          return { to: id("publish"), background: opts.background, params: { ...out, checked: "none" } };
        }
        if (out.pushed || !ctx.config.checkCommits) {
          return { to: id("publish"), background: opts.background, params: { ...out, checked: "unchecked" } };
        }
        return { to: id("check"), background: opts.background, params: { ...out, checkAttempt: 1 } };
      },
      onFail: failFix,
    },

    [id("check")]: {
      kind: "agent",
      id: id("check"),
      executor: "fix_check",
      slot: "checker",
      column: opts.column,
      writes: true,
      background: opts.background,
      onReload: "fail",
      onDone: (raw, ctx) => {
        const out = raw as CheckNodeOutput;
        if (out.rejected.length === 0) {
          return { to: id("publish"), background: opts.background, params: { ...ctx.params, checked: "passed" } };
        }
        const attempt = Number(ctx.params.checkAttempt ?? 1);
        const repeats = out.rejected.filter((v) => v.repeat === true);
        if (repeats.length === 0 && attempt < MAX_CHECKS) {
          return { to: id("revise"), background: opts.background, params: { ...ctx.params, rejections: out.rejected, checkedHead: out.head ?? null, checkAttempt: attempt + 1 } };
        }
        const stuck = repeats.length > 0 ? repeats : out.rejected;
        const why = repeats.length > 0 ? "the check and the author's agent still disagree on" : `the check still rejected after ${attempt} checks`;
        const msg = `${why} ${stuck.length} commit${stuck.length === 1 ? "" : "s"}, so nothing was pushed (the commits are local in ${out.worktree}): ${stuck.map((v) => `${v.commit.slice(0, 10)} ${v.reason}`).join("; ").slice(0, 600)}`;
        return failFix(msg, ctx);
      },
      onFail: (err, ctx) => {
        if (ctx.pr.mine) return { to: id("publish"), background: opts.background, params: { ...ctx.params, checked: "unchecked" } };
        return failFix(`the check broke, so nothing was pushed: ${err}`, ctx);
      },
    },

    [id("revise")]: {
      kind: "agent",
      id: id("revise"),
      executor: "fix_revise",
      slot: "fixer",
      column: opts.column,
      writes: true,
      background: opts.background,
      onReload: "fail",
      onDone: (raw, ctx) => {
        const out = raw as FixWorkOutput;
        if (out.localCommits.length === 0) {
          if (out.kind === "deslop" || out.kind === "ci_fix") {
            return { to: id("done"), background: opts.background, params: { ...out, headAfter: out.headAfter ?? out.headBefore, moved: false } };
          }
          return { to: id("publish"), background: opts.background, params: { ...out, checked: "none" } };
        }
        if (out.pushed || !ctx.config.checkCommits) {
          return { to: id("publish"), background: opts.background, params: { ...out, checked: "unchecked" } };
        }
        // The recheck answers these: what it rejected, and what it read then.
        const recheck = { rejections: ctx.params.rejections ?? [], checkedHead: ctx.params.checkedHead ?? null };
        return { to: id("check"), background: opts.background, params: { ...out, checkAttempt: Number(ctx.params.checkAttempt ?? 2), recheck } };
      },
      onFail: failFix,
    },

    [id("publish")]: {
      kind: "agent",
      id: id("publish"),
      executor: "fix_publish",
      slot: "fixer",
      column: opts.column,
      writes: true,
      background: opts.background,
      onReload: "fail",
      onDone: (raw) => ({ to: id("done"), background: opts.background, params: raw as unknown as Record<string, unknown> }),
      onFail: failFix,
    },

    [id("done")]: {
      kind: "decision",
      id: id("done"),
      decide: (ctx) => {
        const out = ctx.params as unknown as FixPublishOutput;
        const mutations: StateMutation[] = [];
        if (out.moved && out.headAfter) mutations.push(m.factoryHead(out.headAfter));

        if (opts.background) {
          const inBabysit = sitsInBabysit(ctx.state, ctx.pr);
          if (out.moved && out.asks === 0) {
            if (inBabysit) mutations.push(m.needsYou(null));
            return {
              stop: true,
              mutations,
              effects: [{ type: "post_babysit_comment", headline: `an agent fixed a CI failure the PR caused (\`${out.headAfter.slice(0, 7)}\`)`, detail: out.summary, lines: out.itemLines }],
            };
          }
          const why = out.moved
            ? `the agent pushed a CI fix and has ${out.asks} question${out.asks === 1 ? "" : "s"} for you`
            : `the agent did not fix the CI failure: ${out.summary.slice(0, 300)}`;
          if (inBabysit) mutations.push(m.needsYou(why));
          return { stop: true, mutations, effects: [{ type: "ci_ping", key: `ci fix: ${why.slice(0, 80)}`, why }] };
        }

        if (out.moved) {
          if (out.kind === "deslop" && needsFullLook({ ...ctx.pr, headSha: out.headAfter })) {
            mutations.push(m.setFlag("wantFull", true));
          }
          // A fix made for a person's review is read once more before that person reads it again: one delta round, also
          // when the loop is settled. What the round finds past the cap is posted and left open; a fix for it (trigger
          // round:N) is settled and gets no further round, so this adds at most one round per review by a person.
          const forPerson = out.trigger === "human";
          if (out.kind !== "deslop" && !forPerson && (isSettled(ctx.state, ctx.config) || out.trigger === "threads")) {
            const runs = (ctx.state.counters[SETTLE_RUNS] ?? 0) + 1;
            return {
              to: "convergence_gate",
              mutations: [...mutations, m.reviewedHead(out.headAfter), m.setCounter(SETTLE_RUNS, runs)],
              params: { why: "the author's agent pushed checked fixes after AI review settled" },
            };
          }
          return { to: "review_gate", force: true, mutations };
        }

        if (out.asks > 0) {
          const why = `the author's agent has ${out.asks} question${out.asks === 1 ? "" : "s"} for you`;
          return {
            to: "needs_you",
            mutations: [...mutations, m.needsYou(why)],
            effects: [{ type: "notify", event: "needs_you", why, slot: "fixer" }],
          };
        }

        if (ctx.state.reviewedHead !== null && ctx.state.reviewedHead !== ctx.pr.headSha) {
          return { to: "review_gate", force: true, mutations };
        }

        const why =
          out.kind === "deslop"
            ? "AI review, fixes, and deslop are done"
            : out.trigger === "human"
              ? "the author's agent worked through the review comments"
              : "AI review and fixes are done";
        return { to: "convergence_gate", mutations, params: { why } };
      },
    },
  };
}

/** Shared background CI babysitter + base-merge sync + CI-fix nodes. */
function ciBabysitNodes(): Record<string, NodeDef> {
  return {
    ...fixSubgraphNodes({ prefix: "ci_fix", background: true, column: "keep" }),

    ci_sync: {
      kind: "agent",
      id: "ci_sync",
      executor: "ci_sync",
      slot: "fixer",
      column: "keep",
      writes: true,
      background: true,
      onReload: "fail",
      onDone: (raw, ctx) => {
        const out = raw as SyncNodeOutput;
        // Merging base is not the PR's own code: a reviewed head stays reviewed.
        const staysReviewed = out.moved && out.headAfter !== "" && ctx.state.reviewedHead === out.headBefore;
        const inBabysit = sitsInBabysit(staysReviewed ? { ...ctx.state, reviewedHead: out.headAfter } : ctx.state, ctx.pr);
        const mutations: StateMutation[] = [];
        const effects: NodeSideEffect[] = [];

        if (out.moved && out.headAfter) {
          mutations.push(m.factoryHead(out.headAfter));
          if (staysReviewed) mutations.push(m.reviewedHead(out.headAfter));
          const headline = `merged \`${ctx.pr.baseRef}\` into the branch (\`${out.headAfter.slice(0, 7)}\`)${out.resolvedLines.length > 0 ? `, resolving ${out.resolvedLines.length} conflict${out.resolvedLines.length === 1 ? "" : "s"}` : ""}`;
          effects.push({ type: "post_babysit_comment", headline, detail: `Why: ${out.reason}. ${out.summary}`, lines: out.resolvedLines });
        }

        if (out.asks > 0 || !out.moved) {
          const why =
            out.asks > 0
              ? `merging ${ctx.pr.baseRef} needs your call: ${out.askReasons.join("; ")}`
              : `merging ${ctx.pr.baseRef} changed nothing: ${out.summary}`;
          mutations.push(m.patchCi({ head: out.headAfter || ctx.pr.headSha, key: null, outcome: "needs_human" }));
          if (inBabysit) mutations.push(m.needsYou(why.slice(0, 500)));
          effects.push({ type: "ci_ping", key: `merge of ${ctx.pr.baseRef}: ${why.slice(0, 80)}`, why: why.slice(0, 300) });
          return { stop: true, mutations, effects };
        }

        if (inBabysit) mutations.push(m.needsYou(null));
        return { stop: true, mutations, effects };
      },
      onFail: (err, ctx) => {
        const why = `the agent stopped: ${err.slice(0, 300)}`;
        const inBabysit = sitsInBabysit(ctx.state, ctx.pr);
        return {
          stop: true,
          mutations: inBabysit ? [m.needsYou(why)] : [],
          effects: [{ type: "ci_ping", key: `sync run failed: ${err.slice(0, 80)}`, why }],
        };
      },
    },

    ci_babysit: {
      kind: "agent",
      id: "ci_babysit",
      executor: "ci_babysit",
      slot: "babysitter",
      column: "keep",
      writes: false,
      background: true,
      onReload: "drop",
      onDone: (raw, ctx) => {
        const out = raw as BabysitNodeOutput;
        const { pr, state, now } = ctx;
        const inBabysit = sitsInBabysit(state, pr);
        let outcome = out.outcome;
        let detail = out.detail;
        const cause = out.cause;
        const fixedBy = out.fixedBy;
        const mutations: StateMutation[] = [];
        const effects: NodeSideEffect[] = [];

        if ((outcome === "merge_base" || outcome === "fix") && !pr.canAct) outcome = "needs_human";
        if (outcome === "fix" && pr.consecutiveCiFixes >= 2) {
          outcome = "needs_human";
          detail = `CI still fails after ${pr.consecutiveCiFixes} fixes by the agent: ${detail}`;
        }
        if (out.expected.length > 0 && state.ci.head !== null) {
          const prevNames = state.ci.expectedHead === state.ci.head ? state.ci.expectedNames : [];
          const names = [...new Set([...prevNames, ...out.expected])];
          mutations.push(m.patchCi({ expectedHead: state.ci.head, expectedNames: names }));
          effects.push({
            type: "post_babysit_comment",
            headline: `treating ${out.expected.length} check${out.expected.length === 1 ? "" : "s"} as expected, not failing`,
            detail: "Opt-in gates or summary jobs; they need a label or another check, not a code change.",
            lines: out.expected.map((n) => `- ${n}`),
          });
        }
        if (outcome === "needs_human" && pr.canAct && pr.conflicting) {
          outcome = "merge_base";
          detail = `the branch conflicts with ${pr.baseRef}`;
        }
        if (outcome === "blocked" && out.mergedFixPr !== null) {
          outcome = pr.canAct ? "merge_base" : "needs_human";
          detail = `#${out.mergedFixPr}, which fixes ${cause || "the failure"}, has merged${pr.canAct ? "" : `; ${pr.baseRef} needs merging into this PR's branch`}`;
        }
        if (outcome === "merge_base" && pr.triedSyncAtHead) {
          outcome = "needs_human";
          detail = `${pr.baseRef} was already merged into this head once and CI still needs it: ${detail}`;
        }

        const fgRunning = Object.values(state.active).some((r) => !r.background);
        const busy = (hasAnyFixRunning(state) || fgRunning || state.taken !== null) && (outcome === "merge_base" || outcome === "fix");
        const refs = fixedBy.map((n) => `#${n}`).join(", ");
        const note =
          outcome === "blocked"
            ? fixedBy.length > 0
              ? `blocked on ${cause || "the base branch"}: ${refs} would fix it and ${fixedBy.length === 1 ? "is" : "are"} not merged`
              : `blocked on ${cause || "the base branch"}: ${pr.baseRef} fails the same way and no fix is open`
            : outcome === "needs_human"
              ? detail
              : "";

        mutations.push(
          m.patchCi({
            key: busy ? null : state.ci.key,
            outcome: busy ? null : outcome,
            cause: outcome === "blocked" || outcome === "needs_human" ? cause : "",
            fixedBy: outcome === "blocked" ? fixedBy : [],
            note,
            checkedAt: now,
            passedAt: now,
          }),
        );

        if (outcome === "rerun") {
          const named = out.jobs.length > 0 ? out.jobs : activeFailingChecks(state, pr).map((c) => c.name);
          effects.push({ type: "post_babysit_comment", headline: `re-ran ${named.length} failed job${named.length === 1 ? "" : "s"}`, detail, lines: named.map((j) => `- ${j}`) });
        }
        if (busy) return { stop: true, mutations, effects };

        if (outcome === "merge_base") {
          return {
            to: "ci_sync",
            background: true,
            mutations,
            effects,
            params: { trigger: `sync:${detail.replace(/\.$/, "") || `CI needs the latest ${pr.baseRef}`}` },
          };
        }
        if (outcome === "fix") {
          effects.push({ type: "post_babysit_comment", headline: "an agent is fixing a CI failure the PR causes", detail, lines: out.jobs.map((j) => `- ${j}`) });
          return {
            to: "ci_fix_work",
            background: true,
            mutations,
            effects,
            params: { kind: "ci_fix", trigger: `ci:${detail}`, diagnosis: detail },
          };
        }
        if (outcome === "blocked") {
          effects.push({ type: "slack_babysit", headline: note, detail });
          if (fixedBy.length > 0) effects.push({ type: "ci_ping", key: `blocked ${refs}`, why: `CI is ${note}. ${detail}` });
        }
        if (outcome === "needs_human") {
          if (inBabysit) mutations.push(m.needsYou(detail));
          effects.push({ type: "ci_ping", key: cause || detail.slice(0, 120), why: detail });
        }
        return { stop: true, mutations, effects };
      },
      onFail: (err, ctx) => {
        const detail = `the babysitter failed: ${err}`;
        const inBabysit = sitsInBabysit(ctx.state, ctx.pr);
        return {
          stop: true,
          mutations: [
            m.patchCi({ outcome: "needs_human", cause: "", fixedBy: [], note: detail, checkedAt: ctx.now, passedAt: ctx.now }),
            ...(inBabysit ? [m.needsYou(detail)] : []),
          ],
          effects: [{ type: "ci_ping", key: detail.slice(0, 120), why: detail }],
        };
      },
    },
  };
}

// -- Shared card move / release helpers ---------------------------------------

function commonMoveHandler(to: BoardStage, ctx: EvalContext): { action: "remove" } | EdgeResult | null {
  if (to === "unreviewed") return { action: "remove" };
  if (to === "ai_review") return { to: "review_gate", force: true, mutations: [m.setCounter("review_loop", 0), m.setCounter(LOOP_SYNCS, 0), m.needsYou(null)] };
  if (to === "fixing") {
    if (!ctx.pr.mine) return null;
    return {
      to: "fix_work",
      mutations: [m.setCounter("review_loop", 0), m.setCounter(LOOP_SYNCS, 0), m.needsYou(null)],
      params: { kind: "fix", trigger: "manual" },
    };
  }
  // Babysit by hand is the babysit-only mode; the loop's own Babysit (ready_gate) is not.
  if (to === "babysit") return { switchWorkflow: BABYSIT_ONLY, mutations: [m.needsYou(null), m.setCounter(BOT_RUNS, 0)] };
  if (to === "human_review") return { to: ctx.pr.mine ? "needs_you" : "human_review", mutations: [m.needsYou(null)] };
  if (to === "changes_requested") return { to: "changes_requested", mutations: [m.needsYou(null)] };
  return null;
}

/** Restart interrupted multi-step fix/ci_fix runs cleanly from their work step. */
function restartInterrupted(interrupted: NonNullable<TakeoverState["interrupted"]>): EdgeResult {
  const restartNode = interrupted.nodeId.startsWith("fix_") ? "fix_work" : interrupted.nodeId.startsWith("ci_fix_") ? "ci_fix_work" : interrupted.nodeId;
  return { to: restartNode, background: interrupted.background, params: interrupted.params };
}

function commonReleaseHandler(headMoved: boolean, interrupted: TakeoverState["interrupted"], ctx: EvalContext): EdgeResult | null {
  const { state, pr } = ctx;
  const looping = state.currentNode === "review" || state.currentNode === "perf" || state.currentNode === "review_idle" || state.currentNode === "grace_wait" || state.currentNode === "bot_settle_wait" || state.currentNode === "loop_sync" || state.currentNode.startsWith("fix_");
  if (looping && headMoved) {
    // Push made during takeover counts as the author's push: review immediately and reset round cap.
    return { to: "review_gate", force: true, mutations: [m.setCounter("review_loop", 0), m.setCounter(LOOP_SYNCS, 0)] };
  }
  if (interrupted !== null && !headMoved) return restartInterrupted(interrupted);
  if (looping) {
    const last = pr.lastRound;
    const posted = last !== null && last.status === "posted";
    if (!posted) return { to: "review_gate" };
    if (state.reviewedHead !== last.headSha) {
      return { to: "after_review", params: { round: last.round, kind: last.kind, headSha: last.headSha, high: last.highValue ?? 0, newHigh: 0 } };
    }
    return { to: "convergence_gate", params: { why: "the loop carried on after you handed the PR back" } };
  }
  return null;
}

// -- Workflows ----------------------------------------------------------------

/** Author's own PRs: review -> [perf] -> fix -> check -> publish -> loop -> bot_gate -> deslop -> fresh_pass -> babysit. */
export const authorLoopWorkflow: WorkflowDef = {
  id: "author_loop",
  entry: "entry_router",
  nodes: {
    ...reviewNodes({ conflictGate: true }),
    ...fixSubgraphNodes({ prefix: "fix", background: false, column: "fixing" }),
    ...ciBabysitNodes(),

    sync_gate: {
      kind: "decision",
      id: "sync_gate",
      decide: (ctx) => {
        const { pr, state } = ctx;
        const returnTo = String(ctx.params.returnTo ?? "review_gate");
        const returnForce = ctx.params.returnForce === true;
        const returnParams = (ctx.params.returnParams as Record<string, unknown> | undefined) ?? {};
        if (!pr.mine || !pr.canAct || !pr.conflicting) {
          return { to: returnTo, ...(returnForce ? { force: true } : {}), params: returnParams };
        }
        const syncs = state.counters[LOOP_SYNCS] ?? 0;
        if (pr.triedSyncAtHead || syncs >= MAX_LOOP_SYNCS) {
          const why = pr.triedSyncAtHead
            ? `the branch still conflicts with ${pr.baseRef} after merging it at this head`
            : `merged ${pr.baseRef} ${syncs} times in this loop and the branch still conflicts`;
          return {
            to: "needs_you",
            mutations: [m.needsYou(why), m.setFlag("stoppedHead", pr.headSha)],
            effects: state.currentNode === "needs_you" && state.needsYou === why ? [] : [{ type: "notify", event: "needs_you", why, slot: "fixer" }],
          };
        }
        return {
          to: "loop_sync",
          mutations: [m.setCounter(LOOP_SYNCS, syncs + 1)],
          params: {
            trigger: `sync:the branch conflicts with ${pr.baseRef}`,
            returnTo,
            returnForce,
            returnParams,
          },
        };
      },
    },

    loop_sync: {
      kind: "agent",
      id: "loop_sync",
      executor: "ci_sync",
      slot: "fixer",
      column: "fixing",
      writes: true,
      background: false,
      onReload: "fail",
      onDone: (raw, ctx) => {
        const out = raw as SyncNodeOutput;
        const mutations: StateMutation[] = [];
        const effects: NodeSideEffect[] = [];
        if (out.moved && out.headAfter) {
          mutations.push(m.factoryHead(out.headAfter));
          const headline = `merged \`${ctx.pr.baseRef}\` into the branch (\`${out.headAfter.slice(0, 7)}\`)${out.resolvedLines.length > 0 ? `, resolving ${out.resolvedLines.length} conflict${out.resolvedLines.length === 1 ? "" : "s"}` : ""}`;
          effects.push({ type: "post_babysit_comment", headline, detail: `Why: ${out.reason}. ${out.summary}`, lines: out.resolvedLines });
        }
        if (out.asks > 0 || !out.moved) {
          const why =
            out.asks > 0
              ? `merging ${ctx.pr.baseRef} needs your call: ${out.askReasons.join("; ")}`
              : `merging ${ctx.pr.baseRef} changed nothing: ${out.summary}`;
          return {
            to: "needs_you",
            mutations: [...mutations, m.needsYou(why.slice(0, 500)), m.setFlag("stoppedHead", out.headAfter || ctx.pr.headSha)],
            effects: [...effects, { type: "notify", event: "needs_you", why: why.slice(0, 300), slot: "fixer" }],
          };
        }
        const returnTo = String(ctx.params.returnTo ?? "review_gate");
        const returnParams = (ctx.params.returnParams as Record<string, unknown> | undefined) ?? {};
        if (returnTo === "fix_work") {
          if (out.resolvedLines.length === 0 && ctx.state.reviewedHead === out.headBefore) {
            mutations.push(m.reviewedHead(out.headAfter));
          }
          return { to: "fix_work", mutations, effects, params: returnParams };
        }
        if (returnTo === "ready_gate") {
          if (out.resolvedLines.length === 0) {
            if (ctx.state.reviewedHead === out.headBefore) mutations.push(m.reviewedHead(out.headAfter));
            return { to: "ready_gate", mutations, effects, params: returnParams };
          }
          return { to: "review_gate", force: true, mutations, effects };
        }
        return { to: "review_gate", force: true, mutations, effects, params: returnParams };
      },
      onFail: (err, ctx) => {
        const why = `the agent stopped: ${err.slice(0, 300)}`;
        return {
          to: "needs_you",
          mutations: [m.needsYou(why), m.setFlag("stoppedHead", ctx.pr.headSha)],
          effects: [{ type: "notify", event: "needs_you", why, slot: "fixer" }],
        };
      },
    },

    after_review: {
      kind: "decision",
      id: "after_review",
      decide: (ctx) => {
        const round = Number(ctx.params.round ?? ctx.pr.lastRound?.round ?? 0);
        const headSha = String(ctx.params.headSha ?? ctx.pr.lastRound?.headSha ?? ctx.pr.headSha);
        const high = Number(ctx.params.high ?? ctx.pr.lastRound?.highValue ?? 0);
        const newHigh = Number(ctx.params.newHigh ?? 0);
        const loops = (ctx.state.counters.review_loop ?? 0) + 1;
        const mutations: StateMutation[] = [m.reviewedHead(headSha), m.setCounter("review_loop", loops)];

        const progress = newHigh > 0 || (high > 0 && (ctx.pr.prevPostedHigh === null || high < ctx.pr.prevPostedHigh));
        const capped = loops >= ctx.config.maxRounds;
        // The last round of the loop still hands what it found to the author's agent: that fix is settled, so its push
        // is checked and gets no further round.
        if ((!capped && (progress || ctx.pr.openHumanThreads > 0)) || (capped && newHigh > 0)) {
          return { to: "sync_gate", mutations, params: { returnTo: "fix_work", returnParams: { kind: "fix", trigger: `round:${round}` } } };
        }
        const why = capped
          ? `${ctx.config.maxRounds} AI rounds in this loop; ${high} finding${high === 1 ? "" : "s"} above a nit still open`
          : high === 0
            ? `AI round ${round} found nothing above a nit`
            : `AI round ${round} found nothing new; ${high} finding${high === 1 ? "" : "s"} the author's agent already judged stay open`;
        return { to: "convergence_gate", mutations, params: { why } };
      },
    },

    bot_settle_wait: {
      kind: "wait",
      id: "bot_settle_wait",
      column: "ai_review",
      waitKind: "bot_settle",
      until: botsWaitUntil,
      onReady: (ctx) => ({ to: "convergence_gate", params: { why: ctx.params.why ?? "AI review is done at this head" } }),
    },

    convergence_gate: {
      kind: "decision",
      id: "convergence_gate",
      decide: (ctx) => {
        const why = String(ctx.params.why ?? "AI review is done at this head");
        const until = botsWaitUntil(ctx);
        if (until !== null && ctx.params.force !== true) {
          return { to: "bot_settle_wait", params: { why } };
        }
        const openBots = ctx.pr.openBotThreads;
        const openNits = ctx.pr.openNitThreads;
        if (openBots + openNits > 0) {
          // Spent rounds do not stop the agent answering threads; only a bot that answers every fix push does.
          const settleRuns = ctx.state.counters[SETTLE_RUNS] ?? 0;
          if (!ctx.pr.triedThreadsAtHead && settleRuns < ctx.config.maxRounds) {
            return { to: "sync_gate", params: { returnTo: "fix_work", returnParams: { kind: "fix", trigger: "threads" } } };
          }
          if (openBots > 0) {
            const stuck = ctx.pr.triedThreadsAtHead
              ? `${openBots} bot review thread${openBots === 1 ? " is" : "s are"} still open after the author's agent answered them`
              : `${why}; ${openBots} bot review thread${openBots === 1 ? "" : "s"} still open after ${settleRuns} fix pushes without an AI round`;
            return {
              to: "needs_you",
              mutations: [m.needsYou(stuck)],
              effects: [{ type: "notify", event: "needs_you", why: stuck, slot: "fixer" }],
            };
          }
        }
        if (ctx.state.flags.wasReady !== true) {
          if (ctx.config.deslopStage && !ctx.pr.hasDeslopRun) {
            return { to: "sync_gate", params: { returnTo: "fix_work", returnParams: { kind: "deslop", trigger: "converged" } } };
          }
          if (needsFullLook(ctx.pr)) {
            return { to: "review_gate", force: true, mutations: [m.setFlag("wantFull", true)] };
          }
        }
        return { to: "sync_gate", params: { returnTo: "ready_gate", returnParams: { why } } };
      },
    },

    ready_gate: {
      kind: "decision",
      id: "ready_gate",
      decide: (ctx) => {
        const why = String(ctx.params.why ?? "AI review is done at this head");
        const again = ctx.state.flags.wasReady === true;
        const event = again ? "ready_again" : "ready_for_you";
        const baseMuts: StateMutation[] = [m.setFlag("wasReady", true), m.setCounter("review_loop", 0), m.setCounter(LOOP_SYNCS, 0)];
        if (ctx.pr.unresolvedAsks > 0) {
          const withAsks = `${why}; ${ctx.pr.unresolvedAsks} question${ctx.pr.unresolvedAsks === 1 ? "" : "s"} for you from the author's agent`;
          return {
            to: "needs_you",
            mutations: [...baseMuts, m.needsYou(withAsks)],
            effects: [{ type: "notify", event: "needs_you", why: withAsks, slot: "fixer" }],
          };
        }
        const sha7 = ctx.pr.headSha.slice(0, 7);
        return {
          to: "babysit",
          // Babysit is not a stop: you are told the PR is ready, and the card carries no reason.
          mutations: [...baseMuts, m.needsYou(null)],
          effects: [{ type: "notify", event, why: `${why}; reviewed at ${sha7}. Request reviewers when you want; CI is babysat meanwhile`, slot: "reviewer" }],
        };
      },
    },

    needs_you: { kind: "idle", id: "needs_you", column: "human_review", watchCi: (ctx) => ctx.pr.canAct },
    babysit: { kind: "idle", id: "babysit", column: "babysit", watchCi: true, onEnter: ciTickDecision },
  },

  onTick: (ctx) => {
    const { state, pr } = ctx;
    const project = projectTick(ctx, resumeLoop);
    if (project !== undefined) return project;
    const fgRunning = Object.values(state.active).some((r) => !r.background);
    // 1. New human review on your PR while waiting/babysit goes straight to author's agent.
    if ((state.currentNode === "babysit" || state.currentNode === "needs_you") && !hasAnyFixRunning(state) && pr.hasFreshHumanReview) {
      return { to: "sync_gate", mutations: [m.setCounter(LOOP_SYNCS, 0)], params: { returnTo: "fix_work", returnParams: { kind: "fix", trigger: "human" } } };
    }
    // 2. Unreviewed head while waiting -> back into review once settled.
    if (!fgRunning && needsReviewFromIdle(ctx)) {
      return { to: "review_gate" };
    }
    // 3. New bot threads while resting in Babysit at the reviewed head.
    if (
      state.currentNode === "babysit" &&
      state.reviewedHead === pr.headSha &&
      !hasAnyFixRunning(state) &&
      botThreadsSettled(ctx)
    ) {
      return { to: "sync_gate", params: { returnTo: "fix_work", returnParams: { kind: "fix", trigger: "threads" } } };
    }
    // 4. Waiting in review_idle (e.g. after push or failed round, or forced tick).
    if (!fgRunning && state.currentNode === "review_idle") {
      // Catch up a round that posted before reload whose after_review never ran.
      if (pr.lastRound !== null && pr.lastRound.status === "posted" && pr.lastRound.headSha === pr.headSha && state.reviewedHead !== pr.lastRound.headSha && state.flags.wantFull !== true) {
        return { to: "after_review", params: { round: pr.lastRound.round, kind: pr.lastRound.kind, headSha: pr.lastRound.headSha, high: pr.lastRound.highValue ?? 0, newHigh: 0 } };
      }
      if (ctx.params.force === true || pr.lastRound === null || pr.lastRound.headSha !== pr.headSha || state.flags.wantFull === true) {
        return { to: "review_gate", force: ctx.params.force === true };
      }
    }
    // 5. CI babysitting whenever in babysit, approved, or needs_you (when allowed to act), and no foreground loop job is running.
    if (!fgRunning && (pr.githubStage === "babysit" || state.currentNode === "babysit" || (state.currentNode === "needs_you" && pr.canAct))) {
      return ciTickDecision(ctx);
    }
    return null;
  },

  onMove: commonMoveHandler,
  beforeStart: stopForNoProject,
  onStartFailed: startFailed,
  onRelease: commonReleaseHandler,
};

/** Teammates' PRs: review -> [perf] -> wait for push or converge -> fresh_pass -> human_review -> changes_requested / babysit. */
export const reviewLoopWorkflow: WorkflowDef = {
  id: "review_loop",
  entry: "entry_router",
  nodes: {
    ...reviewNodes(),
    ...ciBabysitNodes(),

    after_review: {
      kind: "decision",
      id: "after_review",
      decide: (ctx) => {
        const round = Number(ctx.params.round ?? ctx.pr.lastRound?.round ?? 0);
        const kind = String(ctx.params.kind ?? ctx.pr.lastRound?.kind ?? "delta");
        const headSha = String(ctx.params.headSha ?? ctx.pr.lastRound?.headSha ?? ctx.pr.headSha);
        const high = Number(ctx.params.high ?? ctx.pr.lastRound?.highValue ?? 0);
        const newHigh = Number(ctx.params.newHigh ?? 0);
        const loops = (ctx.state.counters.review_loop ?? 0) + 1;
        const mutations: StateMutation[] = [m.reviewedHead(headSha), m.setCounter("review_loop", loops)];

        const stalled = ctx.pr.prevPostedHigh !== null && newHigh === 0 && high >= ctx.pr.prevPostedHigh;
        const lastLook = kind === "full" && round > 1;
        if (!(high === 0 || stalled || lastLook || loops >= ctx.config.maxRounds || ctx.state.flags.wasReady === true)) {
          return { to: "review_idle", mutations };
        }
        const why =
          high === 0
            ? `AI round ${round} found nothing above a nit`
            : stalled
              ? `the latest push resolved none of the ${high} open finding${high === 1 ? "" : "s"} and AI round ${round} found nothing new`
              : `${high} finding${high === 1 ? "" : "s"} above a nit open after AI round ${round}`;
        return { to: "convergence_gate", mutations, params: { why } };
      },
    },

    convergence_gate: {
      kind: "decision",
      id: "convergence_gate",
      decide: (ctx) => {
        const why = String(ctx.params.why ?? "AI review is done at this head");
        if (ctx.state.flags.wasReady !== true && needsFullLook(ctx.pr)) {
          return { to: "review_gate", force: true, mutations: [m.setFlag("wantFull", true)] };
        }
        const again = ctx.state.flags.wasReady === true;
        return {
          to: "human_review",
          mutations: [m.setFlag("wasReady", true), m.setCounter("review_loop", 0), m.needsYou(why)],
          effects: [{ type: "notify", event: again ? "ready_again" : "ready_for_you", why, slot: "reviewer" }],
        };
      },
    },

    human_review: { kind: "idle", id: "human_review", column: "human_review", watchCi: (ctx) => ctx.pr.canAct },
    changes_requested: { kind: "idle", id: "changes_requested", column: "changes_requested" },
  },

  onTick: (ctx) => {
    const { state, pr } = ctx;
    const project = projectTick(ctx, resumeLoop);
    if (project !== undefined) return project;
    const fgRunning = Object.values(state.active).some((r) => !r.background);

    // 1. Unreviewed head while waiting -> back into review, approved or not.
    if (!fgRunning && needsReviewFromIdle(ctx)) {
      return { to: "review_gate" };
    }
    // 1b. On the board with no round at all (its review was skipped while approved skipped review): review it now.
    if (!fgRunning && state.currentNode === "human_review" && state.reviewedHead === null && pr.lastRound === null) {
      return { to: "review_gate" };
    }
    // 2. Waiting in review_idle.
    if (!fgRunning && state.currentNode === "review_idle") {
      if (pr.lastRound !== null && pr.lastRound.status === "posted" && pr.lastRound.headSha === pr.headSha && state.reviewedHead !== pr.lastRound.headSha && state.flags.wantFull !== true) {
        return { to: "after_review", params: { round: pr.lastRound.round, kind: pr.lastRound.kind, headSha: pr.lastRound.headSha, high: pr.lastRound.highValue ?? 0, newHigh: 0 } };
      }
      if (ctx.params.force === true || pr.lastRound === null || pr.lastRound.headSha !== pr.headSha || state.flags.wantFull === true) {
        return { to: "review_gate", force: ctx.params.force === true };
      }
    }
    // 3. Viewer submitted a non-approval review after handoff -> changes_requested.
    if (state.currentNode === "human_review" && pr.hasViewerNonApprovalReview) {
      return { to: "changes_requested" };
    }
    // 4. CI babysitting in Babysit (an approved PR counts once its current head is reviewed), or waiting in human_review on a repo with ci.act = "any".
    if (sitsInBabysit(state, pr) || (state.currentNode === "human_review" && pr.canAct)) {
      return ciTickDecision(ctx);
    }
    return null;
  },

  onMove: commonMoveHandler,
  beforeStart: stopForNoProject,
  onStartFailed: startFailed,
  onRelease: commonReleaseHandler,
};

/**
 * Babysit-only, the mode you choose by hand: CI care, and on your own PR the author's agent answers reviewers, with no
 * AI review round. No round cap, deslop pass, or whole-PR fresh pass. A drag to any other column leaves the mode.
 */
export const babysitOnlyWorkflow: WorkflowDef = {
  id: BABYSIT_ONLY,
  entry: "babysit",
  nodes: {
    ...fixSubgraphNodes({ prefix: "fix", background: false, column: "fixing" }),
    ...ciBabysitNodes(),

    // The edge that differs from author_loop: a checked and published fix goes straight back to Babysit, with no review round.
    fix_done: {
      kind: "decision",
      id: "fix_done",
      decide: (ctx) => {
        const out = ctx.params as unknown as FixPublishOutput;
        const mutations: StateMutation[] = out.moved && out.headAfter ? [m.factoryHead(out.headAfter)] : [];
        if (out.asks > 0) {
          const why = `the author's agent has ${out.asks} question${out.asks === 1 ? "" : "s"} for you`;
          return {
            to: "needs_you",
            mutations: [...mutations, m.needsYou(why)],
            effects: [{ type: "notify", event: "needs_you", why, slot: "fixer" }],
          };
        }
        return { to: "babysit", mutations: [...mutations, m.needsYou(null)] };
      },
    },

    // Asking for an AI round outright (the card's Review action, `factory start`) leaves the mode, like a drag into Review.
    review_gate: {
      kind: "decision",
      id: "review_gate",
      decide: (ctx) => ({ switchWorkflow: defaultWorkflowId(ctx.pr.mine), entry: "review_gate", params: { force: true } }),
    },

    needs_you: { kind: "idle", id: "needs_you", column: "human_review", watchCi: (ctx) => ctx.pr.canAct },
    babysit: { kind: "idle", id: "babysit", column: "babysit", watchCi: true, onEnter: (ctx) => stopForNoProject(ctx) ?? ciTickDecision(ctx) },
  },

  onTick: (ctx) => {
    const { state, pr, config } = ctx;
    // With a project again, the CI care starts where it would have: entering Babysit runs the CI check.
    const project = projectTick(ctx, () => ({ to: "babysit" }));
    if (project !== undefined) return project;
    const resting = state.currentNode === "babysit" || state.currentNode === "needs_you";
    // A person's push (a head that is not the factory's, with no bot-thread run at it yet) starts the count of bot-thread runs again.
    const personPushed = (state.counters[BOT_RUNS] ?? 0) > 0 && isPersonPush(state, pr) && !pr.triedThreadsAtHead;
    const botRuns = personPushed ? 0 : state.counters[BOT_RUNS] ?? 0;
    const counted = (edge: EdgeResult | null): EdgeResult | null => {
      if (!personPushed) return edge;
      const reset = m.setCounter(BOT_RUNS, 0);
      return edge === null ? { stop: true, mutations: [reset] } : { ...edge, mutations: [reset, ...(edge.mutations ?? [])] };
    };

    // 1. Your own PR: a person's review, or settled bot threads, go to the author's agent. A push, anyone's, starts nothing.
    if (pr.mine && resting && !hasAnyFixRunning(state)) {
      if (pr.hasFreshHumanReview) {
        return { to: "fix_work", mutations: [m.setCounter(BOT_RUNS, 0)], params: { kind: "fix", trigger: "human" } };
      }
      // At a head the factory pushed (its fix, a CI fix, a base merge), the threads the agent has answered do not count
      // again: only one a bot opened since its last run on bot threads started does.
      const unanswered = !isFactoryHead(state, pr) || (pr.newestUnansweredBotAt ?? 0) > (pr.lastThreadsRunAt ?? 0);
      if (state.currentNode === "babysit" && unanswered && botThreadsSettled(ctx)) {
        // No round cap bounds this mode, so a bot that opens a thread after every push is stopped here.
        if (botRuns >= config.maxRounds) {
          const why = `the author's agent answered review bots ${botRuns} times in a row and they opened threads again; the cap is ${config.maxRounds} runs without a push or a review from a person`;
          return counted({
            to: "needs_you",
            mutations: [m.needsYou(why)],
            effects: [{ type: "notify", event: "needs_you", why, slot: "fixer" }],
          });
        }
        return { to: "fix_work", mutations: [m.setCounter(BOT_RUNS, botRuns + 1)], params: { kind: "fix", trigger: "threads" } };
      }
    }
    // 2. CI babysitting, as in the normal loops.
    if (state.currentNode === "babysit" || (state.currentNode === "needs_you" && pr.canAct)) {
      return counted(ciTickDecision(ctx));
    }
    return counted(null);
  },

  onMove: (to, ctx) => {
    if (to === "babysit") return { to: "babysit", mutations: [m.needsYou(null), m.setCounter(BOT_RUNS, 0)] };
    // Any other column hands the PR back to the normal loop for that column.
    const edge = commonMoveHandler(to, ctx);
    if (edge === null || !("to" in edge)) return edge;
    return {
      switchWorkflow: defaultWorkflowId(ctx.pr.mine),
      entry: edge.to,
      params: edge.force ? { ...edge.params, force: true } : edge.params,
      mutations: edge.mutations,
    };
  },

  beforeStart: stopForNoProject,
  onStartFailed: startFailed,

  onRelease: (_headMoved, interrupted, ctx) => {
    // Work the takeover stopped starts again at the head it ran on. After your push there is nothing to redo, and no review.
    if (interrupted !== null && interrupted.headSha === ctx.pr.headSha) return restartInterrupted(interrupted);
    if (ctx.state.currentNode.startsWith("fix_")) return { to: "babysit" };
    return null;
  },
};

export const WORKFLOWS: Record<string, WorkflowDef> = {
  author_loop: authorLoopWorkflow,
  review_loop: reviewLoopWorkflow,
  [BABYSIT_ONLY]: babysitOnlyWorkflow,
};

export function defaultWorkflowId(mine: boolean): string {
  return mine ? "author_loop" : "review_loop";
}
