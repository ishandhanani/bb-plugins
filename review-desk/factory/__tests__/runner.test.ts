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
import type { FactoryHostDeps, GhThread, NodeExecContext, ReviewRow } from "../types.ts";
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
function setupFactory(rows: ReviewRow[], opts: { answers?: Record<string, unknown>; workflows?: Record<string, WorkflowDef>; threads?: GhThread[] } = {}) {
  const db = setupDb();
  const hostCalls: string[] = [];
  const pings: string[] = [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
  const deps = {
    // Every bb thread the runner asks about is alive and idle; no job can start, because the host refuses first.
    bb: { log, sdk: { threads: { get: async () => ({ status: "idle", archivedAt: null, deletedAt: null, latestAttentionAt: 0, lastReadAt: 0, updatedAt: 0 }) } } },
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
    cachedThreads: () => opts.threads ?? [],
    getSharedEnv: () => undefined,
    allSharedEnvs: () => [],
    setConversationCache: () => undefined,
    githubStage: () => "unreviewed",
    summarizeCard: () => ({ stage: "unreviewed", checks: { total: 0, passed: 0, failed: 0, pending: 0 }, failingChecks: [], factory: null }),
    publish: () => undefined,
    syncReview: async () => undefined,
    primaryHostId: async () => "host_1",
    slackReply: async (_reviewId: string, message: { text: string }) => void pings.push(message.text),
    slackMe: () => null,
    isBot: (author: string) => author.endsWith("[bot]"),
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

describe("the runner's card summary", () => {
  it("puts on the card the questions the Waiting-on-the-author section lists, and no reason of an earlier stop while a job runs", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const row = { ...makeRow("rev_asks", "proj_1"), author: "me" };
    const url = (n: number) => `${row.url}#discussion_r${n}`;
    const thread = (n: number, author: string, body: string, isResolved = false): GhThread => ({
      id: `thread_${n}`,
      isResolved,
      isOutdated: false,
      path: "src/gate.rs",
      line: n,
      originalLine: n,
      startLine: null,
      side: "RIGHT",
      comments: [{ id: `c_${n}`, databaseId: n, author, body, createdAt: "2026-01-01T00:00:00Z", url: url(n) }],
    });
    const threads = [
      thread(1, "octocat", "Rename this."),
      thread(2, "me", "**[WARNING] The gate reads the load twice** (AI review, round 1)\n\nIt reads it once per rank."),
      thread(3, "coderabbitai[bot]", "**Unused import**\n\nRemove it."),
      thread(4, "octocat", "Should this be a flag?"),
      thread(5, "octocat", "Is the default right?", true),
    ];
    const { db, factory } = setupFactory([row], { threads });
    try {
      mock.timers.tick(0);
      await settled(() => factory.isMine(row));
      factory.start(row, true);
      await settled(() => factory.getState(row.id)?.currentNode === "needs_you");

      // Runs since the last one a person's review started count; a question the agent later settled, one on a thread that is resolved, and a run still working do not.
      const run = db.prepare("INSERT INTO fix_runs (review_id, run, kind, trigger, head_before, status, items_json, started_at) VALUES (?, ?, 'fix', ?, ?, ?, ?, 0)");
      const item = (n: number, verdict: string, reason: string) => ({ url: url(n), author: "octocat", verdict, reason });
      run.run(row.id, 1, "round:1", row.head_sha, "done", JSON.stringify([item(1, "ASK", "Rename it to what?")]));
      run.run(row.id, 2, "human", row.head_sha, "done", JSON.stringify([item(1, "FIX", "renamed"), item(2, "ASK", "Keep the second read, or fold it into the first?"), item(3, "SKIP", "the import is used"), item(4, "ASK", "A flag changes the public API: your call"), item(5, "ASK", "Which default?")]));
      run.run(row.id, 3, "round:2", row.head_sha, "running", JSON.stringify([item(1, "ASK", "not finished")]));

      const questions = [
        { title: "WARNING: The gate reads the load twice", url: url(2), note: "Keep the second read, or fold it into the first?" },
        { title: "octocat: Should this be a flag?", url: url(4), note: "A flag changes the public API: your call" },
      ];
      const stopped = factory.factorySummary(row)!;
      assert.deepEqual(stopped.questions, questions);
      assert.deepEqual([stopped.needsYou, stopped.working], [`could not start the AI review: ${ERROR}`, []]);
      // The threads sidebar's folder for the PR says the same.
      factory.store.q.upsertThread.run(row.id, "fixer", "thr_fixer", "provider_1", null, null, 0);
      const folder = async () => (await factory.prThreads()).map((pr) => [pr.reviewId, pr.needsYou, pr.threads.map((t) => t.kind)]);
      assert.deepEqual(await folder(), [[row.id, `could not start the AI review: ${ERROR}`, ["fixer"]]]);

      // The PR description's section is written from the same list: the two questions, and the bot's thread that is still open.
      factory.store.saveState({ ...factory.getState(row.id)!, needsYou: "the author's agent has 2 questions for you" });
      const block = factory.needsYouPreview(row).block ?? "";
      assert.deepEqual(
        block.split("\n").filter((line) => line.startsWith("- ")),
        [
          `- [WARNING: The gate reads the load twice](${url(2)}): Keep the second read, or fold it into the first?`,
          `- [coderabbitaibot: Unused import](${url(3)}): still open after the author's agent answered: the import is used`,
          `- [octocat: Should this be a flag?](${url(4)}): A flag changes the public API: your call`,
        ],
      );
      assert.match(block, /The PR factory stopped at `aaaa111`: the author's agent has 2 questions for you\./);

      // A fix run starts with that reason still stored: the card says what runs and what is asked, and nothing needs you.
      const state = factory.getState(row.id)!;
      const fix = { id: "nr_9", nodeId: "fix_work", executor: "fix_work", slot: "fixer", status: "running" as const, headSha: row.head_sha, baseSha: row.base_sha, params: { kind: "fix", trigger: "round:2" }, startedAt: 0, writes: true };
      factory.store.saveState({ ...state, currentNode: "fix_work", active: { [fix.id]: fix } });
      const working = factory.factorySummary(row)!;
      assert.deepEqual([working.needsYou, working.working.map((j) => [j.kind, j.phase, j.queued, j.background]), working.questions], [null, [["fix", "work", false, false]], questions]);
      const shown = factory.showSummary(row).text.split("\n")[0];
      assert.match(shown, /node: fix_work, active: fix_work\[running\]\); 2 questions for you$/);
      assert.doesNotMatch(shown, /needs you/);
      assert.deepEqual(await folder(), [[row.id, null, ["fixer"]]], "the sidebar does not show the stored reason while the fix run works");
      // The section keeps its questions, and no longer says the factory stopped.
      const during = factory.needsYouPreview(row).block ?? "";
      assert.deepEqual(during.split("\n").filter((line) => line.startsWith("- ")), block.split("\n").filter((line) => line.startsWith("- ")));
      assert.doesNotMatch(during, /The PR factory stopped/);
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

describe("factory hold and release", () => {
  it("ignores hold and release invoked from one of the PR's own factory threads", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const row = { ...makeRow("rev_self_hold", "proj_1"), author: "me" };
    const { db, factory } = setupFactory([row]);
    try {
      mock.timers.tick(0);
      await settled(() => factory.isMine(row));
      factory.start(row, true);
      await settled(() => factory.getState(row.id)?.currentNode === "needs_you");

      factory.store.q.upsertThread.run(row.id, "fixer", "thr_fixer_own", "provider_1", null, null, 0);

      // The PR's own fixer thread running `bb review-desk hold` must not take over or stop the PR.
      const ignoredHold = await factory.hold(row, "you", "you took it over", "thr_fixer_own");
      assert.match(ignoredHold, /^Ignored: this thread is a Review Desk factory agent/);
      assert.equal(factory.getState(row.id)?.taken, null);

      // An external thread (user session) still holds normally.
      const held = await factory.hold(row, "you", "you took it over", "thr_user_session");
      assert.match(held, /The factory is off/);
      assert.equal(factory.getState(row.id)?.taken?.by, "you");

      // The PR's own fixer thread cannot release a user's hold either.
      const ignoredRelease = await factory.release(row, "you handed it back", "thr_fixer_own");
      assert.match(ignoredRelease, /^Ignored: this thread is a Review Desk factory agent/);
      assert.equal(factory.getState(row.id)?.taken?.by, "you");

      // The external thread can release it.
      const released = await factory.release(row, "you handed it back", "thr_user_session");
      assert.match(released, /The factory has/);
      assert.equal(factory.getState(row.id)?.taken, null);
    } finally {
      factory.dispose();
      mock.timers.reset();
      db.close();
    }
  });
});
