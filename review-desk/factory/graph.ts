// Core Review Graph DSL: declarative workflows, pluggable nodes, parallel
// fork/join barriers, timed waits, decision routers, and pure effects.
import type { BoardStage } from "../board-spec.ts";

export type FactoryEventKind = "ready_for_you" | "ready_again" | "needs_you" | "test";

export interface FactoryConfig {
  maxRounds: number;
  settleMs: number;
  botSettleMs: number;
  startDelayMs: number;
  maxBabysitPasses: number;
  perfReview: boolean;
  deslopStage: boolean;
  checkCommits: boolean;
  authorPipeline: boolean;
}

export interface CiTrackingState {
  head: string | null;
  key: string | null;
  passes: number;
  outcome: string | null;
  cause: string;
  fixedBy: number[];
  note: string;
  pinged: string[];
  pingedAt: number;
  checkedAt: number;
  passedAt: number;
  expectedHead: string | null;
  expectedNames: string[];
}

export const EMPTY_CI_STATE: CiTrackingState = {
  head: null,
  key: null,
  passes: 0,
  outcome: null,
  cause: "",
  fixedBy: [],
  note: "",
  pinged: [],
  pingedAt: 0,
  checkedAt: 0,
  passedAt: 0,
  expectedHead: null,
  expectedNames: [],
};

export interface ActiveNodeRun {
  id: string;
  nodeId: string;
  executor?: string;
  slot?: string;
  status: "queued" | "running" | "waiting";
  headSha: string;
  baseSha: string;
  params: Record<string, unknown>;
  startedAt: number;
  wakeAt?: number | null;
  forkId?: string;
  branchId?: string;
  background?: boolean;
  writes?: boolean;
  concurrencyGroup?: string;
}

export type BranchOutcome =
  | { ok: true; nodeId: string; output: unknown }
  | { ok: false; nodeId: string; error: string };

export interface ForkBarrier {
  id: string;
  forkNodeId: string;
  joinNodeId: string;
  mode: "all" | "any";
  expected: string[];
  results: Record<string, BranchOutcome>;
  background?: boolean;
  startedAt: number;
}

export interface TakeoverState {
  at: number;
  by: "you" | "worktree";
  note: string;
  interrupted: { nodeId: string; params: Record<string, unknown>; headSha: string; background?: boolean } | null;
}

export interface FactoryRunState {
  reviewId: string;
  workflowId: string;
  currentNode: string;
  enteredAt: number;
  active: Record<string, ActiveNodeRun>;
  forks: Record<string, ForkBarrier>;
  reviewedHead: string | null;
  headSeenAt: number | null;
  needsYou: string | null;
  counters: Record<string, number>;
  flags: Record<string, boolean | string | number | null>;
  factoryHeads: string[];
  taken: TakeoverState | null;
  ci: CiTrackingState;
  seq: number;
  updatedAt: number;
}

/** Pure, read-only PR + GitHub + history facts supplied to the graph engine per dispatch. */
export interface PrSnapshot {
  reviewId: string;
  owner: string;
  repo: string;
  number: number;
  state: string;
  headSha: string;
  baseSha: string;
  baseRef: string;
  mine: boolean;
  loginKnown: boolean;
  githubStage: BoardStage | null;
  /** A bb project has a checkout of the repository. Without one, no agent thread can start. */
  hasProject: boolean;
  canAct: boolean;
  conflicting: boolean;
  pendingChecks: number;
  failingChecks: { name: string; url: string | null }[];
  openHumanThreads: number;
  openBotThreads: number;
  openNitThreads: number;
  unansweredBotThreads: number;
  newestUnansweredBotAt: number | null;
  unresolvedAsks: number;
  botCheckRunning: boolean;
  postedRounds: number;
  lastRound: { round: number; headSha: string; status: string; kind: "full" | "delta"; highValue: number | null } | null;
  prevPostedHigh: number | null;
  fullRoundCount: number;
  lastFullRoundHead: string | null;
  triedThreadsAtHead: boolean;
  /** When the author's agent last started on review-bot threads, at any head; null when it never has. */
  lastThreadsRunAt: number | null;
  triedSyncAtHead: boolean;
  hasDeslopRun: boolean;
  consecutiveCiFixes: number;
  /** True when a fix run was active while the current head appeared (and was not stopped by takeover). */
  headAppearedDuringFactoryRun: boolean;
  hasFreshHumanReview: boolean;
  hasViewerNonApprovalReview: boolean;
  mergedFixPr: number | null;
}

export interface EvalContext {
  now: number;
  pr: PrSnapshot;
  config: FactoryConfig;
  state: FactoryRunState;
  params: Record<string, unknown>;
}

export type StateMutation =
  | { op: "set_reviewed_head"; sha: string | null }
  | { op: "set_head_seen"; at: number | null }
  | { op: "set_needs_you"; reason: string | null }
  | { op: "set_counter"; name: string; value: number }
  | { op: "inc_counter"; name: string; by?: number }
  | { op: "set_flag"; name: string; value: boolean | string | number | null }
  | { op: "record_factory_head"; sha: string }
  | { op: "patch_ci"; patch: Partial<CiTrackingState> };

export type NodeSideEffect =
  | { type: "notify"; event: FactoryEventKind; why: string; slot?: string }
  | { type: "ci_ping"; key: string; why: string }
  | { type: "post_babysit_comment"; headline: string; detail: string; lines?: string[] }
  | { type: "slack_babysit"; headline: string; detail: string };

export type EdgeResult =
  | {
      to: string;
      params?: Record<string, unknown>;
      mutations?: StateMutation[];
      effects?: NodeSideEffect[];
      /** Force execution past settle waits or round caps when explicitly triggered. */
      force?: boolean;
      /** Launch target as a background node without changing currentNode. */
      background?: boolean;
    }
  | {
      stop: true;
      mutations?: StateMutation[];
      effects?: NodeSideEffect[];
    }
  | {
      switchWorkflow: string;
      entry?: string;
      params?: Record<string, unknown>;
      mutations?: StateMutation[];
      effects?: NodeSideEffect[];
    };

export interface ForkBranch {
  id: string;
  node: string;
  params?: Record<string, unknown>;
}

export type ReloadPolicy = "requeue" | "fail" | "drop";

export interface AgentNodeDef {
  kind: "agent";
  id: string;
  executor: string;
  slot: string | ((ctx: EvalContext) => string);
  column: BoardStage | "keep";
  writes?: boolean;
  background?: boolean;
  concurrencyGroup?: string;
  onReload?: ReloadPolicy;
  params?: (ctx: EvalContext) => Record<string, unknown>;
  onDone: (output: unknown, ctx: EvalContext) => EdgeResult;
  onFail: (error: string, ctx: EvalContext) => EdgeResult;
}

export interface ForkNodeDef {
  kind: "fork";
  id: string;
  column?: BoardStage | "keep";
  background?: boolean;
  mode?: "all" | "any";
  branches: (ctx: EvalContext) => ForkBranch[];
  join: string;
}

export interface JoinNodeDef {
  kind: "join";
  id: string;
  column?: BoardStage | "keep";
  next: (results: Record<string, BranchOutcome>, ctx: EvalContext) => EdgeResult;
}

export interface WaitNodeDef {
  kind: "wait";
  id: string;
  column: BoardStage;
  waitKind: "grace" | "settle" | "bot_settle" | "custom";
  until: (ctx: EvalContext) => number | null;
  onReady: (ctx: EvalContext) => EdgeResult;
}

export interface DecisionNodeDef {
  kind: "decision";
  id: string;
  decide: (ctx: EvalContext) => EdgeResult;
}

export interface IdleNodeDef {
  kind: "idle";
  id: string;
  column: BoardStage;
  watchCi?: boolean | ((ctx: EvalContext) => boolean);
  /** Optional background action to run immediately on entering this idle state (e.g. starting CI babysit). */
  onEnter?: (ctx: EvalContext) => EdgeResult | null;
}

export type NodeDef = AgentNodeDef | ForkNodeDef | JoinNodeDef | WaitNodeDef | DecisionNodeDef | IdleNodeDef;

export interface WorkflowDef {
  id: string;
  entry: string;
  nodes: Record<string, NodeDef>;
  /** Evaluated on external tick / signal events (sync, human review, bot threads, CI). */
  onTick?: (ctx: EvalContext) => EdgeResult | null;
  /** Evaluated when the user drags a card to a column or invokes a manual move. */
  onMove?: (to: BoardStage, ctx: EvalContext) => { action: "remove" } | EdgeResult | null;
  /** Evaluated before any agent node starts: the edge the card takes instead when no agent may start on this PR now, or null to start it. */
  beforeStart?: (ctx: EvalContext) => EdgeResult | null;
  /** Evaluated when an agent node could not start (its executor threw before its thread took the turn), in place of the node's onFail. */
  onStartFailed?: (node: AgentNodeDef, error: string, ctx: EvalContext) => EdgeResult;
  /** Evaluated when takeover is released. */
  onRelease?: (headMoved: boolean, interrupted: TakeoverState["interrupted"], ctx: EvalContext) => EdgeResult | null;
  /** Projects the card's board column from current state (optional override over default column lookup). */
  projectColumn?: (state: FactoryRunState, pr: PrSnapshot) => BoardStage | null;
}

export type FactoryEvent =
  | { type: "tick"; force?: boolean }
  | { type: "head_moved"; headSha: string; baseSha: string }
  | { type: "node_started"; nodeRunId: string }
  | { type: "node_completed"; nodeRunId: string; output: unknown }
  /** atStart: the node never started, so the run is aborted like a stopped node and the workflow's onStartFailed decides. */
  | { type: "node_failed"; nodeRunId: string; error: string; atStart?: boolean }
  | { type: "timer_fired"; nodeRunId: string }
  | { type: "card_moved"; to: BoardStage }
  | { type: "manual_node"; nodeId: string; params?: Record<string, unknown>; resetLoop?: boolean }
  | { type: "hold"; by: "you" | "worktree"; note: string }
  | { type: "release"; headMoved: boolean }
  | { type: "reload_lost"; nodeRunId: string; reason: string };

export type FactoryEffect =
  | { type: "start_node"; nodeRun: ActiveNodeRun }
  | { type: "stop_node"; nodeRunId: string; slot?: string; reason: string }
  | { type: "schedule_timer"; nodeRunId: string; wakeAt: number }
  | { type: "cancel_timer"; nodeRunId: string }
  | { type: "notify"; event: FactoryEventKind; why: string; slot?: string }
  | { type: "ci_ping"; key: string; why: string }
  | { type: "post_babysit_comment"; headline: string; detail: string; lines?: string[] }
  | { type: "slack_babysit"; headline: string; detail: string }
  | { type: "publish_board" }
  | { type: "remove_pipeline" };

export const m = {
  reviewedHead: (sha: string | null): StateMutation => ({ op: "set_reviewed_head", sha }),
  headSeen: (at: number | null): StateMutation => ({ op: "set_head_seen", at }),
  needsYou: (reason: string | null): StateMutation => ({ op: "set_needs_you", reason }),
  setCounter: (name: string, value: number): StateMutation => ({ op: "set_counter", name, value }),
  incCounter: (name: string, by = 1): StateMutation => ({ op: "inc_counter", name, by }),
  setFlag: (name: string, value: boolean | string | number | null): StateMutation => ({ op: "set_flag", name, value }),
  factoryHead: (sha: string): StateMutation => ({ op: "record_factory_head", sha }),
  patchCi: (patch: Partial<CiTrackingState>): StateMutation => ({ op: "patch_ci", patch }),
};
