// SQLite storage for the Review Graph factory. Append-only migrations keep
// compatibility with bb.storage.migrate's hash check on existing databases.
import type Database from "better-sqlite3";
import type { FactoryRunState } from "./graph.ts";
import type { FactoryRunRow, FactoryThreadRow, FindingRow, FixRunRow, LearnJobRow, RoundRow } from "./types.ts";

export const FACTORY_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS factory_runs (
     review_id TEXT PRIMARY KEY,
     workflow_id TEXT NOT NULL,
     state_json TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS factory_threads (
     review_id TEXT NOT NULL,
     slot TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     provider_id TEXT NOT NULL,
     environment_id TEXT,
     node_run_id TEXT,
     intro_hash TEXT,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (review_id, slot)
   )`,
  `CREATE INDEX IF NOT EXISTS factory_threads_by_thread ON factory_threads (thread_id)`,
  // A card of someone else's PR dragged into Babysit before babysit-only existed rests at the babysit node review_loop
  // used to have. That drag is what babysit-only means, so the card carries on in that workflow.
  `UPDATE factory_runs SET workflow_id = 'babysit_only', state_json = json_set(state_json, '$.workflowId', 'babysit_only')
   WHERE workflow_id = 'review_loop' AND json_extract(state_json, '$.currentNode') = 'babysit'`,
];

export function createFactoryStore(db: Database.Database) {
  const q = {
    // -- Graph runs --
    run: db.prepare<[string], FactoryRunRow>(`SELECT * FROM factory_runs WHERE review_id = ?`),
    allRuns: db.prepare<[], FactoryRunRow>(`SELECT * FROM factory_runs`),
    saveRun: db.prepare<[string, string, string, number]>(
      `INSERT INTO factory_runs (review_id, workflow_id, state_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(review_id) DO UPDATE SET workflow_id = excluded.workflow_id, state_json = excluded.state_json, updated_at = excluded.updated_at`,
    ),
    deleteRun: db.prepare<[string]>(`DELETE FROM factory_runs WHERE review_id = ?`),

    // -- Generic thread slots (replaces ai_reviewers, fixers, checkers, babysitters) --
    thread: db.prepare<[string, string], FactoryThreadRow>(`SELECT * FROM factory_threads WHERE review_id = ? AND slot = ?`),
    threadsForReview: db.prepare<[string], FactoryThreadRow>(`SELECT * FROM factory_threads WHERE review_id = ?`),
    threadByThreadId: db.prepare<[string], FactoryThreadRow>(`SELECT * FROM factory_threads WHERE thread_id = ?`),
    activeThreads: db.prepare<[], FactoryThreadRow>(`SELECT * FROM factory_threads WHERE node_run_id IS NOT NULL`),
    upsertThread: db.prepare<[string, string, string, string, string | null, string | null, number]>(
      `INSERT INTO factory_threads (review_id, slot, thread_id, provider_id, environment_id, intro_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(review_id, slot) DO UPDATE SET
         thread_id = excluded.thread_id,
         provider_id = excluded.provider_id,
         environment_id = excluded.environment_id,
         intro_hash = excluded.intro_hash`,
    ),
    setThreadNodeRun: db.prepare<[string | null, string, string]>(`UPDATE factory_threads SET node_run_id = ? WHERE review_id = ? AND slot = ?`),
    clearThreadEnvironments: db.prepare<[string]>(`UPDATE factory_threads SET environment_id = NULL WHERE review_id = ?`),
    deleteThreadSlot: db.prepare<[string, string]>(`DELETE FROM factory_threads WHERE review_id = ? AND slot = ?`),
    deleteThreadsForReview: db.prepare<[string]>(`DELETE FROM factory_threads WHERE review_id = ?`),

    // -- Review rounds & findings (domain history) --
    rounds: db.prepare<[string], RoundRow>(`SELECT * FROM ai_rounds WHERE review_id = ? ORDER BY round ASC`),
    round: db.prepare<[string, number], RoundRow>(`SELECT * FROM ai_rounds WHERE review_id = ? AND round = ?`),
    lastRound: db.prepare<[string], RoundRow>(`SELECT * FROM ai_rounds WHERE review_id = ? ORDER BY round DESC LIMIT 1`),
    roundsByStatus: db.prepare<[string], RoundRow>(`SELECT * FROM ai_rounds WHERE status = ? ORDER BY started_at ASC`),
    insertRound: db.prepare<[string, number, string, string, number, string]>(
      `INSERT OR REPLACE INTO ai_rounds (review_id, round, base_sha, head_sha, status, started_at, kind) VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
    ),
    setRoundRunning: db.prepare<[number, string, number]>(`UPDATE ai_rounds SET status = 'running', error = NULL, started_at = ? WHERE review_id = ? AND round = ?`),
    setRoundStatus: db.prepare<[string, string | null, number | null, string, number]>(`UPDATE ai_rounds SET status = ?, error = ?, finished_at = ? WHERE review_id = ? AND round = ?`),
    setRoundPosted: db.prepare<[string, number, string | null, string, number, string, number]>(
      `UPDATE ai_rounds SET status = 'posted', summary = ?, high_value = ?, review_url = ?, raw = ?, error = NULL, finished_at = ? WHERE review_id = ? AND round = ?`,
    ),
    setRoundPerf: db.prepare<[string | null, string | null, string, number]>(`UPDATE ai_rounds SET perf = ?, perf_url = COALESCE(?, perf_url) WHERE review_id = ? AND round = ?`),
    setRoundHigh: db.prepare<[number, string, number]>(`UPDATE ai_rounds SET high_value = ? WHERE review_id = ? AND round = ?`),
    setRoundSkills: db.prepare<[string, string, number]>(`UPDATE ai_rounds SET skills_json = ? WHERE review_id = ? AND round = ?`),
    setRoundModel: db.prepare<[string, string, number]>(`UPDATE ai_rounds SET model = ? WHERE review_id = ? AND round = ?`),
    deleteRounds: db.prepare<[string]>(`DELETE FROM ai_rounds WHERE review_id = ?`),

    findings: db.prepare<[string], FindingRow>(`SELECT * FROM ai_findings WHERE review_id = ? ORDER BY round ASC, rowid ASC`),
    insertFinding: db.prepare<[string, string, number, string, number, number | null, string, string, string, string | null, number, number, string]>(
      `INSERT INTO ai_findings (id, review_id, round, path, line, start_line, severity, title, body, suggestion, status, inline, updated_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    ),
    setFindingStatus: db.prepare<[string, string, number, string]>(`UPDATE ai_findings SET status = ?, note = ?, updated_at = ? WHERE id = ?`),
    deleteFindings: db.prepare<[string]>(`DELETE FROM ai_findings WHERE review_id = ?`),

    // -- Fix runs (domain history for UI, needsYou, Slack, learn) --
    fixRuns: db.prepare<[string], FixRunRow>(`SELECT * FROM fix_runs WHERE review_id = ? ORDER BY run ASC`),
    fixRun: db.prepare<[string, number], FixRunRow>(`SELECT * FROM fix_runs WHERE review_id = ? AND run = ?`),
    insertFixRun: db.prepare<[string, number, string, string, string, number, string | null]>(
      `INSERT INTO fix_runs (review_id, run, kind, trigger, head_before, status, started_at, phase) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
    ),
    setFixRunPhase: db.prepare<[string, string, number]>(`UPDATE fix_runs SET phase = ? WHERE review_id = ? AND run = ?`),
    setFixRunWork: db.prepare<[string | null, string, string, string, number]>(`UPDATE fix_runs SET head_after = ?, summary = ?, items_json = ? WHERE review_id = ? AND run = ?`),
    setFixRunCheck: db.prepare<[string, string, number]>(`UPDATE fix_runs SET checks = checks + 1, check_json = ? WHERE review_id = ? AND run = ?`),
    setFixRunDone: db.prepare<[string | null, string, string, number, string, number]>(
      `UPDATE fix_runs SET status = 'done', head_after = ?, summary = ?, items_json = ?, finished_at = ? WHERE review_id = ? AND run = ?`,
    ),
    setFixRunFailed: db.prepare<[string, number, string, number]>(`UPDATE fix_runs SET status = 'failed', error = ?, finished_at = ? WHERE review_id = ? AND run = ?`),
    deleteFixRuns: db.prepare<[string]>(`DELETE FROM fix_runs WHERE review_id = ?`),

    // -- Post-merge learn jobs --
    learnJob: db.prepare<[string], LearnJobRow>(`SELECT * FROM learn_jobs WHERE review_id = ?`),
    learnJobByThread: db.prepare<[string], LearnJobRow>(`SELECT * FROM learn_jobs WHERE thread_id = ? AND status = 'running'`),
    saveLearnJob: db.prepare<[LearnJobRow]>(
      `INSERT OR REPLACE INTO learn_jobs (review_id, thread_id, status, result_json, error, started_at, finished_at) VALUES (@review_id, @thread_id, @status, @result_json, @error, @started_at, @finished_at)`,
    ),
  };

  function getState(reviewId: string): FactoryRunState | null {
    const row = q.run.get(reviewId);
    if (row === undefined) return null;
    try {
      return JSON.parse(row.state_json) as FactoryRunState;
    } catch {
      return null;
    }
  }

  function saveState(state: FactoryRunState): void {
    q.saveRun.run(state.reviewId, state.workflowId, JSON.stringify(state), state.updatedAt);
  }

  function allStates(): FactoryRunState[] {
    const out: FactoryRunState[] = [];
    for (const row of q.allRuns.all()) {
      try {
        out.push(JSON.parse(row.state_json) as FactoryRunState);
      } catch {
        // skip corrupted row
      }
    }
    return out;
  }

  function removeReview(reviewId: string): void {
    q.deleteRun.run(reviewId);
    q.deleteThreadsForReview.run(reviewId);
    q.deleteRounds.run(reviewId);
    q.deleteFindings.run(reviewId);
    q.deleteFixRuns.run(reviewId);
  }

  return { q, getState, saveState, allStates, removeReview };
}

export type FactoryStore = ReturnType<typeof createFactoryStore>;
