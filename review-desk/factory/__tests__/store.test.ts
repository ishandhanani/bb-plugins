import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { createRunState, dispatch, projectColumn } from "../engine.ts";
import type { FactoryConfig, PrSnapshot } from "../graph.ts";
import { FACTORY_MIGRATIONS, createFactoryStore } from "../store.ts";
import { WORKFLOWS } from "../workflows.ts";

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

const PR: PrSnapshot = {
  reviewId: "rev_db_1",
  owner: "ai-dynamo",
  repo: "dynamo",
  number: 42,
  state: "OPEN",
  headSha: "aaaa1111",
  baseSha: "00001111",
  baseRef: "main",
  mine: true,
  loginKnown: true,
  githubStage: "unreviewed",
  hasProject: true,
  canAct: true,
  conflicting: false,
  pendingChecks: 0,
  failingChecks: [],
  openHumanThreads: 0,
  openBotThreads: 0,
  openNitThreads: 0,
  unansweredBotThreads: 0,
  newestUnansweredBotAt: null,
  unresolvedAsks: 0,
  botCheckRunning: false,
  postedRounds: 0,
  lastRound: null,
  prevPostedHigh: null,
  fullRoundCount: 0,
  lastFullRoundHead: null,
  triedThreadsAtHead: false,
  lastThreadsRunAt: null,
  triedSyncAtHead: false,
  hasDeslopRun: false,
  consecutiveCiFixes: 0,
  headAppearedDuringFactoryRun: false,
  hasFreshHumanReview: false,
  hasViewerNonApprovalReview: false,
  mergedFixPr: null,
};

function setupDb(): Database.Database {
  const db = new Database(":memory:");
  // Domain history tables created by server.ts migrations + new factory tables.
  db.exec(`
    CREATE TABLE ai_rounds (review_id TEXT NOT NULL, round INTEGER NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, high_value INTEGER, review_url TEXT, raw TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, kind TEXT, perf TEXT, perf_url TEXT, skills_json TEXT, model TEXT, PRIMARY KEY (review_id, round));
    CREATE TABLE ai_findings (id TEXT PRIMARY KEY, review_id TEXT NOT NULL, round INTEGER NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, start_line INTEGER, severity TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, suggestion TEXT, status TEXT NOT NULL, note TEXT, inline INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, source TEXT);
    CREATE TABLE fix_runs (review_id TEXT NOT NULL, run INTEGER NOT NULL, kind TEXT NOT NULL, trigger TEXT NOT NULL, head_before TEXT NOT NULL, head_after TEXT, status TEXT NOT NULL, summary TEXT, items_json TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, phase TEXT, checks INTEGER NOT NULL DEFAULT 0, check_json TEXT, PRIMARY KEY (review_id, run));
    CREATE TABLE learn_jobs (review_id TEXT PRIMARY KEY, thread_id TEXT, status TEXT NOT NULL, result_json TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER);
  `);
  for (const sql of FACTORY_MIGRATIONS) db.exec(sql);
  return db;
}

describe("factory SQLite store", () => {
  it("persists graph run state and supports dynamic thread slots for any node", () => {
    const db = setupDb();
    const store = createFactoryStore(db);

    const { state } = createRunState(WORKFLOWS, "author_loop", PR, CONFIG, 1_000_000);
    store.saveState(state);

    const loaded = store.getState(PR.reviewId);
    assert.deepEqual(loaded, state);

    // Register arbitrary custom slots (e.g. parallel multi-model reviewers) without schema changes.
    store.q.upsertThread.run(PR.reviewId, "reviewer:claude", "thr_claude", "claude-code", "env_1", "hash_a", 1000);
    store.q.upsertThread.run(PR.reviewId, "reviewer:codex", "thr_codex", "codex", "env_1", "hash_b", 1000);
    store.q.setThreadNodeRun.run("nr_1", PR.reviewId, "reviewer:claude");
    store.q.setThreadNodeRun.run("nr_2", PR.reviewId, "reviewer:codex");

    assert.equal(store.q.threadByThreadId.get("thr_codex")?.slot, "reviewer:codex");
    assert.equal(store.q.threadByThreadId.get("thr_codex")?.node_run_id, "nr_2");
    assert.equal(store.q.activeThreads.all().length, 2);

    store.removeReview(PR.reviewId);
    assert.equal(store.getState(PR.reviewId), null);
    assert.equal(store.q.threadsForReview.all(PR.reviewId).length, 0);
    db.close();
  });

  it("carries a card dragged into Babysit before babysit-only existed over to the babysit_only workflow", () => {
    const db = setupDb();
    const store = createFactoryStore(db);
    const theirs = (reviewId: string): PrSnapshot => ({ ...PR, reviewId, mine: false, canAct: false });
    const at = (workflowId: string, pr: PrSnapshot, entry: string) => createRunState(WORKFLOWS, workflowId, pr, CONFIG, 1_000_000, { entry }).state;

    // review_loop had a babysit node that only a drag reached; the state of such a card, as it was saved.
    const draggedBefore = { ...at("review_loop", theirs("rev_dragged"), "human_review"), currentNode: "babysit" };
    const yourReview = at("review_loop", theirs("rev_waiting"), "human_review");
    const loopEnd = at("author_loop", { ...PR, reviewId: "rev_mine" }, "babysit");
    for (const st of [draggedBefore, yourReview, loopEnd]) store.saveState(st);

    for (const sql of FACTORY_MIGRATIONS) db.exec(sql);

    const carried = store.getState("rev_dragged")!;
    assert.equal(carried.workflowId, "babysit_only");
    assert.equal(store.q.run.get("rev_dragged")?.workflow_id, "babysit_only");
    assert.deepEqual({ ...carried, workflowId: "review_loop" }, draggedBefore, "nothing else in the state changes");
    assert.equal(projectColumn(WORKFLOWS, carried, theirs("rev_dragged")), "babysit");
    // The carried state runs: CI care on a failing check, and no review of a push.
    const tick = dispatch(WORKFLOWS, carried, { type: "tick" }, { ...theirs("rev_dragged"), headSha: "bbbb2222", failingChecks: [{ name: "ci/test", url: null }] }, CONFIG, 9_000_000);
    assert.deepEqual(tick.effects.flatMap((e) => (e.type === "start_node" ? [e.nodeRun.nodeId] : [])), ["ci_babysit"]);

    // A card waiting in Your review, and your own PR in the loop's own Babysit, are left as they are.
    assert.deepEqual(store.getState("rev_waiting"), yourReview);
    assert.deepEqual(store.getState("rev_mine"), loopEnd);
    db.close();
  });
});
