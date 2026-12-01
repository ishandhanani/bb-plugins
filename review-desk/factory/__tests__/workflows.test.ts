import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRunState, dispatch, projectColumn } from "../engine.ts";
import type { FactoryConfig, FactoryEffect, PrSnapshot } from "../graph.ts";
import { WORKFLOWS, type BabysitNodeOutput, type FixPublishOutput, type FixWorkOutput, type ReviewNodeOutput, type SyncNodeOutput } from "../workflows.ts";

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
    headSha: "head_1111111",
    baseSha: "base_0000000",
    baseRef: "main",
    mine: true,
    loginKnown: true,
    githubStage: "unreviewed",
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

describe("author_loop workflow", () => {
  it("runs full happy path: grace -> review -> perf -> fix -> check -> revise -> check -> publish -> delta -> bot_wait -> deslop -> fresh_pass -> babysit", () => {
    let t = 1_000_000;
    let pr = makePr();

    // 1. Open PR -> grace wait (10s) in ai_review column
    const s0 = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, t);
    assert.equal(projectColumn(WORKFLOWS, s0.state, pr), "ai_review");
    const timer = s0.effects.find((e) => e.type === "schedule_timer");
    assert.ok(timer && timer.wakeAt === t + 10_000);

    // 2. Grace timer fires -> queues round 1 (full) on primary reviewer slot
    t += 10_000;
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "timer_fired", nodeRunId: timer.nodeRunId }, pr, CONFIG, t);
    const rev1 = s1.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(rev1.nodeId, "review");
    assert.equal(rev1.params.kind, "full");
    assert.equal(rev1.slot, "reviewer");

    // 3. Round 1 completes with perfNeeded=true -> launches perf node
    const rev1Out: ReviewNodeOutput = { round: 1, kind: "full", headSha: pr.headSha, baseSha: pr.baseSha, high: 2, newHigh: 2, perfNeeded: true, perfWhy: "touches router hot path" };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: rev1.id, output: rev1Out }, pr, CONFIG, t + 1000);
    const perf1 = s2.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(perf1.nodeId, "perf");

    // 4. Perf completes -> after_review -> starts fix_work in fixing column
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: perf1.id, output: { round: 1, kind: "full", headSha: pr.headSha, totalHigh: 3, newHigh: 3 } }, pr, CONFIG, t + 2000);
    assert.equal(s3.state.reviewedHead, pr.headSha);
    assert.equal(s3.state.counters.review_loop, 1);
    assert.equal(projectColumn(WORKFLOWS, s3.state, pr), "fixing");
    const fix1 = s3.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(fix1.nodeId, "fix_work");
    assert.equal(fix1.params.trigger, "round:1");

    // 5. Fix work makes 1 local commit -> fix_check
    const workOut: FixWorkOutput = { run: 1, kind: "fix", trigger: "round:1", headBefore: pr.headSha, headAfter: "local_1", localCommits: [{ sha: "local_1", title: "fix bug" }], pushed: false, summary: "fixed", asks: 0, itemLines: [] };
    const s4 = dispatch(WORKFLOWS, s3.state, { type: "node_completed", nodeRunId: fix1.id, output: workOut }, pr, CONFIG, t + 3000);
    const chk1 = s4.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(chk1.nodeId, "fix_check");
    assert.equal(chk1.slot, "checker");

    // 6. Check rejects once -> fix_revise
    const s5 = dispatch(WORKFLOWS, s4.state, { type: "node_completed", nodeRunId: chk1.id, output: { rejected: [{ commit: "local_1", reason: "missing test" }], worktree: "/wt" } }, pr, CONFIG, t + 4000);
    const revFix = s5.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(revFix.nodeId, "fix_revise");

    // 7. Revise produces commit -> fix_check attempt 2 -> passes -> fix_publish
    const s6 = dispatch(WORKFLOWS, s5.state, { type: "node_completed", nodeRunId: revFix.id, output: { ...workOut, headAfter: "local_2", localCommits: [{ sha: "local_2", title: "fix + test" }] } }, pr, CONFIG, t + 5000);
    const chk2 = s6.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(chk2.nodeId, "fix_check");
    assert.equal(chk2.params.checkAttempt, 2);

    const s7 = dispatch(WORKFLOWS, s6.state, { type: "node_completed", nodeRunId: chk2.id, output: { rejected: [], worktree: "/wt" } }, pr, CONFIG, t + 6000);
    const pub1 = s7.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(pub1.nodeId, "fix_publish");

    // 8. Publish pushes head_2222222 -> records factory head & forces delta review round 2
    pr = makePr({
      headSha: "head_2222222",
      postedRounds: 1,
      fullRoundCount: 1,
      lastFullRoundHead: "head_1111111",
      lastRound: { round: 1, headSha: "head_1111111", status: "posted", kind: "full", highValue: 3 },
      prevPostedHigh: 3,
    });
    const pubOut: FixPublishOutput = { run: 1, kind: "fix", trigger: "round:1", headBefore: "head_1111111", headAfter: "head_2222222", moved: true, summary: "pushed", asks: 0, itemLines: [] };
    const s8 = dispatch(WORKFLOWS, s7.state, { type: "node_completed", nodeRunId: pub1.id, output: pubOut }, pr, CONFIG, t + 7000);
    assert.ok(s8.state.factoryHeads.includes("head_2222222"));
    const rev2 = s8.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(rev2.nodeId, "review");
    assert.equal(rev2.params.kind, "delta");

    // 9. Round 2 finds 0 high-value issues -> enters bot_settle_wait
    const rev2Out: ReviewNodeOutput = { round: 2, kind: "delta", headSha: "head_2222222", baseSha: pr.baseSha, high: 0, newHigh: 0, perfNeeded: false, perfWhy: null };
    const s9 = dispatch(WORKFLOWS, s8.state, { type: "node_completed", nodeRunId: rev2.id, output: rev2Out }, pr, CONFIG, t + 8000);
    const botTimer = s9.effects.find((e) => e.type === "schedule_timer");
    assert.ok(botTimer);
    assert.equal(s9.state.currentNode, "bot_settle_wait");

    // 10. Bot settle expires -> starts deslop
    t = botTimer.wakeAt + 1000;
    const s10 = dispatch(WORKFLOWS, s9.state, { type: "timer_fired", nodeRunId: botTimer.nodeRunId }, pr, CONFIG, t);
    const deslop = s10.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(deslop.nodeId, "fix_work");
    assert.equal(deslop.params.kind, "deslop");

    // 11. Deslop makes no changes -> convergence_gate -> triggers fresh_pass (full, reviewer:fresh, resets review_loop!)
    pr = makePr({
      ...pr,
      postedRounds: 2,
      fullRoundCount: 1,
      lastFullRoundHead: "head_1111111",
      hasDeslopRun: true,
      lastRound: { round: 2, headSha: "head_2222222", status: "posted", kind: "delta", highValue: 0 },
    });
    const deslopOut: FixWorkOutput = { run: 2, kind: "deslop", trigger: "converged", headBefore: "head_2222222", headAfter: "head_2222222", localCommits: [], pushed: false, summary: "clean", asks: 0, itemLines: [] };
    const s11 = dispatch(WORKFLOWS, s10.state, { type: "node_completed", nodeRunId: deslop.id, output: deslopOut }, pr, CONFIG, t + 1000);
    const rev3 = s11.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(rev3.nodeId, "review");
    assert.equal(rev3.params.kind, "full");
    assert.equal(rev3.slot, "reviewer:fresh");
    assert.equal(s11.state.counters.review_loop, 0, "fresh whole-PR pass resets review_loop budget");

    // 12. Fresh pass finds nothing -> ready -> babysit + ready_for_you notify!
    pr = makePr({
      ...pr,
      postedRounds: 3,
      fullRoundCount: 2,
      lastFullRoundHead: "head_2222222",
      lastRound: { round: 3, headSha: "head_2222222", status: "posted", kind: "full", highValue: 0 },
    });
    const rev3Out: ReviewNodeOutput = { round: 3, kind: "full", headSha: "head_2222222", baseSha: pr.baseSha, high: 0, newHigh: 0, perfNeeded: false, perfWhy: null };
    const s12 = dispatch(WORKFLOWS, s11.state, { type: "node_completed", nodeRunId: rev3.id, output: rev3Out }, pr, CONFIG, t + 2000);
    assert.equal(s12.state.currentNode, "babysit");
    assert.equal(s12.state.flags.wasReady, true);
    assert.equal(projectColumn(WORKFLOWS, s12.state, pr), "babysit");
    assert.ok(s12.effects.some((e) => e.type === "notify" && e.event === "ready_for_you"));
  });

  it("resets round cap on a person's push and on a push during takeover, but NOT on a factory push", () => {
    const t = 2_000_000;
    const pr0 = makePr({
      postedRounds: 6,
      lastRound: { round: 6, headSha: "head_1111111", status: "posted", kind: "delta", highValue: 1 },
    });
    const base = createRunState(WORKFLOWS, "author_loop", pr0, CONFIG, t, { entry: "babysit" }).state;
    base.reviewedHead = "head_1111111";
    base.counters.review_loop = 6;
    base.factoryHeads = ["head_factory99"];

    // Factory push while at cap -> does NOT trigger review
    const prFactory = makePr({ ...pr0, headSha: "head_factory99" });
    const rFactory = dispatch(WORKFLOWS, { ...base, headSeenAt: t - 20 * 60_000 }, { type: "tick" }, prFactory, CONFIG, t);
    assert.equal(rFactory.effects.filter((e) => e.type === "start_node").length, 0);

    // Person push while at cap -> resets review_loop to 0 and starts review!
    const prPerson = makePr({ ...pr0, headSha: "head_person777" });
    const rPerson = dispatch(WORKFLOWS, { ...base, headSeenAt: t - 20 * 60_000 }, { type: "tick" }, prPerson, CONFIG, t);
    assert.equal(rPerson.state.counters.review_loop, 0);
    assert.ok(rPerson.effects.some((e) => e.type === "start_node" && e.nodeRun.nodeId === "review"));

    // Hold during fixing, then push during takeover -> release resets review_loop and starts review!
    const rFix = createRunState(WORKFLOWS, "author_loop", pr0, CONFIG, t, { entry: "fix_work", params: { kind: "fix", trigger: "round:6" } });
    rFix.state.counters.review_loop = 6;
    const rHeld = dispatch(WORKFLOWS, rFix.state, { type: "hold", by: "you", note: "taking over" }, pr0, CONFIG, t + 100);
    assert.ok(rHeld.state.taken !== null);
    assert.ok(rHeld.effects.some((e) => e.type === "stop_node"));

    const rReleased = dispatch(WORKFLOWS, rHeld.state, { type: "release", headMoved: true }, prPerson, CONFIG, t + 200);
    assert.equal(rReleased.state.taken, null);
    assert.equal(rReleased.state.counters.review_loop, 0);
    assert.ok(rReleased.effects.some((e) => e.type === "start_node" && e.nodeRun.nodeId === "review"));
  });

  it("restarts interrupted fix_work on release when head did not move", () => {
    const t = 3_000_000;
    const pr = makePr();
    const s0 = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, t, { entry: "fix_work", params: { kind: "fix", trigger: "human" } });
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "hold", by: "worktree", note: "dirty" }, pr, CONFIG, t + 100);
    assert.equal(s1.state.taken?.interrupted?.nodeId, "fix_work");
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "release", headMoved: false }, pr, CONFIG, t + 200);
    const restarted = s2.effects.find((e) => e.type === "start_node");
    assert.ok(restarted && restarted.nodeRun.nodeId === "fix_work" && restarted.nodeRun.params.trigger === "human");
  });

  it("sends card to needs_you after 2nd check rejection and on unresolved ASK items", () => {
    const t = 4_000_000;
    const pr = makePr();
    const s0 = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, t, { entry: "fix_check", params: { run: 1, kind: "fix", trigger: "round:1", checkAttempt: 2 } });
    const chk = Object.values(s0.state.active)[0];
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: chk.id, output: { rejected: [{ commit: "abc1234567", reason: "still broken" }], worktree: "/wt" } }, pr, CONFIG, t + 100);
    assert.equal(s1.state.currentNode, "needs_you");
    assert.match(s1.state.needsYou ?? "", /rejected 1 commit twice/);
    assert.ok(s1.effects.some((e) => e.type === "notify" && e.event === "needs_you"));

    // Unresolved ASK items at ready_gate -> needs_you instead of babysit
    const prAsk = makePr({ unresolvedAsks: 2, hasDeslopRun: true, fullRoundCount: 2, lastFullRoundHead: pr.headSha });
    const sAsk = createRunState(WORKFLOWS, "author_loop", prAsk, { ...CONFIG, botSettleMs: 0 }, t, { entry: "convergence_gate", params: { why: "done" } });
    assert.equal(sAsk.state.currentNode, "needs_you");
    assert.match(sAsk.state.needsYou ?? "", /2 questions for you/);
  });

  it("runs background CI sync on conflict (both onEnter and on tick) and preserves reviewedHead without re-reviewing", () => {
    const t = 5_000_000;
    // Entering babysit while already conflicting starts ci_sync immediately via onEnter.
    const prConflict = makePr({ conflicting: true, headSha: "head_aaa1111" });
    const sEnter = createRunState(WORKFLOWS, "author_loop", prConflict, CONFIG, t, { entry: "babysit" });
    const immediateSync = sEnter.effects.find((e) => e.type === "start_node")?.nodeRun;
    assert.ok(immediateSync && immediateSync.nodeId === "ci_sync" && immediateSync.background === true);

    // Entering babysit clean, then conflict appears on a later tick -> starts ci_sync.
    const s0 = createRunState(WORKFLOWS, "author_loop", makePr({ headSha: "head_aaa1111" }), CONFIG, t, { entry: "babysit" });
    s0.state.reviewedHead = "head_aaa1111";

    const s1 = dispatch(WORKFLOWS, s0.state, { type: "tick" }, prConflict, CONFIG, t + 100);
    const syncRun = s1.effects.find((e) => e.type === "start_node")?.nodeRun;
    assert.ok(syncRun && syncRun.nodeId === "ci_sync" && syncRun.background === true);
    assert.equal(s1.state.currentNode, "babysit");

    const syncOut: SyncNodeOutput = {
      run: 1,
      reason: "the branch conflicts with main",
      headBefore: "head_aaa1111",
      headAfter: "head_merged2",
      moved: true,
      summary: "merged cleanly",
      asks: 0,
      resolvedLines: ["- resolved conflict in router.rs"],
      askReasons: [],
    };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: syncRun.id, output: syncOut }, makePr({ headSha: "head_merged2" }), CONFIG, t + 200);
    assert.equal(s2.state.reviewedHead, "head_merged2", "base merge preserves reviewedHead");
    assert.ok(s2.state.factoryHeads.includes("head_merged2"));
    assert.ok(s2.effects.some((e) => e.type === "post_babysit_comment"));
  });

  it("caps consecutive CI fixes at 2 and pings human on 3rd failure", () => {
    const t = 6_000_000;
    const pr = makePr({ failingChecks: [{ name: "ci/test", url: null }], consecutiveCiFixes: 2 });
    const s0 = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, t, { entry: "babysit" });
    const sitRun = s0.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(sitRun.nodeId, "ci_babysit");

    const out: BabysitNodeOutput = { outcome: "fix", cause: "unit test", detail: "test broke", jobs: ["ci/test"], expected: [], fixedBy: [], mergedFixPr: null };
    const s2 = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: sitRun.id, output: out }, pr, CONFIG, t + 200);
    assert.equal(s2.state.ci.outcome, "needs_human");
    assert.ok(s2.effects.some((e) => e.type === "ci_ping"));
    assert.equal(s2.effects.filter((e) => e.type === "start_node").length, 0);
  });

  it("handles card moves (unreviewed removes pipeline; ai_review resets cap and forces review)", () => {
    const t = 7_000_000;
    const pr = makePr();
    const s0 = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, t, { entry: "babysit" });
    s0.state.counters.review_loop = 6;

    const sRev = dispatch(WORKFLOWS, s0.state, { type: "card_moved", to: "ai_review" }, pr, CONFIG, t + 100);
    assert.equal(sRev.state.counters.review_loop, 0);
    assert.ok(sRev.effects.some((e) => e.type === "start_node" && e.nodeRun.nodeId === "review"));

    const sRm = dispatch(WORKFLOWS, sRev.state, { type: "card_moved", to: "unreviewed" }, pr, CONFIG, t + 200);
    assert.ok(sRm.effects.some((e) => e.type === "remove_pipeline"));
    assert.ok(sRm.effects.some((e) => e.type === "stop_node"));
  });
});

describe("review_loop workflow (teammate PRs)", () => {
  const approved = (overrides: Partial<PrSnapshot> = {}) => makePr({ mine: false, githubStage: "babysit", canAct: false, ...overrides });
  const round = (n: number, kind: "full" | "delta", headSha: string): ReviewNodeOutput => ({ round: n, kind, headSha, baseSha: "base_0000000", high: 0, newHigh: 0, perfNeeded: false, perfWhy: null });
  const started = (effects: FactoryEffect[]) => effects.flatMap((e) => (e.type === "start_node" ? [e.nodeRun] : []));

  /** An approved teammate PR, added and reviewed at head_1111111: resting in human_review. */
  function approvedAndReviewed(t: number) {
    const s0 = createRunState(WORKFLOWS, "review_loop", approved(), { ...CONFIG, startDelayMs: 0 }, t);
    const pr = approved({ postedRounds: 1, fullRoundCount: 1, lastFullRoundHead: "head_1111111", lastRound: { round: 1, headSha: "head_1111111", status: "posted", kind: "full", highValue: 0 } });
    return { pr, state: dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: started(s0.effects)[0].id, output: round(1, "full", "head_1111111") }, pr, CONFIG, t + 1000).state };
  }

  it("gives an approved PR its review round when it is added, and shows the factory's stage until the current head is reviewed", () => {
    let t = 1_000_000;
    const pr = approved({ failingChecks: [{ name: "ci/test", url: null }] });
    assert.equal(projectColumn(WORKFLOWS, null, pr), "babysit", "a PR that is not in the factory keeps GitHub's column");

    // Added: the grace wait, in Review, like any other PR.
    const s0 = createRunState(WORKFLOWS, "review_loop", pr, CONFIG, t);
    assert.equal(s0.state.currentNode, "grace_wait");
    assert.equal(projectColumn(WORKFLOWS, s0.state, pr), "ai_review");
    const timer = s0.effects.find((e) => e.type === "schedule_timer")!;

    // Round 1 runs; the approval does not move the card, and CI is not watched before the head is reviewed.
    t += 10_000;
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "timer_fired", nodeRunId: timer.nodeRunId }, pr, CONFIG, t);
    const rev1 = started(s1.effects)[0];
    assert.equal(rev1.nodeId, "review");
    assert.equal(rev1.params.kind, "full");
    assert.equal(projectColumn(WORKFLOWS, s1.state, pr), "ai_review");
    assert.equal(started(dispatch(WORKFLOWS, s1.state, { type: "tick" }, pr, CONFIG, t + 500).effects).length, 0);

    // Its review of the head is posted: Babysit, and the CI babysitter starts on the next tick.
    const reviewed = { ...pr, postedRounds: 1, fullRoundCount: 1, lastFullRoundHead: pr.headSha, lastRound: { round: 1, headSha: pr.headSha, status: "posted", kind: "full" as const, highValue: 0 } };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: rev1.id, output: round(1, "full", pr.headSha) }, reviewed, CONFIG, t + 1000);
    assert.equal(s2.state.currentNode, "human_review");
    assert.equal(s2.state.reviewedHead, pr.headSha);
    assert.equal(projectColumn(WORKFLOWS, s2.state, reviewed), "babysit");
    assert.equal(projectColumn(WORKFLOWS, s2.state, { ...reviewed, githubStage: "unreviewed" }), "human_review", "without an approval the same state is Your review");
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "tick" }, reviewed, CONFIG, t + 2000);
    assert.deepEqual(started(s3.effects).map((r) => [r.nodeId, r.background]), [["ci_babysit", true]]);
    assert.equal(projectColumn(WORKFLOWS, s3.state, reviewed), "babysit");
  });

  it("reviews a push on an approved PR like any other push", () => {
    const t = 2_000_000;
    const { pr, state } = approvedAndReviewed(t);
    assert.equal(projectColumn(WORKFLOWS, state, pr), "babysit");

    // The author pushes: the card leaves Babysit for the factory's stage, and nothing runs until the head settles.
    const pushed = { ...pr, headSha: "head_2222222", failingChecks: [{ name: "ci/test", url: null }] };
    const s1 = dispatch(WORKFLOWS, state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 5000);
    assert.equal(projectColumn(WORKFLOWS, s1.state, pushed), "human_review");
    assert.equal(started(s1.effects).length, 0, "CI waits for the review of the new head");

    // Settled: a delta round on the new head.
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "tick" }, pushed, CONFIG, t + 5000 + CONFIG.settleMs);
    const rev2 = started(s2.effects)[0];
    assert.equal(rev2.nodeId, "review");
    assert.equal(rev2.params.kind, "delta");
    assert.equal(projectColumn(WORKFLOWS, s2.state, pushed), "ai_review");

    // Reviewed again at the new head: back in Babysit.
    const reviewed = { ...pushed, postedRounds: 2, lastRound: { round: 2, headSha: pushed.headSha, status: "posted", kind: "delta" as const, highValue: 0 } };
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: rev2.id, output: round(2, "delta", pushed.headSha) }, reviewed, CONFIG, t + 5000 + CONFIG.settleMs + 1000);
    assert.equal(s3.state.currentNode, "human_review");
    assert.equal(projectColumn(WORKFLOWS, s3.state, reviewed), "babysit");
  });

  it("keeps an approved PR in Babysit through a base merge, which is not a push to review", () => {
    const t = 3_000_000;
    const { pr, state } = approvedAndReviewed(t);
    const conflicting = { ...pr, canAct: true, conflicting: true };
    const s1 = dispatch(WORKFLOWS, state, { type: "tick" }, conflicting, CONFIG, t + 2000);
    const sync = started(s1.effects)[0];
    assert.equal(sync.nodeId, "ci_sync");

    const merged = { ...pr, canAct: true, headSha: "head_merged2" };
    const out: SyncNodeOutput = { run: 1, reason: "the branch conflicts with main", headBefore: pr.headSha, headAfter: "head_merged2", moved: true, summary: "merged cleanly", asks: 0, resolvedLines: [], askReasons: [] };
    const s2 = dispatch(WORKFLOWS, { ...s1.state, needsYou: "CI needs you" }, { type: "node_completed", nodeRunId: sync.id, output: out }, merged, CONFIG, t + 3000);
    assert.equal(s2.state.reviewedHead, "head_merged2");
    assert.equal(s2.state.needsYou, null);
    assert.equal(projectColumn(WORKFLOWS, s2.state, merged), "babysit");
    assert.equal(started(dispatch(WORKFLOWS, s2.state, { type: "tick" }, merged, CONFIG, t + 3000 + CONFIG.settleMs).effects).length, 0);
  });

  it("takes a drag into a factory column whether or not the PR is approved", () => {
    const t = 4_000_000;
    const { pr, state } = approvedAndReviewed(t);
    const s1 = dispatch(WORKFLOWS, state, { type: "card_moved", to: "ai_review" }, pr, CONFIG, t + 2000);
    assert.equal(started(s1.effects)[0].nodeId, "review");
    assert.equal(projectColumn(WORKFLOWS, s1.state, pr), "ai_review");

    const s2 = dispatch(WORKFLOWS, state, { type: "card_moved", to: "changes_requested" }, pr, CONFIG, t + 2000);
    assert.equal(s2.state.currentNode, "changes_requested");
  });

  it("hands off to human_review when converged and moves to changes_requested after viewer review", () => {
    const pr = makePr({ mine: false, githubStage: "unreviewed", canAct: false, fullRoundCount: 1, lastFullRoundHead: "head_1111111" });
    const s0 = createRunState(WORKFLOWS, "review_loop", pr, { ...CONFIG, startDelayMs: 0 }, 1_000_000);
    const rev1 = s0.effects.find((e) => e.type === "start_node")!.nodeRun;
    const s1 = dispatch(
      WORKFLOWS,
      s0.state,
      { type: "node_completed", nodeRunId: rev1.id, output: { round: 1, kind: "full", headSha: pr.headSha, baseSha: pr.baseSha, high: 0, newHigh: 0, perfNeeded: false, perfWhy: null } },
      pr,
      CONFIG,
      1_001_000,
    );
    assert.equal(s1.state.currentNode, "human_review");
    assert.equal(projectColumn(WORKFLOWS, s1.state, pr), "human_review");
    assert.ok(s1.effects.some((e) => e.type === "notify" && e.event === "ready_for_you"));

    const s2 = dispatch(WORKFLOWS, s1.state, { type: "tick" }, { ...pr, hasViewerNonApprovalReview: true }, CONFIG, 1_002_000);
    assert.equal(s2.state.currentNode, "changes_requested");
    assert.equal(projectColumn(WORKFLOWS, s2.state, pr), "changes_requested");
  });
});
