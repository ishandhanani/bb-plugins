import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRunState, dispatch, projectColumn } from "../engine.ts";
import { m, type FactoryConfig, type PrSnapshot, type WorkflowDef } from "../graph.ts";

const CONFIG: FactoryConfig = {
  maxRounds: 6,
  settleMs: 10 * 60_000,
  botSettleMs: 10 * 60_000,
  startDelayMs: 10_000,
  maxBabysitPasses: 10,
  perfReview: true,
  deslopStage: true,
  checkCommits: true,
  authorPipeline: true,
};

function makePr(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    reviewId: "rev_1",
    owner: "ai-dynamo",
    repo: "dynamo",
    number: 19728,
    state: "OPEN",
    headSha: "aaaaaaa1111111",
    baseSha: "00000001111111",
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
    ...overrides,
  };
}

describe("Review Graph engine primitives", () => {
  it("runs parallel fork (mode=all) with multi-step branch chains and joins merged results", () => {
    const parallelWorkflow: WorkflowDef = {
      id: "parallel_review",
      entry: "fanout",
      nodes: {
        fanout: {
          kind: "fork",
          id: "fanout",
          column: "ai_review",
          mode: "all",
          branches: () => [
            { id: "claude", node: "review_claude" },
            { id: "codex", node: "review_codex" },
          ],
          join: "merge",
        },
        review_claude: {
          kind: "agent",
          id: "review_claude",
          executor: "review",
          slot: "reviewer:claude",
          column: "ai_review",
          onDone: (out) => ((out as { perf?: boolean }).perf ? { to: "perf_claude" } : { stop: true }),
          onFail: () => ({ stop: true }),
        },
        perf_claude: {
          kind: "agent",
          id: "perf_claude",
          executor: "perf",
          slot: "reviewer:claude",
          column: "ai_review",
          onDone: () => ({ stop: true }),
          onFail: () => ({ stop: true }),
        },
        review_codex: {
          kind: "agent",
          id: "review_codex",
          executor: "review",
          slot: "reviewer:codex",
          column: "ai_review",
          onDone: () => ({ stop: true }),
          onFail: () => ({ stop: true }),
        },
        merge: {
          kind: "join",
          id: "merge",
          column: "ai_review",
          next: (results) => {
            const total = Object.values(results).reduce((acc, r) => acc + (r.ok ? Number((r.output as { findings: number }).findings) : 0), 0);
            return total > 0
              ? { to: "fix", mutations: [m.setCounter("merged_findings", total)] }
              : { to: "done", mutations: [m.setCounter("merged_findings", 0)] };
          },
        },
        fix: {
          kind: "agent",
          id: "fix",
          executor: "fix_work",
          slot: "fixer",
          column: "fixing",
          writes: true,
          onDone: () => ({ to: "done" }),
          onFail: () => ({ to: "done" }),
        },
        done: { kind: "idle", id: "done", column: "babysit" },
      },
    };

    const wf = { parallel_review: parallelWorkflow };
    const pr = makePr();
    const t0 = 1_000_000;

    // Fork starts both reviewer branches concurrently on distinct slots.
    const r0 = createRunState(wf, "parallel_review", pr, CONFIG, t0);
    const starts = r0.effects.filter((e) => e.type === "start_node");
    assert.equal(starts.length, 2);
    assert.deepEqual(
      starts.map((e) => e.nodeRun.slot).sort(),
      ["reviewer:claude", "reviewer:codex"],
    );
    assert.equal(Object.keys(r0.state.forks).length, 1);
    assert.equal(projectColumn(wf, r0.state, pr), "ai_review");

    const claudeRun = starts.find((e) => e.nodeRun.slot === "reviewer:claude")!.nodeRun;
    const codexRun = starts.find((e) => e.nodeRun.slot === "reviewer:codex")!.nodeRun;

    // Claude finishes review and chains to perf_claude inside the same fork!
    const r1 = dispatch(wf, r0.state, { type: "node_completed", nodeRunId: claudeRun.id, output: { findings: 1, perf: true } }, pr, CONFIG, t0 + 100);
    assert.equal(Object.keys(r1.state.forks).length, 1);
    const perfStart = r1.effects.find((e) => e.type === "start_node");
    assert.ok(perfStart && perfStart.nodeRun.nodeId === "perf_claude");
    assert.equal(perfStart.nodeRun.forkId, claudeRun.forkId);
    assert.equal(perfStart.nodeRun.branchId, "claude");

    // Codex finishes -> still waiting for claude's perf branch.
    const r2 = dispatch(wf, r1.state, { type: "node_completed", nodeRunId: codexRun.id, output: { findings: 2 } }, pr, CONFIG, t0 + 200);
    assert.equal(Object.keys(r2.state.forks).length, 1);
    assert.equal(r2.effects.filter((e) => e.type === "start_node").length, 0);

    // Claude perf finishes -> join barrier fires and transitions to fix!
    const r3 = dispatch(wf, r2.state, { type: "node_completed", nodeRunId: perfStart.nodeRun.id, output: { findings: 3 } }, pr, CONFIG, t0 + 300);
    assert.equal(Object.keys(r3.state.forks).length, 0);
    assert.equal(r3.state.counters.merged_findings, 5);
    assert.equal(projectColumn(wf, r3.state, pr), "fixing");
    const fixStart = r3.effects.find((e) => e.type === "start_node");
    assert.ok(fixStart && fixStart.nodeRun.nodeId === "fix");
  });

  it("supports fork mode=any and stops remaining sibling branches on first completion", () => {
    const anyWf: WorkflowDef = {
      id: "race",
      entry: "fanout",
      nodes: {
        fanout: {
          kind: "fork",
          id: "fanout",
          mode: "any",
          branches: () => [
            { id: "fast", node: "worker_a" },
            { id: "slow", node: "worker_b" },
          ],
          join: "winner",
        },
        worker_a: { kind: "agent", id: "worker_a", executor: "review", slot: "a", column: "ai_review", onDone: () => ({ stop: true }), onFail: () => ({ stop: true }) },
        worker_b: { kind: "agent", id: "worker_b", executor: "review", slot: "b", column: "ai_review", onDone: () => ({ stop: true }), onFail: () => ({ stop: true }) },
        winner: {
          kind: "join",
          id: "winner",
          next: (results) => ({ to: "done", mutations: [m.setFlag("winner", Object.keys(results)[0] ?? null)] }),
        },
        done: { kind: "idle", id: "done", column: "babysit" },
      },
    };

    const wf = { race: anyWf };
    const pr = makePr();
    const r0 = createRunState(wf, "race", pr, CONFIG, 1000);
    const [a, b] = r0.effects.filter((e) => e.type === "start_node").map((e) => e.nodeRun);

    const r1 = dispatch(wf, r0.state, { type: "node_completed", nodeRunId: a.id, output: "ok" }, pr, CONFIG, 1500);
    assert.equal(r1.state.flags.winner, "fast");
    assert.equal(r1.state.currentNode, "done");
    const stops = r1.effects.filter((e) => e.type === "stop_node");
    assert.equal(stops.length, 1);
    assert.equal(stops[0].nodeRunId, b.id);
  });

  it("handles partial branch failure inside a fork and passes BranchOutcome to join", () => {
    const wfDef: WorkflowDef = {
      id: "partial",
      entry: "fanout",
      nodes: {
        fanout: {
          kind: "fork",
          id: "fanout",
          branches: () => [
            { id: "ok_branch", node: "n1" },
            { id: "bad_branch", node: "n2" },
          ],
          join: "join",
        },
        n1: { kind: "agent", id: "n1", executor: "review", slot: "s1", column: "ai_review", onDone: () => ({ stop: true }), onFail: () => ({ stop: true }) },
        n2: { kind: "agent", id: "n2", executor: "review", slot: "s2", column: "ai_review", onDone: () => ({ stop: true }), onFail: () => ({ stop: true }) },
        join: {
          kind: "join",
          id: "join",
          next: (results) => ({
            to: "done",
            mutations: [
              m.setFlag("okCount", Object.values(results).filter((r) => r.ok).length),
              m.setFlag("failCount", Object.values(results).filter((r) => !r.ok).length),
            ],
          }),
        },
        done: { kind: "idle", id: "done", column: "babysit" },
      },
    };
    const wf = { partial: wfDef };
    const pr = makePr();
    const r0 = createRunState(wf, "partial", pr, CONFIG, 1000);
    const [n1, n2] = r0.effects.filter((e) => e.type === "start_node").map((e) => e.nodeRun);
    const r1 = dispatch(wf, r0.state, { type: "node_failed", nodeRunId: n2.id, error: "timeout" }, pr, CONFIG, 1100);
    assert.equal(Object.keys(r1.state.forks).length, 1);
    const r2 = dispatch(wf, r1.state, { type: "node_completed", nodeRunId: n1.id, output: { ok: true } }, pr, CONFIG, 1200);
    assert.equal(r2.state.flags.okCount, 1);
    assert.equal(r2.state.flags.failCount, 1);
    assert.equal(r2.state.currentNode, "done");
  });

  it("supports workflow switching and reload policies (requeue, fail, drop)", () => {
    const wfA: WorkflowDef = {
      id: "a",
      entry: "step_requeue",
      nodes: {
        step_requeue: {
          kind: "agent",
          id: "step_requeue",
          executor: "review",
          slot: "r",
          column: "ai_review",
          concurrencyGroup: "review",
          onReload: "requeue",
          onDone: () => ({ switchWorkflow: "b" }),
          onFail: () => ({ to: "err" }),
        },
        err: { kind: "idle", id: "err", column: "human_review" },
      },
    };
    const wfB: WorkflowDef = {
      id: "b",
      entry: "step_drop",
      nodes: {
        step_drop: {
          kind: "agent",
          id: "step_drop",
          executor: "perf",
          slot: "p",
          column: "ai_review",
          onReload: "drop",
          onDone: () => ({ to: "done" }),
          onFail: () => ({ to: "done" }),
        },
        done: { kind: "idle", id: "done", column: "babysit" },
      },
    };
    const wfs = { a: wfA, b: wfB };
    const pr = makePr();
    const r0 = createRunState(wfs, "a", pr, CONFIG, 1000);
    const runA = Object.values(r0.state.active)[0];
    assert.equal(runA.status, "queued");

    const rStarted = dispatch(wfs, r0.state, { type: "node_started", nodeRunId: runA.id }, pr, CONFIG, 1050);
    assert.equal(rStarted.state.active[runA.id].status, "running");

    // Reload lost with onReload="requeue" puts it back in queued state and emits start_node.
    const rReload = dispatch(wfs, rStarted.state, { type: "reload_lost", nodeRunId: runA.id, reason: "reload" }, pr, CONFIG, 1100);
    assert.equal(rReload.state.active[runA.id].status, "queued");
    assert.ok(rReload.effects.some((e) => e.type === "start_node" && e.nodeRun.id === runA.id));

    // Completing step_requeue switches cleanly into workflow "b".
    const rSwitched = dispatch(wfs, rReload.state, { type: "node_completed", nodeRunId: runA.id, output: {} }, pr, CONFIG, 1200);
    assert.equal(rSwitched.state.workflowId, "b");
    const runB = Object.values(rSwitched.state.active)[0];
    assert.equal(runB.nodeId, "step_drop");

    // Reload lost with onReload="drop" removes active run without invoking onFail.
    const rDropped = dispatch(wfs, rSwitched.state, { type: "reload_lost", nodeRunId: runB.id, reason: "reload" }, pr, CONFIG, 1300);
    assert.equal(Object.keys(rDropped.state.active).length, 0);
  });

  it("throws on synchronous decision cycle to protect against infinite graph loops", () => {
    const cyclic: WorkflowDef = {
      id: "cyclic",
      entry: "a",
      nodes: {
        a: { kind: "decision", id: "a", decide: () => ({ to: "b" }) },
        b: { kind: "decision", id: "b", decide: () => ({ to: "a" }) },
      },
    };
    assert.throws(() => createRunState({ cyclic }, "cyclic", makePr(), CONFIG, 1000), /exceeded/);
  });

  it("asks the workflow before any agent starts, and takes its edge when it refuses", () => {
    const gated: WorkflowDef = {
      id: "gated",
      entry: "work",
      nodes: {
        work: { kind: "agent", id: "work", executor: "review", slot: "r", column: "ai_review", onDone: () => ({ to: "parked" }), onFail: () => ({ to: "parked" }) },
        sitter: { kind: "agent", id: "sitter", executor: "ci_babysit", slot: "b", column: "keep", background: true, onDone: () => ({ stop: true }), onFail: () => ({ stop: true }) },
        parked: { kind: "idle", id: "parked", column: "human_review" },
      },
      beforeStart: (ctx) => (ctx.pr.hasProject ? null : { to: "parked", mutations: [m.needsYou("no project")] }),
      onTick: () => ({ to: "sitter", background: true }),
    };
    const wf = { gated };
    const none = makePr({ hasProject: false });

    // Refused at the entry: nothing starts, nothing is left active, and the card rests where the workflow sent it.
    const r0 = createRunState(wf, "gated", none, CONFIG, 1000);
    assert.equal(r0.effects.some((e) => e.type === "start_node"), false);
    assert.deepEqual(r0.state.active, {});
    assert.deepEqual([r0.state.currentNode, r0.state.needsYou], ["parked", "no project"]);

    // The same for a job asked for by hand, and for a background node.
    const byHand = dispatch(wf, r0.state, { type: "manual_node", nodeId: "work" }, none, CONFIG, 1100);
    assert.equal(byHand.effects.some((e) => e.type === "start_node"), false);
    assert.deepEqual([byHand.state.currentNode, byHand.state.needsYou], ["parked", "no project"]);
    const tick = dispatch(wf, r0.state, { type: "tick" }, none, CONFIG, 1200);
    assert.equal(tick.effects.some((e) => e.type === "start_node"), false);
    assert.deepEqual(tick.state.active, {});

    // Not refused: the agent starts, and a job asked for by hand clears what the card was waiting on you for.
    const ok = dispatch(wf, r0.state, { type: "manual_node", nodeId: "work" }, makePr(), CONFIG, 1300);
    assert.deepEqual(ok.effects.flatMap((e) => (e.type === "start_node" ? [e.nodeRun.nodeId] : [])), ["work"]);
    assert.equal(ok.state.needsYou, null);
  });

  it("clears the reason a card stopped for when a foreground job or wait starts, and not for background work", () => {
    const stoppable: WorkflowDef = {
      id: "stoppable",
      entry: "parked",
      nodes: {
        parked: { kind: "idle", id: "parked", column: "human_review" },
        work: { kind: "agent", id: "work", executor: "fix_work", slot: "f", column: "fixing", writes: true, onDone: () => ({ to: "parked" }), onFail: () => ({ to: "parked" }) },
        wait: { kind: "wait", id: "wait", column: "ai_review", waitKind: "custom", until: (ctx) => ctx.now + 60_000, onReady: () => ({ to: "parked" }) },
        sitter: { kind: "agent", id: "sitter", executor: "ci_babysit", slot: "b", column: "keep", background: true, onDone: () => ({ stop: true }), onFail: () => ({ stop: true }) },
      },
      onTick: (ctx) => ({ to: String(ctx.pr.baseRef), background: ctx.pr.baseRef === "sitter" }),
      onMove: () => ({ to: "work" }),
    };
    const wf = { stoppable };
    const stopped = { ...createRunState(wf, "stoppable", makePr(), CONFIG, 1000).state, needsYou: "2 questions for you" };
    const tick = (to: string, state = stopped) => dispatch(wf, state, { type: "tick" }, makePr({ baseRef: to }), CONFIG, 2000);

    // A foreground job is the factory carrying on: the reason is over. The job that ends writes its own, or none.
    const work = tick("work");
    assert.deepEqual([work.state.currentNode, work.state.needsYou, Object.values(work.state.active).map((r) => r.nodeId)], ["work", null, ["work"]]);
    const run = Object.values(work.state.active)[0];
    const back = dispatch(wf, work.state, { type: "node_completed", nodeRunId: run.id, output: null }, makePr(), CONFIG, 3000);
    assert.deepEqual([back.state.currentNode, back.state.needsYou], ["parked", null]);

    // So is a foreground wait.
    const wait = tick("wait");
    assert.deepEqual([wait.state.currentNode, wait.state.needsYou, Object.values(wait.state.active).map((r) => r.status)], ["wait", null, ["waiting"]]);

    // Background work leaves the card where it rests, with its reason.
    const sitter = tick("sitter");
    assert.deepEqual([sitter.state.currentNode, sitter.state.needsYou, Object.values(sitter.state.active).map((r) => r.background)], ["parked", "2 questions for you", [true]]);

    // A writing job that does not start, because you have the PR, leaves it as well.
    const held = dispatch(wf, stopped, { type: "hold", by: "you", note: "" }, makePr(), CONFIG, 1500);
    const refused = dispatch(wf, { ...held.state, needsYou: "2 questions for you" }, { type: "card_moved", to: "fixing" }, makePr(), CONFIG, 1600);
    assert.deepEqual([refused.state.active, refused.state.needsYou], [{}, "2 questions for you"]);
  });

  it("aborts a node that could not start, and routes it by the workflow's onStartFailed in place of the node's onFail", () => {
    const nodes: WorkflowDef["nodes"] = {
      work: { kind: "agent", id: "work", executor: "review", slot: "r", column: "ai_review", onDone: () => ({ to: "done" }), onFail: () => ({ to: "retry_later" }) },
      retry_later: { kind: "idle", id: "retry_later", column: "ai_review" },
      needs_you: { kind: "idle", id: "needs_you", column: "human_review" },
      done: { kind: "idle", id: "done", column: "babysit" },
    };
    const hooked: WorkflowDef = {
      id: "hooked",
      entry: "work",
      nodes,
      onStartFailed: (node, error) => ({ to: "needs_you", mutations: [m.needsYou(`${node.id}: ${error}`)], effects: [{ type: "notify", event: "needs_you", why: error }] }),
    };
    const wf = { hooked, plain: { id: "plain", entry: "work", nodes } };
    const pr = makePr();

    const r0 = createRunState(wf, "hooked", pr, CONFIG, 1000);
    const run = Object.values(r0.state.active)[0];
    const failed = dispatch(wf, r0.state, { type: "node_failed", nodeRunId: run.id, error: "HTTP 400", atStart: true }, pr, CONFIG, 1100);
    assert.deepEqual([failed.state.currentNode, failed.state.needsYou], ["needs_you", "work: HTTP 400"]);
    assert.deepEqual(failed.state.active, {});
    // The stop_node effect is how the runner aborts a node: the executor's onAbort closes its record, and the slot is freed.
    assert.deepEqual(failed.effects.filter((e) => e.type === "stop_node"), [{ type: "stop_node", nodeRunId: run.id, slot: "r", reason: "HTTP 400" }]);
    assert.equal(failed.effects.filter((e) => e.type === "notify").length, 1);

    // A node that started and then failed keeps its own onFail, and is not aborted a second time.
    const later = dispatch(wf, r0.state, { type: "node_failed", nodeRunId: run.id, error: "bad reply" }, pr, CONFIG, 1100);
    assert.equal(later.state.currentNode, "retry_later");
    assert.equal(later.effects.some((e) => e.type === "stop_node"), false);

    // A workflow with no onStartFailed falls back to the node's onFail, and the node is still aborted.
    const p0 = createRunState(wf, "plain", pr, CONFIG, 1000);
    const plainRun = Object.values(p0.state.active)[0];
    const plain = dispatch(wf, p0.state, { type: "node_failed", nodeRunId: plainRun.id, error: "HTTP 400", atStart: true }, pr, CONFIG, 1100);
    assert.equal(plain.state.currentNode, "retry_later");
    assert.equal(plain.effects.filter((e) => e.type === "stop_node").length, 1);
  });
});
