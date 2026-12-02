import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { describe, it, mock } from "node:test";
import Database from "better-sqlite3";
import { loadFactoryFiles } from "../../factory-prompts.ts";
import { m, type FactoryConfig, type WorkflowDef } from "../graph.ts";
import { createCheckExecutor } from "../nodes/check.ts";
import { createFactory } from "../runner.ts";
import { FACTORY_MIGRATIONS, createFactoryStore } from "../store.ts";
import type { FactoryTelemetry } from "../telemetry.ts";
import type { FactoryHostDeps, NodeExecContext, ReviewRow } from "../types.ts";
import { noProjectReason } from "../workflows.ts";

const CONFIG: FactoryConfig = {
  maxRounds: 6,
  settleMs: 600_000,
  botSettleMs: 600_000,
  startDelayMs: 0,
  maxBabysitPasses: 10,
  perfReview: true,
  deslopStage: true,
  checkCommits: true,
  authorPipeline: true,
};

const ERROR = "HTTP 400: Personal project threads must use a personal workspace";

function setupDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE ai_rounds (review_id TEXT NOT NULL, round INTEGER NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, high_value INTEGER, review_url TEXT, raw TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, kind TEXT, perf TEXT, perf_url TEXT, skills_json TEXT, model TEXT, PRIMARY KEY (review_id, round));
    CREATE TABLE ai_findings (id TEXT PRIMARY KEY, review_id TEXT NOT NULL, round INTEGER NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, start_line INTEGER, severity TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, suggestion TEXT, status TEXT NOT NULL, note TEXT, inline INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, source TEXT);
    CREATE TABLE fix_runs (review_id TEXT NOT NULL, run INTEGER NOT NULL, kind TEXT NOT NULL, trigger TEXT NOT NULL, head_before TEXT NOT NULL, head_after TEXT, status TEXT NOT NULL, summary TEXT, items_json TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, phase TEXT, checks INTEGER NOT NULL DEFAULT 0, check_json TEXT, PRIMARY KEY (review_id, run));
    CREATE TABLE learn_jobs (review_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT NOT NULL, result_json TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER);
  `);
  for (const sql of FACTORY_MIGRATIONS) db.exec(sql);
  return db;
}

function makeRow(id: string, projectId: string | null): ReviewRow {
  return {
    id,
    owner: "ai-dynamo",
    repo: "dynamo",
    number: 42,
    title: "Add a scheduler",
    body: "",
    state: "OPEN",
    is_draft: 0,
    url: "https://github.com/ai-dynamo/dynamo/pull/42",
    author: "octocat",
    base_ref: "main",
    head_ref: "feature",
    head_sha: "aaaa1111",
    base_sha: "00001111",
    additions: 1,
    deletions: 0,
    changed_files: 1,
    review_decision: null,
    mergeable: "MERGEABLE",
    labels_json: "[]",
    checks_json: "[]",
    reviewers_json: "[]",
    assignees_json: "[]",
    commits_json: "[]",
    gh_created_at: "2026-01-01T00:00:00Z",
    worktree: "/wt/ai-dynamo__dynamo__42",
    environment_id: null,
    host_id: "host_1",
    repo_path: "/repos/dynamo",
    project_id: projectId,
    gh_updated_at: "2026-01-01T00:00:00Z",
    synced_at: 0,
    created_at: 0,
    updated_at: 0,
  };
}

/**
 * The factory's runner over an in-memory database, with a host on which no job can start: its first call for a job fails.
 * `answers` are host calls that succeed; `workflows` replaces the built-in graphs.
 */
function setupFactory(rows: ReviewRow[], opts: { answers?: Record<string, unknown>; workflows?: Record<string, WorkflowDef> } = {}) {
  const db = setupDb();
  const hostCalls: string[] = [];
  const pings: string[] = [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
  const deps = {
    bb: { log, sdk: {} },
    host: {
      call: async (method: string) => {
        hostCalls.push(method);
        if (method === "gh_viewer") return { login: "me" };
        if (method === "gh_conversation") return { reviews: [] };
        if (opts.answers !== undefined && method in opts.answers) return opts.answers[method];
        throw new Error(ERROR);
      },
    },
    settings: { config: CONFIG, aiReviewSkills: "", aiReviewConcurrency: 2, needsYouInDescription: false, slackWebhookUrl: "", eventWebhookUrl: "", worktreesDir: "", defaultProvider: "provider_1" },
    factoryFiles: loadFactoryFiles(fileURLToPath(new URL("../..", import.meta.url))),
    simpleHash: (text: string) => String(text.length),
    errorMessage: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    parseJson: <T>(json: string | null, fallback: T): T => (json === null ? fallback : (JSON.parse(json) as T)),
    mapPromptText: "",
    getReview: (id: string) => byId.get(id),
    requireReview: (id: string) => byId.get(id)!,
    allReviews: () => [...byId.values()],
    cachedThreads: () => [],
    setConversationCache: () => undefined,
    githubStage: () => "unreviewed",
    summarizeCard: () => ({ stage: "unreviewed", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, failingChecks: [], factory: null }),
    publish: () => undefined,
    primaryHostId: async () => "host_1",
    slackReply: async (_reviewId: string, message: { text: string }) => void pings.push(message.text),
    slackMe: () => null,
    isBot: () => false,
    botNames: () => new Set<string>(),
    checkOk: new Set(["success"]),
    checkFailed: new Set(["failure"]),
  } as unknown as FactoryHostDeps;
  const factory = createFactory(db, deps, opts.workflows);
  return { db, factory, hostCalls, pings };
}

/** Let the runner's promise chains run; its timers are mocked, so nothing here waits on a clock. */
async function settled(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(done(), "the runner did not settle");
}

describe("the runner, when a node cannot start", () => {
  it("closes the round the review executor opened, rests the card at the needs-you node, and does not retry on a tick", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const row = makeRow("rev_start", "proj_1");
    const { db, factory, hostCalls, pings } = setupFactory([row]);
    try {
      factory.start(row, true);
      await settled(() => factory.getState(row.id)?.currentNode === "human_review");

      // The round the executor inserted before its first host call is closed as failed, with the error: nothing shows as running.
      const rounds = factory.store.q.rounds.all(row.id);
      assert.deepEqual(rounds.map((r) => [r.round, r.status, r.error]), [[1, "failed", ERROR]]);
      assert.ok(rounds[0].finished_at !== null);
      const state = factory.getState(row.id)!;
      assert.equal(state.needsYou, `could not start the AI review: ${ERROR}`);
      assert.deepEqual(state.active, {});
      assert.equal(pings.length, 1, "told once");
      assert.match(pings[0], /could not start the AI review/);

      // A tick: no second attempt, no second ping.
      const attempts = hostCalls.filter((m) => m === "git_files").length;
      await factory.advance(row.id);
      assert.equal(hostCalls.filter((m) => m === "git_files").length, attempts);
      assert.equal(pings.length, 1);
      assert.equal(factory.getState(row.id)!.currentNode, "human_review");
    } finally {
      factory.dispose();
      mock.timers.reset();
      db.close();
    }
  });

  it("tries no job on a PR with no bb project, and starts the round by itself on the first tick after it has one", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const row = makeRow("rev_unhomed", null);
    const { db, factory, hostCalls, pings } = setupFactory([row]);
    try {
      factory.start(row, true);
      await settled(() => factory.getState(row.id)?.currentNode === "human_review");
      assert.equal(factory.getState(row.id)!.needsYou, noProjectReason(row));
      assert.deepEqual(factory.store.q.rounds.all(row.id), [], "no round was opened");
      assert.equal(hostCalls.includes("git_files"), false, "no job was tried");
      assert.equal(pings.length, 1);

      // Ticks while there is still no project: nothing.
      await factory.advance(row.id);
      assert.deepEqual(factory.store.q.rounds.all(row.id), []);
      assert.equal(pings.length, 1);

      // The sync attached a project (rehome sets project_id): the next tick starts round 1 with no command.
      row.project_id = "proj_1";
      await factory.advance(row.id);
      await settled(() => factory.store.q.rounds.all(row.id).length === 1 && hostCalls.includes("git_files"));
      assert.equal(factory.store.q.rounds.all(row.id)[0].round, 1);
    } finally {
      factory.dispose();
      mock.timers.reset();
      db.close();
    }
  });

  it("treats an executor that does not exist as a node that could not start", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const row = makeRow("rev_unknown", "proj_1");
    // Someone else's PR runs the workflow named review_loop; this one has a node no executor is registered for.
    const custom: WorkflowDef = {
      id: "review_loop",
      entry: "work",
      nodes: {
        work: { kind: "agent", id: "work", executor: "nope", slot: "r", column: "ai_review", onDone: () => ({ to: "ran" }), onFail: () => ({ to: "ran" }) },
        ran: { kind: "idle", id: "ran", column: "ai_review" },
        parked: { kind: "idle", id: "parked", column: "human_review" },
      },
      onStartFailed: (_node, error) => ({ to: "parked", mutations: [m.needsYou(error)] }),
    };
    const { db, factory } = setupFactory([row], { workflows: { review_loop: custom } });
    try {
      factory.start(row, true);
      await settled(() => Object.keys(factory.getState(row.id)?.active ?? { pending: true }).length === 0);
      const state = factory.getState(row.id)!;
      assert.deepEqual([state.currentNode, state.needsYou], ["parked", "unknown executor nope"]);
    } finally {
      factory.dispose();
      mock.timers.reset();
      db.close();
    }
  });

  it("keeps reasons about this machine out of the Waiting-on-the-author section", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const row = { ...makeRow("rev_mine", "proj_1"), author: "me" };
    const { db, factory } = setupFactory([row]);
    try {
      // The runner learns the gh login on its first timer; the PR is then your own.
      mock.timers.tick(0);
      await settled(() => factory.isMine(row));

      // The round cannot start: the card rests in Needs you with a reason about this machine, and the description gets nothing.
      factory.start(row, true);
      await settled(() => factory.getState(row.id)?.currentNode === "needs_you");
      assert.equal(factory.getState(row.id)!.needsYou, `could not start the AI review: ${ERROR}`);
      assert.equal(factory.needsYouPreview(row).block, null);

      // A reason about the PR is written, and so is CI the factory looked at and cannot fix.
      const state = factory.getState(row.id)!;
      const withCi = (note: string) => ({ ...state, needsYou: "the author's agent has 2 questions for you", ci: { ...state.ci, head: row.head_sha, outcome: "needs_human", note } });
      factory.store.saveState(withCi("the runner is out of disk"));
      const block = factory.needsYouPreview(row).block ?? "";
      assert.match(block, /the author's agent has 2 questions for you/);
      assert.match(block, /\[CI\]\(https:\/\/github\.com\/ai-dynamo\/dynamo\/pull\/42\/checks\): the runner is out of disk/);

      // A CI job that could not start is about this machine too: no CI item for it.
      factory.store.saveState(withCi(`could not start the CI babysitter: ${ERROR}`));
      const local = factory.needsYouPreview(row).block ?? "";
      assert.match(local, /the author's agent has 2 questions for you/);
      assert.doesNotMatch(local, /could not start|CI|Personal project/);
    } finally {
      factory.dispose();
      mock.timers.reset();
      db.close();
    }
  });

  it("drops the cached branch worktree when a PR's checkout changes, so the next job resolves it against the new one", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const row = makeRow("rev_target", "proj_1");
    const target = { worktree: "/wt/ai-dynamo__dynamo__42__branch", remote: "origin", baseRemote: "origin" };
    const { db, factory } = setupFactory([row], { answers: { gh_pr: { headOwner: "octocat", headRepo: "dynamo" }, branch_worktree: target } });
    try {
      assert.deepEqual(await factory.ensureBranchWorktree(row), target);
      assert.deepEqual(factory.getBranchTarget(row.id), target);
      // What rehome() calls when the review moves onto a project's checkout.
      factory.clearEnvironments(row.id);
      assert.equal(factory.getBranchTarget(row.id), undefined);
    } finally {
      factory.dispose();
      mock.timers.reset();
      db.close();
    }
  });
});

describe("the check executor", () => {
  it("closes its fix run when it is aborted, as the fixer's steps do", async () => {
    const db = setupDb();
    const store = createFactoryStore(db);
    const check = createCheckExecutor({ settings: {} } as unknown as FactoryHostDeps, store, {} as FactoryTelemetry);
    const row = makeRow("rev_check", "proj_1");
    store.q.insertFixRun.run(row.id, 1, "fix", "round:1", row.head_sha, 1000, "check");
    const told: number[] = [];
    const ctx = { reviewId: row.id, row, params: { run: 1 }, slackFixRun: (_row: ReviewRow, run: number) => void told.push(run), notYours: async () => undefined } as unknown as NodeExecContext;

    await check.onAbort!(ctx, ERROR);
    const run = store.q.fixRun.get(row.id, 1)!;
    assert.deepEqual([run.status, run.error], ["failed", ERROR]);
    assert.ok(run.finished_at !== null);
    assert.deepEqual(told, [1]);

    // A run that is already closed keeps its own error.
    await check.onAbort!(ctx, "a later stop");
    assert.equal(store.q.fixRun.get(row.id, 1)!.error, ERROR);
    db.close();
  });
});
