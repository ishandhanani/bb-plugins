// Shared interfaces between server.ts and the factory/ subsystem, keeping
// factory/ decoupled from server.ts closures.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ChangedFile, GhPr, GhThread } from "../host-contract.ts";
import type { BoardStage } from "../board-spec.ts";
import type { FactoryConfig } from "./graph.ts";
import type { FactoryFiles, ResolvedSkills, SkillFile, SkillStage } from "../factory-prompts.ts";

export interface ReviewRow {
  id: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  state: string;
  is_draft: number;
  url: string;
  author: string | null;
  base_ref: string;
  head_ref: string;
  head_sha: string;
  base_sha: string;
  additions: number;
  deletions: number;
  changed_files: number;
  review_decision: string | null;
  mergeable: string | null;
  labels_json: string;
  checks_json: string;
  reviewers_json: string;
  assignees_json: string;
  commits_json: string;
  gh_created_at: string;
  worktree: string;
  environment_id: string | null;
  host_id: string;
  repo_path: string;
  project_id: string | null;
  gh_updated_at: string;
  synced_at: number;
  created_at: number;
  updated_at: number;
}

export interface RoundRow {
  review_id: string;
  round: number;
  base_sha: string;
  head_sha: string;
  status: string;
  summary: string | null;
  high_value: number | null;
  review_url: string | null;
  raw: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
  kind: string | null;
  perf: string | null;
  perf_url: string | null;
  skills_json: string | null;
  model: string | null;
}

export interface FindingRow {
  id: string;
  review_id: string;
  round: number;
  path: string;
  line: number;
  start_line: number | null;
  severity: string;
  title: string;
  body: string;
  suggestion: string | null;
  status: string;
  note: string | null;
  inline: number;
  updated_at: number;
  source: string | null;
}

export interface FixRunRow {
  review_id: string;
  run: number;
  kind: string;
  trigger: string;
  head_before: string;
  head_after: string | null;
  status: string;
  summary: string | null;
  items_json: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
  phase: string | null;
  checks: number;
  check_json: string | null;
}

export interface LearnJobRow {
  review_id: string;
  thread_id: string | null;
  status: string;
  result_json: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface FactoryThreadRow {
  review_id: string;
  slot: string;
  thread_id: string;
  provider_id: string;
  environment_id: string | null;
  node_run_id: string | null;
  intro_hash: string | null;
  created_at: number;
}

export interface FactoryRunRow {
  review_id: string;
  workflow_id: string;
  state_json: string;
  updated_at: number;
}

export interface FixRunView {
  run: number;
  kind: string;
  trigger: string;
  status: string;
  summary: string | null;
  items: { url: string; author: string; verdict: string; reason: string; commit?: string | null }[];
  error: string | null;
  headBefore: string;
  headAfter: string | null;
  threadId: string | null;
  phase: string | null;
  check: { summary: string; verdicts: { commit: string; verdict: string; reason: string }[] } | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface FactorySettings {
  config: FactoryConfig;
  defaultProvider: string;
  hideSeatThreads: boolean;
  threadSection: string;
  worktreesDir: string;
  autoAiReview: boolean;
  aiReviewProvider: string;
  aiReviewModel: string;
  aiReviewConcurrency: number;
  aiReviewSkills: string;
  aiReviewEmpirical: boolean;
  factoryReasoning: string;
  finalPassProvider: string;
  finalPassModel: string;
  finalPassReasoning: string;
  babysitProvider: string;
  babysitModel: string;
  babysitReasoning: string;
  fixerProvider: string;
  fixerModel: string;
  checkModel: string;
  deslopModel: string;
  takeoverIdleMinutes: number;
  needsYouInDescription: boolean;
  reviewBots: string;
  slackWebhookUrl: string;
  slackMention: string;
  eventWebhookUrl: string;
  eventWebhookSecret: string;
}

export interface SlotSpec {
  slot: string;
  title: string;
  intro: (row: ReviewRow) => string;
  providerId: string;
  model: string;
  reasoningLevel?: string;
  replaceOnIntroChange: boolean;
  /** Always spawn a fresh thread (archiving the previous one for this slot). */
  freshThread?: boolean;
  shared?: boolean;
  writes?: boolean;
  visible?: boolean;
  workspace?: (row: ReviewRow) => string | null;
}

export interface BranchTarget {
  worktree: string;
  remote: string;
  baseRemote: string;
}

export interface HostBridge {
  call<M extends string>(method: M, input: Record<string, unknown>, opts: { hostId: string; timeoutMs?: number }): Promise<any>;
}

/** Narrow host & server capabilities injected into the factory subsystem. */
export interface FactoryHostDeps {
  bb: BbPluginApi;
  host: HostBridge;
  settings: FactorySettings;
  factoryFiles: FactoryFiles;
  newId: () => string;
  simpleHash: (text: string) => string;
  errorMessage: (cause: unknown) => string;
  parseJson: <T>(json: string | null, fallback: T) => T;
  getReview: (reviewId: string) => ReviewRow | undefined;
  requireReview: (reviewId: string) => ReviewRow;
  allReviews: () => ReviewRow[];
  syncReview: (reviewId: string) => Promise<{ headChanged: boolean }>;
  refreshThreads: (row: ReviewRow) => Promise<GhThread[]>;
  cachedThreads: (row: ReviewRow) => GhThread[];
  hasCachedThreads: (reviewId: string) => boolean;
  setConversationCache: (reviewId: string, json: string, fetchedAt: number) => void;
  deleteBoardStage: (reviewId: string) => void;
  githubStage: (row: ReviewRow) => BoardStage | null;
  summarizeCard: (row: ReviewRow) => {
    stage: BoardStage | null;
    checks: { total: number; passed: number; failed: number; pending: number };
    failingChecks: { name: string; url: string | null }[];
    factory: unknown;
  };
  publish: (reviewId: string, what: string) => void;
  chatProjectId: (row: ReviewRow) => Promise<string>;
  sectionId: () => Promise<string | null>;
  primaryHostId: () => Promise<string>;
  sharedWorkspace: (row: ReviewRow, projectId: string) => Promise<{ key: string; environmentId: string | null; path: string }>;
  waitForEnvironment: (threadId: string, timeoutMs?: number) => Promise<string | null>;
  getSharedEnv: (key: string) => string | undefined;
  setSharedEnv: (key: string, environmentId: string) => void;
  allSharedEnvs: () => { key: string; environment_id: string }[];
  getSlackKv: (key: string) => string | undefined;
  setSlackKv: (key: string, value: string) => void;
  slackReply: (reviewId: string, message: { text: string; blocks: Record<string, unknown>[] }, key?: string) => Promise<void>;
  slackMe: () => string | null;
  isBot: (login: string) => boolean;
  botNames: () => Set<string>;
  checkOk: Set<string>;
  checkFailed: Set<string>;
  mapPromptText: string;
}

export interface SkillsResult {
  block: string;
  found: ResolvedSkills;
  files: SkillFile[];
}

export interface NodeExecContext {
  reviewId: string;
  row: ReviewRow;
  nodeRunId: string;
  nodeId: string;
  slot: string;
  headSha: string;
  baseSha: string;
  params: Record<string, unknown>;
  /** Send a prompt to a named thread slot, returning the threadId and provider/model actually used. */
  sendSlot: (spec: SlotSpec, prompt: string, opts?: { fallback?: SlotSpec; title?: string }) => Promise<{ threadId: string; providerId: string; model: string }>;
  stageSkills: (stage: SkillStage, changedPaths: string[], jobId: string, sha?: string | null) => Promise<SkillsResult>;
  ensureBranchWorktree: (row: ReviewRow) => Promise<BranchTarget>;
  getBranchTarget: (reviewId: string) => BranchTarget | undefined;
  ensurePrAnchor: (row: ReviewRow, environmentId: string, worktree: string) => Promise<void>;
  worktreeNow: (row: ReviewRow) => Promise<{ gone: boolean; text: string; clean: boolean; dirty: boolean; unpushed: number; yours: boolean; signature: string } | null>;
  notYours: (row: ReviewRow) => Promise<void>;
  worktreeTick: (row: ReviewRow) => Promise<boolean>;
  isMine: (row: ReviewRow) => boolean;
  canAct: (row: ReviewRow) => boolean;
  prLabel: (row: ReviewRow) => string;
  prWorkspace: (row: ReviewRow) => string | null;
  ciFailing: (row: ReviewRow) => { name: string; url: string | null }[];
  submitFindings: (
    row: ReviewRow,
    baseSha: string,
    headSha: string,
    files: ChangedFile[],
    findings: { severity: string; path: string; line: number; startLine: number | null; title: string; body: string; suggestion: string | null }[],
    round: number,
    body: (offDiff: { severity: string; path: string; line: number; startLine: number | null; title: string; body: string; suggestion: string | null }[]) => string,
    perf?: boolean,
  ) => Promise<{ url: string | null; inline: { severity: string; path: string; line: number; startLine: number | null; title: string; body: string; suggestion: string | null }[] }>;
  resolveFindingThreads: (row: ReviewRow, atSha: string) => Promise<number>;
  postDeslopReport: (row: ReviewRow, run: number) => Promise<string | null>;
  slackFixRun: (row: ReviewRow, run: number) => void;
  mergedFix: (row: ReviewRow, numbers: number[]) => Promise<number | null>;
  syncAfterPush: (row: ReviewRow, headBefore: string, expectedPushed: boolean, isSync: boolean) => Promise<ReviewRow>;
  isTaken: (reviewId: string) => boolean;
}

export interface NodeExecutor {
  fence: string;
  start(ctx: NodeExecContext): Promise<void>;
  complete(ctx: NodeExecContext, text: string | null, error: string | null): Promise<unknown>;
  onAbort?(ctx: NodeExecContext, reason: string): Promise<void>;
}

export type { ChangedFile, GhPr, GhThread };
