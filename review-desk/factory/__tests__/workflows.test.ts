import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRunState, dispatch, pinForDrop, projectColumn } from "../engine.ts";
import type { FactoryConfig, FactoryEffect, PrSnapshot } from "../graph.ts";
import { BABYSIT_ONLY, MAX_CHECKS, WORKFLOWS, isBabysitOnly, isLocalReason, manualFixRefusal, noProjectReason, type BabysitNodeOutput, type FixPublishOutput, type FixWorkOutput, type ReviewNodeOutput, type SyncNodeOutput } from "../workflows.ts";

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

const started = (effects: FactoryEffect[]) => effects.flatMap((e) => (e.type === "start_node" ? [e.nodeRun] : []));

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
    assert.deepEqual(chk2.params.recheck, { rejections: [{ commit: "local_1", reason: "missing test" }], checkedHead: null });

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

  it("pushes a checked fix without another AI round once review settled, and answers bots past the round cap", () => {
    const t = 2_500_000;
    const cfg = { ...CONFIG, botSettleMs: 0 };
    const pushed = (kind: FixPublishOutput["kind"], trigger = "threads"): FixPublishOutput => ({ run: 7, kind, trigger, headBefore: "head_1111111", headAfter: "head_fix0001", moved: true, summary: "fixed", asks: 0, itemLines: [] });
    const prAfter = makePr({ headSha: "head_fix0001", postedRounds: 6, hasDeslopRun: true, fullRoundCount: 1, lastFullRoundHead: "head_fix0001", lastRound: { round: 6, headSha: "head_1111111", status: "posted", kind: "delta", highValue: 1 } });
    const publishAt = (loops: number, wasReady: boolean, settleRuns = 0, trigger = "threads") => {
      const s = createRunState(WORKFLOWS, "author_loop", prAfter, cfg, t, { entry: "fix_publish", params: { run: 7, kind: "fix", trigger } });
      s.state.counters.review_loop = loops;
      s.state.counters.settle_runs = settleRuns;
      s.state.flags.wasReady = wasReady;
      return { state: s.state, run: Object.values(s.state.active)[0] };
    };
    const started = (r: { effects: FactoryEffect[] }) => r.effects.filter((e) => e.type === "start_node").map((e) => (e as Extract<FactoryEffect, { type: "start_node" }>).nodeRun.nodeId);

    // Round cap spent: the fix is pushed and the card moves on without a round.
    const capped = publishAt(6, false);
    const r1 = dispatch(WORKFLOWS, capped.state, { type: "node_completed", nodeRunId: capped.run.id, output: pushed("fix") }, prAfter, cfg, t + 100);
    assert.ok(!started(r1).includes("review"), `no AI round after a settled fix, started ${started(r1)}`);
    assert.equal(r1.state.reviewedHead, "head_fix0001");
    assert.equal(r1.state.counters.settle_runs, 1);
    assert.notEqual(r1.state.currentNode, "needs_you");

    // After the PR was ready, the same.
    const ready = publishAt(0, true);
    const r2 = dispatch(WORKFLOWS, ready.state, { type: "node_completed", nodeRunId: ready.run.id, output: pushed("fix") }, prAfter, cfg, t + 100);
    assert.ok(!started(r2).includes("review"));
    assert.equal(r2.state.currentNode, "babysit");

    // Post-convergence NIT/bot thread fix skips another AI round even when review_loop < maxRounds (e.g. after a fresh full round reset it).
    const postFullNit = publishAt(1, false, 0, "threads");
    const rNit = dispatch(WORKFLOWS, postFullNit.state, { type: "node_completed", nodeRunId: postFullNit.run.id, output: pushed("fix", "threads") }, prAfter, cfg, t + 100);
    assert.ok(!started(rNit).includes("review"), `no AI round after post-convergence thread fix, started ${started(rNit)}`);
    assert.equal(rNit.state.reviewedHead, "head_fix0001");
    assert.equal(rNit.state.counters.settle_runs, 1);
    assert.equal(rNit.state.currentNode, "babysit");

    // A fix made for a person's review gets one delta round, also when the loop is settled.
    for (const [loops, wasReady] of [[6, false], [0, true]] as const) {
      const forPerson = publishAt(loops, wasReady, 0, "human");
      const rPerson = dispatch(WORKFLOWS, forPerson.state, { type: "node_completed", nodeRunId: forPerson.run.id, output: pushed("fix", "human") }, prAfter, cfg, t + 100);
      assert.ok(started(rPerson).includes("review"), `a round after a fix for a person (loops ${loops}, wasReady ${wasReady}), started ${started(rPerson)}`);
      assert.equal(rPerson.state.counters.settle_runs ?? 0, 0);
    }

    // Before it settles, a round fix still gets its round; a deslop always does.
    const early = publishAt(2, false, 0, "round:2");
    const r3 = dispatch(WORKFLOWS, early.state, { type: "node_completed", nodeRunId: early.run.id, output: pushed("fix", "round:2") }, prAfter, cfg, t + 100);
    assert.ok(started(r3).includes("review"));
    const deslop = publishAt(6, false, 0, "converged");
    const r4 = dispatch(WORKFLOWS, deslop.state, { type: "node_completed", nodeRunId: deslop.run.id, output: pushed("deslop", "converged") }, prAfter, cfg, t + 100);
    assert.ok(started(r4).includes("review"));

    // Past the round cap, open bot threads go to the agent, not to you; a bot that answers every fix push stops it.
    const prBots = makePr({ ...prAfter, openBotThreads: 3, triedThreadsAtHead: false });
    const more = publishAt(6, false);
    const r5 = dispatch(WORKFLOWS, more.state, { type: "node_completed", nodeRunId: more.run.id, output: pushed("fix") }, prBots, cfg, t + 100);
    assert.ok(started(r5).includes("fix_work") || r5.state.currentNode === "sync_gate" || started(r5).includes("loop_sync"), `bots past the cap go to the agent, got ${r5.state.currentNode} ${started(r5)}`);
    assert.notEqual(r5.state.currentNode, "needs_you");
    const pingPong = publishAt(6, false, cfg.maxRounds - 1);
    const r6 = dispatch(WORKFLOWS, pingPong.state, { type: "node_completed", nodeRunId: pingPong.run.id, output: pushed("fix") }, prBots, cfg, t + 100);
    assert.equal(r6.state.currentNode, "needs_you");
    assert.match(r6.state.needsYou ?? "", new RegExp(`still open after ${cfg.maxRounds} fix pushes without an AI round`));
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

  it("revises again while the recheck raises only new objections, and stops on a repeat or at the cap", () => {
    const t = 4_000_000;
    const pr = makePr();
    const atCheck = (attempt: number) => {
      const s = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, t, { entry: "fix_check", params: { run: 1, kind: "fix", trigger: "round:1", checkAttempt: attempt } });
      return { state: s.state, chk: Object.values(s.state.active)[0] };
    };

    // A recheck that finds something new in a changed commit goes back to the agent, with what it read.
    const a = atCheck(2);
    const next = dispatch(WORKFLOWS, a.state, { type: "node_completed", nodeRunId: a.chk.id, output: { rejected: [{ commit: "def", reason: "new test is vacuous", repeat: false }], worktree: "/wt", head: "local_3" } }, pr, CONFIG, t + 100);
    const rev = next.effects.find((e) => e.type === "start_node")!.nodeRun;
    assert.equal(rev.nodeId, "fix_revise");
    assert.equal(rev.params.checkAttempt, 3);
    assert.equal(rev.params.checkedHead, "local_3");

    // A repeated objection is a disagreement only the author settles.
    const b = atCheck(2);
    const s1 = dispatch(WORKFLOWS, b.state, { type: "node_completed", nodeRunId: b.chk.id, output: { rejected: [{ commit: "abc1234567", reason: "still broken", repeat: true }, { commit: "fff", reason: "new" }], worktree: "/wt" } }, pr, CONFIG, t + 100);
    assert.equal(s1.state.currentNode, "needs_you");
    assert.match(s1.state.needsYou ?? "", /still disagree on 1 commit,.*abc1234567 still broken/);
    assert.ok(s1.effects.some((e) => e.type === "notify" && e.event === "needs_you"));

    // The cap is a backstop for a check that keeps finding new things.
    const c = atCheck(MAX_CHECKS);
    const s2 = dispatch(WORKFLOWS, c.state, { type: "node_completed", nodeRunId: c.chk.id, output: { rejected: [{ commit: "abc", reason: "another" }], worktree: "/wt" } }, pr, CONFIG, t + 100);
    assert.equal(s2.state.currentNode, "needs_you");
    assert.match(s2.state.needsYou ?? "", new RegExp(`after ${MAX_CHECKS} checks`));

    // Unresolved ASK items at ready_gate -> needs_you instead of babysit
    const prAsk = makePr({ unresolvedAsks: 2, hasDeslopRun: true, fullRoundCount: 2, lastFullRoundHead: pr.headSha });
    const sAsk = createRunState(WORKFLOWS, "author_loop", prAsk, { ...CONFIG, botSettleMs: 0 }, t, { entry: "convergence_gate", params: { why: "done" } });
    assert.equal(sAsk.state.currentNode, "needs_you");
    assert.match(sAsk.state.needsYou ?? "", /2 questions for you/);
  });

  it("drops the reason of a stop when a foreground job starts, and keeps it through background CI work", () => {
    const t = 4_500_000;
    const why = "the author's agent has 2 questions for you";
    const pr = makePr({ postedRounds: 1, lastRound: { round: 1, headSha: "head_1111111", status: "posted", kind: "full", highValue: 1 } });
    const stopped = () => {
      const s = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, t, { entry: "needs_you" }).state;
      return { ...s, reviewedHead: pr.headSha, needsYou: why };
    };

    // A push: the round that reviews it is the factory carrying on.
    const pushed = { ...pr, headSha: "head_2222222" };
    const moved = dispatch(WORKFLOWS, stopped(), { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 1000);
    assert.equal(moved.state.needsYou, why, "nothing has started yet");
    const round = dispatch(WORKFLOWS, moved.state, { type: "tick" }, pushed, CONFIG, t + 1000 + CONFIG.settleMs);
    assert.deepEqual([started(round.effects)[0].nodeId, round.state.currentNode, round.state.needsYou], ["review", "review", null]);

    // A reviewer's comments: the author's agent.
    const fix = dispatch(WORKFLOWS, stopped(), { type: "tick" }, { ...pr, hasFreshHumanReview: true }, CONFIG, t + 1000);
    assert.deepEqual([started(fix.effects)[0].nodeId, fix.state.needsYou], ["fix_work", null]);

    // CI work in the background is not the loop carrying on: the card still needs you for the same reason.
    const failing = { ...pr, failingChecks: [{ name: "ci/test", url: null }] };
    const ci = dispatch(WORKFLOWS, stopped(), { type: "tick" }, failing, CONFIG, t + 1000);
    assert.deepEqual([started(ci.effects)[0].nodeId, ci.state.currentNode, ci.state.needsYou], ["ci_babysit", "needs_you", why]);
  });

  it("hands what the last round of the loop found to the author's agent, and nothing when it found nothing new", () => {
    const t = 4_500_000;
    const cfg = { ...CONFIG, maxRounds: 2, botSettleMs: 0 };
    const pr = makePr({ postedRounds: 2, fullRoundCount: 1, lastFullRoundHead: "head_0000000", hasDeslopRun: true, prevPostedHigh: 3, lastRound: { round: 2, headSha: "head_1111111", status: "posted", kind: "delta", highValue: 2 } });
    const run = (newHigh: number) => {
      const s = createRunState(WORKFLOWS, "author_loop", pr, cfg, t, { entry: "review_idle" });
      s.state.counters.review_loop = 1;
      const edge = WORKFLOWS.author_loop.nodes.after_review;
      assert.equal(edge.kind, "decision");
      return edge.kind === "decision" ? edge.decide({ state: s.state, pr, config: cfg, now: t, params: { round: 2, kind: "delta", headSha: pr.headSha, high: 2, newHigh } }) : null;
    };
    const found = run(1);
    assert.ok(found !== null && "to" in found && found.to === "sync_gate", "a new finding in the last round goes to the author's agent");
    assert.deepEqual((found as { params?: { returnParams?: unknown } }).params?.returnParams, { kind: "fix", trigger: "round:2" });
    const nothing = run(0);
    assert.ok(nothing !== null && "to" in nothing && nothing.to === "convergence_gate", "nothing new at the cap: the loop ends");
  });

  it("enters Babysit at the end of the loop with no reason on the card, whether CI passes or fails", () => {
    const t = 4_600_000;
    const done = makePr({ postedRounds: 2, fullRoundCount: 2, lastFullRoundHead: "head_1111111", hasDeslopRun: true, lastRound: { round: 2, headSha: "head_1111111", status: "posted", kind: "full", highValue: 0 } });
    const end = (pr: PrSnapshot) => createRunState(WORKFLOWS, "author_loop", pr, { ...CONFIG, botSettleMs: 0 }, t, { entry: "after_review", params: { round: 2, kind: "full", headSha: pr.headSha, high: 0, newHigh: 0 } });

    // You are told the PR is ready; that is not a reason the card needs you for.
    const green = end(done);
    assert.deepEqual([green.state.currentNode, green.state.needsYou, started(green.effects).length], ["babysit", null, 0]);
    assert.deepEqual(green.effects.flatMap((e) => (e.type === "notify" ? [e.event] : [])), ["ready_for_you"]);

    // With a failing check the babysitter starts at once, and the card still carries no reason.
    const red = end({ ...done, failingChecks: [{ name: "ci/test", url: null }] });
    assert.deepEqual([red.state.currentNode, red.state.needsYou], ["babysit", null]);
    assert.deepEqual(started(red.effects).map((r) => [r.nodeId, r.background]), [["ci_babysit", true]]);

    // Open questions still hold the PR in Needs you, with the reason.
    const asks = end({ ...done, unresolvedAsks: 2 });
    assert.equal(asks.state.currentNode, "needs_you");
    assert.match(asks.state.needsYou ?? "", /2 questions for you from the author's agent/);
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

  it("looks again at a blocked PR after six hours, and at one handed to you after a day", () => {
    const t = 6_000_000;
    const HOUR = 3_600_000;
    const pr = makePr({ failingChecks: [{ name: "ci/test", url: null }], canAct: false });
    const after = (outcome: "blocked" | "needs_human", hours: number) => {
      const s0 = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, t, { entry: "babysit" });
      const sitRun = s0.effects.find((e) => e.type === "start_node")!.nodeRun;
      const out: BabysitNodeOutput = { outcome, cause: "ci not approved", detail: "a maintainer must approve CI", jobs: [], expected: [], fixedBy: [], mergedFixPr: null };
      const s1 = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: sitRun.id, output: out }, pr, CONFIG, t + 200);
      assert.equal(s1.state.ci.outcome, outcome);
      return started(dispatch(WORKFLOWS, s1.state, { type: "tick" }, pr, CONFIG, t + 200 + hours * HOUR).effects).map((r) => r.nodeId);
    };
    assert.deepEqual(after("needs_human", 7), [], "same head, same failing checks: no pass after seven hours");
    assert.deepEqual(after("needs_human", 25), ["ci_babysit"]);
    assert.deepEqual(after("blocked", 5), []);
    assert.deepEqual(after("blocked", 7), ["ci_babysit"]);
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

    assert.equal(pinForDrop("ai_review", projectColumn(WORKFLOWS, s1.state, pr)), null, "the projection already shows the drop column");

    // Out of Babysit to a resting column: the factory takes the move, but the approval of a reviewed head still projects
    // to Babysit, so the card is pinned where it was dropped and does not snap back.
    for (const to of ["changes_requested", "human_review"] as const) {
      const s2 = dispatch(WORKFLOWS, state, { type: "card_moved", to }, pr, CONFIG, t + 2000);
      assert.equal(s2.state.currentNode, to);
      const projected = projectColumn(WORKFLOWS, s2.state, pr);
      assert.equal(projected, "babysit");
      assert.equal(pinForDrop(to, projected) ?? projected, to, "the card shows the column it was dropped on");
      // Without the approval the projection is the drop column itself, and nothing is pinned.
      const open = { ...pr, githubStage: "unreviewed" as const };
      assert.equal(pinForDrop(to, projectColumn(WORKFLOWS, s2.state, open)), null);
    }
    assert.equal(pinForDrop("unreviewed", null), null, "a merged or closed PR has no column to pin");
  });

  it("reviews a push on an approved PR that waits in review_idle for the author", () => {
    const t = 5_000_000;
    // Round 1 found something above a nit: the loop waits in review_idle for the author's push.
    const s0 = createRunState(WORKFLOWS, "review_loop", approved(), { ...CONFIG, startDelayMs: 0 }, t);
    const pr = approved({ postedRounds: 1, fullRoundCount: 1, lastFullRoundHead: "head_1111111", lastRound: { round: 1, headSha: "head_1111111", status: "posted", kind: "full", highValue: 2 } });
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: started(s0.effects)[0].id, output: { ...round(1, "full", "head_1111111"), high: 2, newHigh: 2 } }, pr, CONFIG, t + 1000);
    assert.equal(s1.state.currentNode, "review_idle");
    assert.equal(projectColumn(WORKFLOWS, s1.state, pr), "babysit", "approved, and its review of this head is posted");
    assert.equal(started(dispatch(WORKFLOWS, s1.state, { type: "tick" }, pr, CONFIG, t + 2000).effects).length, 0);

    const pushed = { ...pr, headSha: "head_2222222" };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 5000);
    assert.equal(projectColumn(WORKFLOWS, s2.state, pushed), "ai_review");
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "tick" }, pushed, CONFIG, t + 5000 + CONFIG.settleMs);
    assert.deepEqual(started(s3.effects).map((r) => [r.nodeId, r.params.kind]), [["review", "delta"]]);
  });

  it("moves an approved PR to changes_requested on your own comment review, and reviews the author's push from there", () => {
    const t = 6_000_000;
    const { pr, state } = approvedAndReviewed(t);
    const s1 = dispatch(WORKFLOWS, state, { type: "tick" }, { ...pr, hasViewerNonApprovalReview: true }, CONFIG, t + 2000);
    assert.equal(s1.state.currentNode, "changes_requested");
    assert.equal(projectColumn(WORKFLOWS, s1.state, pr), "babysit", "the approval of a reviewed head still shows as Babysit");

    const pushed = { ...pr, headSha: "head_2222222" };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 5000);
    assert.equal(projectColumn(WORKFLOWS, s2.state, pushed), "changes_requested");
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "tick" }, pushed, CONFIG, t + 5000 + CONFIG.settleMs);
    assert.deepEqual(started(s3.effects).map((r) => [r.nodeId, r.params.kind]), [["review", "delta"]]);
  });

  it("reviews a PR that rests in Your review with no round at all, and leaves a card parked by hand elsewhere alone", () => {
    const t = 7_000_000;
    // The state the old rule left behind: added while approved, so its review was skipped.
    for (const pr of [approved(), makePr({ mine: false, canAct: false })]) {
      const skipped = createRunState(WORKFLOWS, "review_loop", pr, CONFIG, t, { entry: "human_review" }).state;
      assert.equal(skipped.reviewedHead, null);
      const s1 = dispatch(WORKFLOWS, skipped, { type: "tick" }, pr, CONFIG, t + 1000);
      assert.deepEqual(started(s1.effects).map((r) => [r.nodeId, r.params.kind, r.params.round]), [["review", "full", 1]]);
      assert.equal(projectColumn(WORKFLOWS, s1.state, pr), "ai_review");
      // Reviewed: from here it is a card like any other, and a push is reviewed too.
      const reviewed = { ...pr, postedRounds: 1, fullRoundCount: 1, lastFullRoundHead: pr.headSha, lastRound: { round: 1, headSha: pr.headSha, status: "posted", kind: "full" as const, highValue: 0 } };
      const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: started(s1.effects)[0].id, output: round(1, "full", pr.headSha) }, reviewed, CONFIG, t + 2000);
      assert.equal(s2.state.currentNode, "human_review");
      assert.equal(started(dispatch(WORKFLOWS, s2.state, { type: "tick" }, reviewed, CONFIG, t + 3000).effects).length, 0);
      const pushed = { ...reviewed, headSha: "head_2222222" };
      const s3 = dispatch(WORKFLOWS, s2.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 5000);
      assert.equal(started(dispatch(WORKFLOWS, s3.state, { type: "tick" }, pushed, CONFIG, t + 5000 + CONFIG.settleMs).effects)[0].nodeId, "review");
    }

    // Still parked, with nothing reviewed yet, after a push: your own PR dragged to Needs you, and a card dragged to Changes requested.
    const mine = makePr();
    const theirs = makePr({ mine: false, canAct: false });
    const parked = [
      { pr: mine, state: dispatch(WORKFLOWS, createRunState(WORKFLOWS, "author_loop", mine, CONFIG, t, { entry: "review_idle" }).state, { type: "card_moved", to: "human_review" }, mine, CONFIG, t).state },
      { pr: theirs, state: dispatch(WORKFLOWS, createRunState(WORKFLOWS, "review_loop", theirs, CONFIG, t, { entry: "review_idle" }).state, { type: "card_moved", to: "changes_requested" }, theirs, CONFIG, t).state },
    ];
    for (const { pr, state } of parked) {
      const pushed = { ...pr, headSha: "head_2222222" };
      const s1 = dispatch(WORKFLOWS, state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 5000);
      assert.equal(started(dispatch(WORKFLOWS, s1.state, { type: "tick" }, pushed, CONFIG, t + 5000 + CONFIG.settleMs).effects).length, 0);
    }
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

describe("babysit_only workflow (CI care you choose, no AI review)", () => {
  const SETTLED = CONFIG.settleMs + CONFIG.botSettleMs + 60_000;
  const workOut = (overrides: Partial<FixWorkOutput> = {}): FixWorkOutput => ({ run: 1, kind: "fix", trigger: "human", headBefore: "head_1111111", headAfter: "local_1", localCommits: [{ sha: "local_1", title: "answer the review" }], pushed: false, summary: "fixed", asks: 0, itemLines: [], ...overrides });
  const pubOut = (overrides: Partial<FixPublishOutput> = {}): FixPublishOutput => ({ run: 1, kind: "fix", trigger: "human", headBefore: "head_1111111", headAfter: "head_2222222", moved: true, summary: "pushed", asks: 0, itemLines: [], ...overrides });

  /** A card dragged into Babysit by hand from a normal loop: the way the mode is set. */
  function dragged(pr: PrSnapshot, t: number) {
    const s0 = createRunState(WORKFLOWS, pr.mine ? "author_loop" : "review_loop", pr, CONFIG, t, { entry: "review_idle" });
    return dispatch(WORKFLOWS, s0.state, { type: "card_moved", to: "babysit" }, pr, CONFIG, t);
  }

  it("never starts a round when a PR is added in the mode, by --babysit or by a drag during the start delay", () => {
    const t = 1_000_000;
    for (const pr of [makePr(), makePr({ mine: false, canAct: false }), makePr({ mine: false, canAct: false, githubStage: "babysit" })]) {
      // open --babysit: a new card, moved into Babysit before any job.
      const added = dragged(pr, t);
      assert.equal(added.state.workflowId, BABYSIT_ONLY);
      assert.ok(isBabysitOnly(added.state));
      assert.equal(added.state.currentNode, "babysit");
      assert.equal(projectColumn(WORKFLOWS, added.state, pr), "babysit");
      assert.equal(added.effects.some((e) => e.type === "start_node" || e.type === "schedule_timer"), false);
      assert.deepEqual(added.state.active, {});

      // Long after the start delay and the settle time, still nothing.
      const later = dispatch(WORKFLOWS, added.state, { type: "tick" }, pr, CONFIG, t + SETTLED);
      assert.equal(started(later.effects).length, 0);
      assert.equal(later.state.workflowId, BABYSIT_ONLY);

      // A card added the normal way and dragged into Babysit while it counts down: the countdown is cancelled.
      const normal = createRunState(WORKFLOWS, pr.mine ? "author_loop" : "review_loop", pr, CONFIG, t);
      const timer = normal.effects.find((e) => e.type === "schedule_timer")!;
      const moved = dispatch(WORKFLOWS, normal.state, { type: "card_moved", to: "babysit" }, pr, CONFIG, t + 2000);
      assert.ok(moved.effects.some((e) => e.type === "cancel_timer" && e.nodeRunId === timer.nodeRunId));
      assert.equal(moved.state.workflowId, BABYSIT_ONLY);
      const fired = dispatch(WORKFLOWS, moved.state, { type: "timer_fired", nodeRunId: timer.nodeRunId }, pr, CONFIG, t + 10_000);
      assert.equal(started(fired.effects).length, 0);
    }
  });

  it("stays put on a push: no review round, CI only", () => {
    const t = 2_000_000;
    for (const mine of [true, false]) {
      const pr = makePr({ mine, canAct: mine });
      const s0 = dragged(pr, t);
      const pushed = { ...pr, headSha: "head_2222222" };
      const s1 = dispatch(WORKFLOWS, s0.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 1000);
      const s2 = dispatch(WORKFLOWS, s1.state, { type: "tick" }, pushed, CONFIG, t + 1000 + SETTLED);
      for (const s of [s1, s2]) {
        assert.equal(started(s.effects).length, 0);
        assert.equal(s.state.workflowId, BABYSIT_ONLY);
        assert.equal(s.state.currentNode, "babysit");
        assert.equal(projectColumn(WORKFLOWS, s.state, pushed), "babysit");
      }
      assert.equal(s2.state.ci.head, "head_2222222", "CI is tracked at the new head");
    }
  });

  it("answers a person's review with fix -> check -> publish and returns to Babysit with no review round", () => {
    const t = 3_000_000;
    const pr = makePr();
    const s0 = dragged(pr, t);

    const s1 = dispatch(WORKFLOWS, s0.state, { type: "tick" }, { ...pr, hasFreshHumanReview: true }, CONFIG, t + 1000);
    const fix = started(s1.effects)[0];
    assert.deepEqual([fix.nodeId, fix.params.kind, fix.params.trigger], ["fix_work", "fix", "human"]);
    assert.equal(projectColumn(WORKFLOWS, s1.state, pr), "fixing");

    // The commit check still argues against the commits before anything is pushed; a rejection is revised and checked again.
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: fix.id, output: workOut() }, pr, CONFIG, t + 2000);
    const check = started(s2.effects)[0];
    assert.deepEqual([check.nodeId, check.slot], ["fix_check", "checker"]);
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: check.id, output: { rejected: [{ commit: "local_1", reason: "no test" }], worktree: "/wt" } }, pr, CONFIG, t + 3000);
    const revise = started(s3.effects)[0];
    assert.equal(revise.nodeId, "fix_revise");
    const s4 = dispatch(WORKFLOWS, s3.state, { type: "node_completed", nodeRunId: revise.id, output: workOut({ headAfter: "local_2", localCommits: [{ sha: "local_2", title: "with a test" }] }) }, pr, CONFIG, t + 4000);
    const check2 = started(s4.effects)[0];
    assert.equal(check2.nodeId, "fix_check");
    const s5 = dispatch(WORKFLOWS, s4.state, { type: "node_completed", nodeRunId: check2.id, output: { rejected: [], worktree: "/wt" } }, pr, CONFIG, t + 5000);
    const publish = started(s5.effects)[0];
    assert.equal(publish.nodeId, "fix_publish");

    // Published: straight back to Babysit. The push is the factory's, and no round follows it, now or once it settles.
    const pushed = { ...pr, headSha: "head_2222222" };
    const s6 = dispatch(WORKFLOWS, s5.state, { type: "node_completed", nodeRunId: publish.id, output: pubOut() }, pushed, CONFIG, t + 6000);
    assert.equal(s6.state.currentNode, "babysit");
    assert.equal(s6.state.workflowId, BABYSIT_ONLY);
    assert.ok(s6.state.factoryHeads.includes("head_2222222"));
    assert.equal(s6.state.needsYou, null);
    assert.equal(started(s6.effects).length, 0);
    assert.equal(projectColumn(WORKFLOWS, s6.state, pushed), "babysit");
    const s7 = dispatch(WORKFLOWS, s6.state, { type: "tick" }, pushed, CONFIG, t + 6000 + SETTLED);
    assert.equal(started(s7.effects).length, 0);
    assert.equal(s7.state.counters.review_loop ?? 0, 0, "no round was counted");
  });

  it("answers a review bot's threads once the bot is quiet, and not again after the agent's own push", () => {
    const t = 4_000_000;
    const pr = makePr({ unansweredBotThreads: 2, newestUnansweredBotAt: t });
    const s0 = dragged(makePr(), t);

    // The bot is still posting: wait.
    assert.equal(started(dispatch(WORKFLOWS, s0.state, { type: "tick" }, pr, CONFIG, t + CONFIG.botSettleMs - 1000).effects).length, 0);
    // Quiet for the settle time: the author's agent answers.
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "tick" }, pr, CONFIG, t + CONFIG.botSettleMs);
    const fix = started(s1.effects)[0];
    assert.deepEqual([fix.nodeId, fix.params.trigger], ["fix_work", "threads"]);

    // It pushed. The threads it answered are older than its push and do not start it again; a thread the bot opens on the new head does.
    const tPush = t + CONFIG.botSettleMs + 60_000;
    const pushed = { ...pr, headSha: "head_2222222", lastThreadsRunAt: t + CONFIG.botSettleMs };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, tPush);
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: fix.id, output: workOut({ trigger: "threads", localCommits: [], pushed: true, headAfter: "head_2222222" }) }, pushed, CONFIG, tPush + 1000);
    const publish = started(s3.effects)[0];
    assert.equal(publish.nodeId, "fix_publish");
    const s4 = dispatch(WORKFLOWS, s3.state, { type: "node_completed", nodeRunId: publish.id, output: pubOut({ trigger: "threads" }) }, pushed, CONFIG, tPush + 2000);
    assert.equal(s4.state.currentNode, "babysit");
    assert.equal(started(dispatch(WORKFLOWS, s4.state, { type: "tick" }, pushed, CONFIG, tPush + SETTLED).effects).length, 0);
    const again = dispatch(WORKFLOWS, s4.state, { type: "tick" }, { ...pushed, unansweredBotThreads: 3, newestUnansweredBotAt: tPush + 5 * 60_000 }, CONFIG, tPush + 5 * 60_000 + CONFIG.botSettleMs);
    assert.deepEqual(started(again.effects).map((r) => [r.nodeId, r.params.trigger]), [["fix_work", "threads"]]);
  });

  it("answers a bot thread opened before a factory push that lands inside the settle time", () => {
    const t = 4_500_000;
    const s0 = dragged(makePr(), t);
    // A bot opens a thread; before it has been quiet for the settle time, the babysitter's base merge (or a CI fix) moves the head.
    const merged = makePr({ headSha: "head_merged2", headAppearedDuringFactoryRun: true, unansweredBotThreads: 1, newestUnansweredBotAt: t + 60_000 });
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "head_moved", headSha: merged.headSha, baseSha: merged.baseSha }, merged, CONFIG, t + 120_000);
    assert.equal(started(s1.effects).length, 0, "the bot may still be posting");
    // The agent has never run on bot threads, so the thread is unanswered whichever push came after it.
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "tick" }, merged, CONFIG, t + 60_000 + CONFIG.botSettleMs);
    assert.deepEqual(started(s2.effects).map((r) => [r.nodeId, r.params.trigger]), [["fix_work", "threads"]]);
    // One it did answer, before the factory's push, is not answered again.
    const answered = { ...merged, lastThreadsRunAt: t + 90_000 };
    assert.equal(started(dispatch(WORKFLOWS, s1.state, { type: "tick" }, answered, CONFIG, t + 60_000 + CONFIG.botSettleMs).effects).length, 0);
  });

  it("stops a bot that opens a thread after every push at the cap, and counts again after a person's push or review", () => {
    const t = 4_800_000;
    const step = CONFIG.botSettleMs + 60_000;
    /** One turn of the ping-pong: the bot has opened a thread since the last run and gone quiet; then the agent answers and pushes. */
    const botTurn = (state: ReturnType<typeof dragged>["state"], n: number) => {
      const at = t + n * step;
      const pr = makePr({ headSha: `head_bot${n}000`, headAppearedDuringFactoryRun: n > 0, unansweredBotThreads: 1, newestUnansweredBotAt: at, lastThreadsRunAt: n > 0 ? at - 30_000 : null, triedThreadsAtHead: false });
      const tick = dispatch(WORKFLOWS, state, { type: "tick" }, pr, CONFIG, at + CONFIG.botSettleMs);
      const fix = started(tick.effects).find((r) => r.nodeId === "fix_work");
      if (fix === undefined) return { tick, next: tick.state };
      const pushed = { ...pr, headSha: `head_bot${n + 1}000`, headAppearedDuringFactoryRun: true };
      const work = dispatch(WORKFLOWS, tick.state, { type: "node_completed", nodeRunId: fix.id, output: workOut({ trigger: "threads", localCommits: [], pushed: true, headAfter: pushed.headSha }) }, pushed, CONFIG, at + CONFIG.botSettleMs + 1000);
      const done = dispatch(WORKFLOWS, work.state, { type: "node_completed", nodeRunId: started(work.effects)[0].id, output: pubOut({ trigger: "threads", headBefore: pr.headSha, headAfter: pushed.headSha }) }, pushed, CONFIG, at + CONFIG.botSettleMs + 2000);
      assert.equal(done.state.currentNode, "babysit");
      return { tick, next: done.state };
    };

    let state = dragged(makePr(), t).state;
    let runs = 0;
    let last = botTurn(state, 0);
    for (let n = 1; n <= 30 && started(last.tick.effects).length > 0; n++) {
      runs++;
      state = last.next;
      last = botTurn(state, n);
    }
    assert.equal(runs, CONFIG.maxRounds, "the agent answers the bot maxRounds times, not 30");
    assert.equal(last.next.currentNode, "needs_you");
    assert.equal(last.next.workflowId, BABYSIT_ONLY);
    assert.match(last.next.needsYou ?? "", new RegExp(`${CONFIG.maxRounds} times in a row.*the cap is ${CONFIG.maxRounds}`));
    assert.ok(last.tick.effects.some((e) => e.type === "notify" && e.event === "needs_you"));
    // Waiting on you: the bot's next thread starts nothing, and you are told once.
    const quiet = botTurn(last.next, 40);
    assert.equal(quiet.tick.effects.some((e) => e.type === "start_node" || e.type === "notify"), false);

    // Three runs in, a person pushes: the count starts again, whatever else the tick does.
    let three = dragged(makePr(), t).state;
    for (let n = 0; n < 3; n++) three = botTurn(three, n).next;
    assert.equal(three.counters.bot_runs, 3);
    const person = makePr({ headSha: "head_person777" });
    assert.equal(dispatch(WORKFLOWS, three, { type: "head_moved", headSha: person.headSha, baseSha: person.baseSha }, person, CONFIG, t + 10 * step).state.counters.bot_runs, 0);
    const failing = { ...person, failingChecks: [{ name: "ci/test", url: null }] };
    const withCi = dispatch(WORKFLOWS, three, { type: "tick" }, failing, CONFIG, t + 10 * step);
    assert.equal(withCi.state.counters.bot_runs, 0);
    assert.deepEqual(started(withCi.effects).map((r) => r.nodeId), ["ci_babysit"], "the reset does not hold CI care up");
    // The factory's own push does not start it again, nor does a run at your head that pushed nothing.
    assert.equal(dispatch(WORKFLOWS, three, { type: "tick" }, makePr({ headSha: "head_bot3000", headAppearedDuringFactoryRun: true }), CONFIG, t + 10 * step).state.counters.bot_runs, 3);
    assert.equal(dispatch(WORKFLOWS, three, { type: "tick" }, { ...person, triedThreadsAtHead: true }, CONFIG, t + 10 * step).state.counters.bot_runs, 3);

    // A person's review starts it again too, and so does your drag back into Babysit.
    const reviewed = dispatch(WORKFLOWS, three, { type: "tick" }, makePr({ headSha: "head_bot3000", headAppearedDuringFactoryRun: true, hasFreshHumanReview: true }), CONFIG, t + 10 * step);
    assert.equal(started(reviewed.effects)[0].params.trigger, "human");
    assert.equal(reviewed.state.counters.bot_runs, 0);
    const back = dispatch(WORKFLOWS, last.next, { type: "card_moved", to: "babysit" }, makePr({ headSha: "head_bot6000", headAppearedDuringFactoryRun: true }), CONFIG, t + 50 * step);
    assert.deepEqual([back.state.currentNode, back.state.counters.bot_runs, back.state.needsYou], ["babysit", 0, null]);
  });

  it("refuses a fix asked for by hand on someone else's PR, with the error the review loop gives", () => {
    assert.equal(manualFixRefusal({ mine: true }), null);
    const refusal = manualFixRefusal({ mine: false });
    assert.equal(refusal, 'unknown node "fix_work" in workflow "review_loop"');
    // The same words the engine has for it in review_loop, where there is no author's agent to jump to.
    const theirs = makePr({ mine: false, canAct: false });
    const loop = createRunState(WORKFLOWS, "review_loop", theirs, CONFIG, 1_000_000, { entry: "human_review" }).state;
    assert.throws(() => dispatch(WORKFLOWS, loop, { type: "manual_node", nodeId: "fix_work", params: { kind: "fix", trigger: "manual" } }, theirs, CONFIG, 1_001_000), { message: refusal! });
  });

  it("never runs the author's agent on someone else's PR: CI care only", () => {
    const t = 5_000_000;
    const pr = makePr({ mine: false, canAct: false, hasFreshHumanReview: true, unansweredBotThreads: 2, newestUnansweredBotAt: t });
    const s0 = dragged(pr, t);
    assert.equal(started(dispatch(WORKFLOWS, s0.state, { type: "tick" }, pr, CONFIG, t + SETTLED).effects).length, 0);

    const failing = { ...pr, failingChecks: [{ name: "ci/test", url: null }] };
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "tick" }, failing, CONFIG, t + SETTLED);
    assert.deepEqual(started(s1.effects).map((r) => [r.nodeId, r.background]), [["ci_babysit", true]]);
    assert.equal(s1.state.currentNode, "babysit");
  });

  it("runs the CI babysit track on a failing check or a conflict, unchanged", () => {
    const t = 6_000_000;
    const pr = makePr();

    // A failing check: the babysitter, in the background; its fix is checked, published, and not reviewed.
    const failing = { ...pr, failingChecks: [{ name: "ci/test", url: null }] };
    const s0 = dragged(pr, t);
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "tick" }, failing, CONFIG, t + 1000);
    const sitter = started(s1.effects)[0];
    assert.deepEqual([sitter.nodeId, sitter.background, sitter.slot], ["ci_babysit", true, "babysitter"]);
    assert.equal(s1.state.currentNode, "babysit");
    const verdict: BabysitNodeOutput = { outcome: "fix", cause: "unit test", detail: "the PR broke a test", jobs: ["ci/test"], expected: [], fixedBy: [], mergedFixPr: null };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: sitter.id, output: verdict }, failing, CONFIG, t + 2000);
    const ciFix = started(s2.effects)[0];
    assert.deepEqual([ciFix.nodeId, ciFix.background], ["ci_fix_work", true]);
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: ciFix.id, output: workOut({ kind: "ci_fix", trigger: "ci:the PR broke a test" }) }, failing, CONFIG, t + 3000);
    const ciCheck = started(s3.effects)[0];
    assert.equal(ciCheck.nodeId, "ci_fix_check");
    const s4 = dispatch(WORKFLOWS, s3.state, { type: "node_completed", nodeRunId: ciCheck.id, output: { rejected: [], worktree: "/wt" } }, failing, CONFIG, t + 4000);
    const ciPublish = started(s4.effects)[0];
    assert.equal(ciPublish.nodeId, "ci_fix_publish");
    const fixed = { ...pr, headSha: "head_2222222" };
    const s5 = dispatch(WORKFLOWS, s4.state, { type: "node_completed", nodeRunId: ciPublish.id, output: pubOut({ kind: "ci_fix", trigger: "ci:the PR broke a test" }) }, fixed, CONFIG, t + 5000);
    assert.ok(s5.effects.some((e) => e.type === "post_babysit_comment"));
    assert.equal(s5.state.currentNode, "babysit");
    assert.equal(started(dispatch(WORKFLOWS, s5.state, { type: "tick" }, fixed, CONFIG, t + 5000 + SETTLED).effects).length, 0, "the CI fix's push is not reviewed");

    // A conflict with the base: merged at once on entering Babysit, and on a later tick.
    const conflicting = { ...pr, conflicting: true };
    assert.deepEqual(started(dragged(conflicting, t).effects).map((r) => [r.nodeId, r.background]), [["ci_sync", true]]);
    const s6 = dispatch(WORKFLOWS, s0.state, { type: "tick" }, conflicting, CONFIG, t + 1000);
    assert.deepEqual(started(s6.effects).map((r) => [r.nodeId, r.background]), [["ci_sync", true]]);
    assert.equal(s6.state.workflowId, BABYSIT_ONLY);

    // Blocked: the ping, as in the normal loop.
    const blocked: BabysitNodeOutput = { outcome: "needs_human", cause: "infra", detail: "the runner is out of disk", jobs: [], expected: [], fixedBy: [], mergedFixPr: null };
    const s7 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: sitter.id, output: blocked }, failing, CONFIG, t + 2000);
    assert.ok(s7.effects.some((e) => e.type === "ci_ping"));
    assert.equal(s7.state.needsYou, "the runner is out of disk");
  });

  it("returns to the normal loop for the column when the card is dragged out of Babysit", () => {
    const t = 7_000_000;
    // Already reviewed at this head: only a forced round runs, so a drag into Review must carry the force a drag has in the normal loop.
    const reviewedOnce = { postedRounds: 1, fullRoundCount: 1, lastFullRoundHead: "head_1111111", lastRound: { round: 1, headSha: "head_1111111", status: "posted", kind: "full" as const, highValue: 0 } };
    const mine = makePr(reviewedOnce);
    const theirs = makePr({ mine: false, canAct: false, ...reviewedOnce });
    const inMode = (pr: PrSnapshot) => {
      const s = dragged(pr, t).state;
      s.counters.review_loop = 6;
      return s;
    };

    // Review: the normal loop's round, at once, with the cap's count started again.
    const review = dispatch(WORKFLOWS, inMode(mine), { type: "card_moved", to: "ai_review" }, mine, CONFIG, t + 1000);
    assert.equal(review.state.workflowId, "author_loop");
    assert.equal(isBabysitOnly(review.state), false);
    assert.equal(review.state.counters.review_loop, 0);
    assert.deepEqual(started(review.effects).map((r) => [r.nodeId, r.params.kind]), [["review", "delta"]]);
    const theirReview = dispatch(WORKFLOWS, inMode(theirs), { type: "card_moved", to: "ai_review" }, theirs, CONFIG, t + 1000);
    assert.equal(theirReview.state.workflowId, "review_loop");
    assert.equal(started(theirReview.effects)[0].nodeId, "review");

    // Fix and check: the author's agent, and its push is reviewed again.
    const fixing = dispatch(WORKFLOWS, inMode(mine), { type: "card_moved", to: "fixing" }, mine, CONFIG, t + 1000);
    assert.equal(fixing.state.workflowId, "author_loop");
    const fix = started(fixing.effects)[0];
    assert.deepEqual([fix.nodeId, fix.params.trigger], ["fix_work", "manual"]);
    const s1 = dispatch(WORKFLOWS, fixing.state, { type: "node_completed", nodeRunId: fix.id, output: workOut({ trigger: "manual", localCommits: [], pushed: true }) }, mine, CONFIG, t + 2000);
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: started(s1.effects)[0].id, output: pubOut({ trigger: "manual" }) }, { ...mine, headSha: "head_2222222" }, CONFIG, t + 3000);
    assert.equal(started(s2.effects)[0].nodeId, "review");

    // Needs you / Your review, and Changes requested: the normal loop's resting nodes.
    const needsYou = dispatch(WORKFLOWS, inMode(mine), { type: "card_moved", to: "human_review" }, mine, CONFIG, t + 1000);
    assert.deepEqual([needsYou.state.workflowId, needsYou.state.currentNode], ["author_loop", "needs_you"]);
    const yourReview = dispatch(WORKFLOWS, inMode(theirs), { type: "card_moved", to: "human_review" }, theirs, CONFIG, t + 1000);
    assert.deepEqual([yourReview.state.workflowId, yourReview.state.currentNode], ["review_loop", "human_review"]);
    const changes = dispatch(WORKFLOWS, inMode(theirs), { type: "card_moved", to: "changes_requested" }, theirs, CONFIG, t + 1000);
    assert.deepEqual([changes.state.workflowId, changes.state.currentNode], ["review_loop", "changes_requested"]);

    // Not started: out of the factory. Babysit again: still the mode.
    assert.ok(dispatch(WORKFLOWS, inMode(mine), { type: "card_moved", to: "unreviewed" }, mine, CONFIG, t + 1000).effects.some((e) => e.type === "remove_pipeline"));
    assert.equal(dispatch(WORKFLOWS, inMode(mine), { type: "card_moved", to: "babysit" }, mine, CONFIG, t + 1000).state.workflowId, BABYSIT_ONLY);

    // Asking for a round outright leaves the mode too.
    const asked = dispatch(WORKFLOWS, inMode(mine), { type: "manual_node", nodeId: "review_gate", params: { force: true } }, mine, CONFIG, t + 1000);
    assert.equal(asked.state.workflowId, "author_loop");
    assert.equal(started(asked.effects)[0].nodeId, "review");
  });

  it("is not set by the factory's own Babysit at the end of the normal loop: a push there is reviewed", () => {
    const t = 8_000_000;
    const pr = makePr({
      postedRounds: 2,
      fullRoundCount: 2,
      lastFullRoundHead: "head_1111111",
      hasDeslopRun: true,
      lastRound: { round: 2, headSha: "head_1111111", status: "posted", kind: "full", highValue: 0 },
    });
    // The loop finishes: ready_gate puts the card in Babysit itself.
    const s0 = createRunState(WORKFLOWS, "author_loop", pr, { ...CONFIG, botSettleMs: 0 }, t, { entry: "after_review", params: { round: 2, kind: "full", headSha: pr.headSha, high: 0, newHigh: 0 } });
    assert.equal(s0.state.currentNode, "babysit");
    assert.equal(s0.state.workflowId, "author_loop");
    assert.equal(isBabysitOnly(s0.state), false);

    const pushed = { ...pr, headSha: "head_person777" };
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 1000);
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "tick" }, pushed, CONFIG, t + 1000 + CONFIG.settleMs);
    assert.deepEqual(started(s2.effects).map((r) => [r.nodeId, r.params.kind]), [["review", "delta"]]);
    assert.equal(s2.state.workflowId, "author_loop");
  });

  it("goes to Needs you when the author's agent has a question or stops, and stays in the mode", () => {
    const t = 9_000_000;
    const pr = makePr();
    const fixing = dispatch(WORKFLOWS, dragged(pr, t).state, { type: "tick" }, { ...pr, hasFreshHumanReview: true }, CONFIG, t + 1000);
    const fix = started(fixing.effects)[0];

    // A question for you, with nothing pushed.
    const s1 = dispatch(WORKFLOWS, fixing.state, { type: "node_completed", nodeRunId: fix.id, output: workOut({ localCommits: [], headAfter: null, asks: 1 }) }, pr, CONFIG, t + 2000);
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: started(s1.effects)[0].id, output: pubOut({ moved: false, headAfter: pr.headSha, asks: 1 }) }, pr, CONFIG, t + 3000);
    assert.deepEqual([s2.state.workflowId, s2.state.currentNode], [BABYSIT_ONLY, "needs_you"]);
    assert.match(s2.state.needsYou ?? "", /1 question for you/);
    assert.ok(s2.effects.some((e) => e.type === "notify" && e.event === "needs_you"));
    assert.equal(projectColumn(WORKFLOWS, s2.state, pr), "human_review");

    // There, a push still starts nothing; a person's next review goes to the author's agent; a drag back to Babysit keeps the mode.
    const pushed = { ...pr, headSha: "head_2222222" };
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 4000);
    assert.equal(started(dispatch(WORKFLOWS, s3.state, { type: "tick" }, pushed, CONFIG, t + 4000 + SETTLED).effects).length, 0);
    assert.equal(started(dispatch(WORKFLOWS, s3.state, { type: "tick" }, { ...pushed, hasFreshHumanReview: true }, CONFIG, t + 5000).effects)[0].nodeId, "fix_work");
    const back = dispatch(WORKFLOWS, s3.state, { type: "card_moved", to: "babysit" }, pushed, CONFIG, t + 5000);
    assert.deepEqual([back.state.workflowId, back.state.currentNode, back.state.needsYou], [BABYSIT_ONLY, "babysit", null]);

    // The agent stops: Needs you, with the reason.
    const failed = dispatch(WORKFLOWS, fixing.state, { type: "node_failed", nodeRunId: fix.id, error: "provider overloaded" }, pr, CONFIG, t + 2000);
    assert.deepEqual([failed.state.workflowId, failed.state.currentNode], [BABYSIT_ONLY, "needs_you"]);
    assert.match(failed.state.needsYou ?? "", /the agent stopped: provider overloaded/);
  });

  it("keeps takeover working: a held fix restarts on release at the same head, and your push during the hold is not reviewed", () => {
    const t = 10_000_000;
    const pr = makePr({
      postedRounds: 1,
      lastRound: { round: 1, headSha: "head_0000000", status: "posted", kind: "full", highValue: 0 },
    });
    const fixing = dispatch(WORKFLOWS, dragged(pr, t).state, { type: "tick" }, { ...pr, hasFreshHumanReview: true }, CONFIG, t + 1000);
    const fix = started(fixing.effects)[0];

    const held = dispatch(WORKFLOWS, fixing.state, { type: "hold", by: "you", note: "taking over" }, pr, CONFIG, t + 2000);
    assert.ok(held.effects.some((e) => e.type === "stop_node" && e.nodeRunId === fix.id));
    assert.equal(held.state.taken?.interrupted?.nodeId, "fix_work");
    // Held: neither a tick nor a person's review starts anything.
    assert.equal(dispatch(WORKFLOWS, held.state, { type: "tick" }, { ...pr, hasFreshHumanReview: true, failingChecks: [{ name: "ci/test", url: null }] }, CONFIG, t + 3000).effects.length, 0);

    // Handed back at the same head: the stopped fix starts again (the runner reports headMoved against the last round, which this mode does not go by).
    const same = dispatch(WORKFLOWS, held.state, { type: "release", headMoved: true }, pr, CONFIG, t + 4000);
    assert.equal(same.state.taken, null);
    assert.deepEqual(started(same.effects).map((r) => [r.nodeId, r.params.trigger]), [["fix_work", "human"]]);
    assert.equal(same.state.workflowId, BABYSIT_ONLY);

    // Handed back after your own push: back to Babysit, with no review and nothing redone.
    const pushed = { ...pr, headSha: "head_person777" };
    const moved = dispatch(WORKFLOWS, held.state, { type: "release", headMoved: true }, pushed, CONFIG, t + 4000);
    assert.equal(moved.state.taken, null);
    assert.deepEqual([moved.state.workflowId, moved.state.currentNode], [BABYSIT_ONLY, "babysit"]);
    assert.equal(started(moved.effects).length, 0);
    assert.equal(started(dispatch(WORKFLOWS, moved.state, { type: "tick" }, pushed, CONFIG, t + 4000 + SETTLED).effects).length, 0);

    // A hold while resting in Babysit: released, CI care carries on.
    const resting = dispatch(WORKFLOWS, dragged(pr, t).state, { type: "hold", by: "worktree", note: "dirty" }, pr, CONFIG, t + 1000);
    const released = dispatch(WORKFLOWS, resting.state, { type: "release", headMoved: false }, { ...pr, failingChecks: [{ name: "ci/test", url: null }] }, CONFIG, t + 2000);
    assert.deepEqual(started(released.effects).map((r) => r.nodeId), ["ci_babysit"]);
  });
});

describe("a PR with no bb project (no agent thread can start on it)", () => {
  const SETTLED = CONFIG.settleMs + CONFIG.botSettleMs + 60_000;
  const WHY = "no bb project has a checkout of ai-dynamo/dynamo: add one (bb project create --root <path>), and the factory starts by itself";
  const notified = (effects: FactoryEffect[]) => effects.flatMap((e) => (e.type === "notify" ? [e.why] : []));
  const mine = makePr({ hasProject: false });
  const theirs = makePr({ hasProject: false, mine: false, canAct: false });

  /** The PR added to the board in each workflow, and the node that hands it to you there. */
  const added = (t: number) => {
    const babysit = createRunState(WORKFLOWS, "author_loop", mine, CONFIG, t, { entry: "review_idle" });
    return [
      { name: "author_loop", pr: mine, restsAt: "needs_you", ...createRunState(WORKFLOWS, "author_loop", mine, CONFIG, t) },
      { name: "review_loop", pr: theirs, restsAt: "human_review", ...createRunState(WORKFLOWS, "review_loop", theirs, CONFIG, t) },
      // open --babysit: a new card moved into Babysit before any job.
      { name: BABYSIT_ONLY, pr: mine, restsAt: "needs_you", ...dispatch(WORKFLOWS, babysit.state, { type: "card_moved", to: "babysit" }, mine, CONFIG, t) },
    ];
  };

  it("stops when it is added: no node starts, the needs-you node says why, and you are told once", () => {
    const t = 1_000_000;
    assert.equal(noProjectReason(mine), WHY);
    for (const card of added(t)) {
      assert.equal(card.state.workflowId, card.name);
      assert.equal(card.state.currentNode, card.restsAt, card.name);
      assert.equal(card.state.needsYou, WHY);
      assert.equal(projectColumn(WORKFLOWS, card.state, card.pr), "human_review");
      assert.equal(card.effects.some((e) => e.type === "start_node" || e.type === "schedule_timer"), false, `${card.name}: nothing starts or counts down`);
      assert.deepEqual(card.state.active, {});
      assert.deepEqual(notified(card.effects), [WHY]);

      // Every later tick: nothing, and no second notify. Failing CI and a conflict start no CI care either.
      const broken = { ...card.pr, canAct: true, conflicting: true, failingChecks: [{ name: "ci/test", url: null }] };
      for (const pr of [card.pr, broken]) {
        const tick = dispatch(WORKFLOWS, card.state, { type: "tick" }, pr, CONFIG, t + SETTLED);
        assert.deepEqual(tick.effects, [], `${card.name}: a tick does nothing`);
        assert.equal(tick.state.currentNode, card.restsAt);
      }

      // Asked for by hand: no agent is tried, the card says why again, and you are not told a second time.
      const byHand = [
        dispatch(WORKFLOWS, card.state, { type: "card_moved", to: "ai_review" }, card.pr, CONFIG, t + 1000),
        dispatch(WORKFLOWS, card.state, { type: "manual_node", nodeId: "review_gate", params: { force: true } }, card.pr, CONFIG, t + 1000),
        ...(card.pr.mine ? [dispatch(WORKFLOWS, card.state, { type: "manual_node", nodeId: "fix_work", params: { kind: "fix", trigger: "manual" }, resetLoop: true }, card.pr, CONFIG, t + 1000)] : []),
      ];
      for (const tried of byHand) {
        assert.equal(started(tried.effects).length, 0, `${card.name}: no agent starts by hand`);
        assert.equal(tried.state.needsYou, WHY);
        assert.deepEqual(notified(tried.effects), []);
        assert.deepEqual(tried.state.active, {});
      }
    }
  });

  it("stops a card already on the board on its next tick, whichever node it rests in", () => {
    const t = 2_000_000;
    // The incident's state: round 1 never started, the card sits in review_idle with nothing active.
    const idle = createRunState(WORKFLOWS, "author_loop", makePr(), CONFIG, t, { entry: "review_idle" });
    const stale = { ...mine, lastRound: { round: 1, headSha: mine.headSha, status: "running", kind: "full" as const, highValue: null } };
    const tick = dispatch(WORKFLOWS, idle.state, { type: "tick" }, stale, CONFIG, t + 1000);
    assert.deepEqual([tick.state.currentNode, tick.state.needsYou], ["needs_you", WHY]);
    assert.deepEqual(notified(tick.effects), [WHY]);
    assert.deepEqual(dispatch(WORKFLOWS, tick.state, { type: "tick" }, stale, CONFIG, t + 2000).effects, []);
  });

  it("starts by itself once a project has a checkout: the round in the loops, the CI care in babysit-only", () => {
    const t = 3_000_000;
    const [author, review, babysit] = added(t);

    for (const card of [author, review]) {
      const homed = { ...card.pr, hasProject: true };
      const tick = dispatch(WORKFLOWS, card.state, { type: "tick" }, homed, CONFIG, t + 60_000);
      const round = started(tick.effects);
      assert.deepEqual(round.map((r) => [r.nodeId, r.params.kind, r.params.round]), [["review", "full", 1]], `${card.name}: round 1 starts`);
      assert.equal(tick.state.needsYou, null);
      assert.equal(projectColumn(WORKFLOWS, tick.state, homed), "ai_review");
      // Once: the next tick starts nothing more.
      assert.equal(started(dispatch(WORKFLOWS, tick.state, { type: "tick" }, homed, CONFIG, t + 61_000).effects).length, 0);
    }

    // A sync that attaches the project and finds a new head at once resumes the same way.
    const pushed = { ...mine, hasProject: true, headSha: "head_2222222" };
    const moved = dispatch(WORKFLOWS, author.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, CONFIG, t + 60_000);
    assert.deepEqual(started(moved.effects).map((r) => [r.nodeId, r.headSha]), [["review", "head_2222222"]]);

    // The incident's leftovers: a round at this head that never posted does not keep the card waiting.
    const stale = { ...mine, hasProject: true, lastRound: { round: 1, headSha: mine.headSha, status: "failed", kind: "full" as const, highValue: null } };
    assert.deepEqual(started(dispatch(WORKFLOWS, author.state, { type: "tick" }, stale, CONFIG, t + 60_000).effects).map((r) => r.nodeId), ["review"]);

    // A card stopped after its round posted carries on with what follows that round, not with another round.
    const posted = { ...mine, hasProject: true, postedRounds: 1, lastRound: { round: 1, headSha: mine.headSha, status: "posted", kind: "full" as const, highValue: 2 } };
    assert.deepEqual(started(dispatch(WORKFLOWS, author.state, { type: "tick" }, posted, CONFIG, t + 60_000).effects).map((r) => r.nodeId), ["fix_work"]);

    // Babysit-only: back to Babysit, where failing CI starts the babysitter at once; with green CI nothing starts.
    const green = dispatch(WORKFLOWS, babysit.state, { type: "tick" }, { ...mine, hasProject: true }, CONFIG, t + 60_000);
    assert.deepEqual([green.state.workflowId, green.state.currentNode, green.state.needsYou], [BABYSIT_ONLY, "babysit", null]);
    assert.equal(started(green.effects).length, 0);
    const failing = dispatch(WORKFLOWS, babysit.state, { type: "tick" }, { ...mine, hasProject: true, failingChecks: [{ name: "ci/test", url: null }] }, CONFIG, t + 60_000);
    assert.deepEqual(started(failing.effects).map((r) => [r.nodeId, r.background]), [["ci_babysit", true]]);
    assert.equal(failing.state.currentNode, "babysit");
  });

  it("leaves a job that already runs alone when the project appears", () => {
    const t = 3_500_000;
    const [author] = added(t);
    const homed = { ...mine, hasProject: true };
    // The project is there and you drag the card into Review before any tick has seen it.
    const dragged = dispatch(WORKFLOWS, author.state, { type: "card_moved", to: "ai_review" }, homed, CONFIG, t + 1000);
    const round = started(dragged.effects)[0];
    assert.equal(round.nodeId, "review");
    const tick = dispatch(WORKFLOWS, dragged.state, { type: "tick" }, homed, CONFIG, t + 2000);
    assert.equal(tick.effects.some((e) => e.type === "stop_node" || e.type === "start_node"), false, "the round is neither stopped nor started again");
    assert.deepEqual(Object.keys(tick.state.active), [round.id]);
    // The stop is over: the tick after this one is an ordinary tick.
    assert.deepEqual(dispatch(WORKFLOWS, tick.state, { type: "tick" }, homed, CONFIG, t + 3000).effects, []);
  });

  it("tells you again when a project that came goes away", () => {
    const t = 4_000_000;
    const [author] = added(t);
    const homed = dispatch(WORKFLOWS, author.state, { type: "tick" }, { ...mine, hasProject: true }, CONFIG, t + 1000);
    const gone = dispatch(WORKFLOWS, homed.state, { type: "tick" }, mine, CONFIG, t + 2000);
    assert.deepEqual([gone.state.currentNode, gone.state.needsYou], ["needs_you", WHY]);
    assert.deepEqual(notified(gone.effects), [WHY]);
  });
});

describe("an agent node that cannot start", () => {
  const SETTLED = CONFIG.settleMs + CONFIG.botSettleMs + 60_000;
  const NOW = { ...CONFIG, startDelayMs: 0 };
  const ERROR = "HTTP 400: Personal project threads must use a personal workspace";
  const cannotStart = (nodeRunId: string) => ({ type: "node_failed" as const, nodeRunId, error: ERROR, atStart: true });
  const count = (effects: FactoryEffect[], type: FactoryEffect["type"]) => effects.filter((e) => e.type === type).length;
  const theirs = (overrides: Partial<PrSnapshot> = {}) => makePr({ mine: false, canAct: false, ...overrides });
  /** What the runner's snapshot says after the review executor closed its round: the failed round is at this head. */
  const failedRound = (pr: PrSnapshot): PrSnapshot => ({ ...pr, lastRound: { round: 1, headSha: pr.headSha, status: "failed", kind: "full", highValue: null } });

  it("sends a round that cannot start to the needs-you node with the reason, tells you once, and does not try again on a tick", () => {
    const t = 1_000_000;
    for (const [workflow, pr, restsAt] of [["author_loop", makePr(), "needs_you"], ["review_loop", theirs(), "human_review"]] as const) {
      const s0 = createRunState(WORKFLOWS, workflow, pr, NOW, t);
      const round = started(s0.effects)[0];
      assert.equal(round.nodeId, "review");

      const s1 = dispatch(WORKFLOWS, s0.state, cannotStart(round.id), pr, NOW, t + 100);
      assert.equal(s1.state.currentNode, restsAt, workflow);
      assert.equal(s1.state.needsYou, `could not start the AI review: ${ERROR}`);
      assert.equal(projectColumn(WORKFLOWS, s1.state, pr), "human_review");
      assert.deepEqual(s1.state.active, {});
      // The run is aborted like a stopped node (the review executor's onAbort closes the round), with the error as the reason.
      assert.deepEqual(s1.effects.filter((e) => e.type === "stop_node"), [{ type: "stop_node", nodeRunId: round.id, slot: "reviewer", reason: ERROR }]);
      assert.deepEqual(s1.effects.flatMap((e) => (e.type === "notify" ? [[e.event, e.why]] : [])), [["needs_you", `could not start the AI review: ${ERROR}`]]);

      // Ticks, right away and long after: no retry, no second notify, the reason stays.
      for (const later of [t + 1000, t + SETTLED]) {
        const tick = dispatch(WORKFLOWS, s1.state, { type: "tick" }, failedRound(pr), NOW, later);
        assert.equal(started(tick.effects).length, 0, `${workflow}: a tick does not retry`);
        assert.equal(count(tick.effects, "notify"), 0);
        assert.deepEqual([tick.state.currentNode, tick.state.needsYou], [restsAt, `could not start the AI review: ${ERROR}`]);
      }

      // A push is a new head: it is reviewed once it settles, as from any resting node.
      const pushed = { ...failedRound(pr), headSha: "head_2222222" };
      const moved = dispatch(WORKFLOWS, s1.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, NOW, t + 5000);
      assert.equal(started(moved.effects).length, 0, "not before the push settles");
      const settledPush = dispatch(WORKFLOWS, moved.state, { type: "tick" }, pushed, NOW, t + 5000 + CONFIG.settleMs);
      assert.deepEqual(started(settledPush.effects).map((r) => [r.nodeId, r.headSha]), [["review", "head_2222222"]], `${workflow}: a push is reviewed`);

      // By hand it is tried again, and the reason is gone: `factory start`, and a drag into Review.
      const restarts = [
        dispatch(WORKFLOWS, s1.state, { type: "manual_node", nodeId: "review_gate", params: { force: true } }, failedRound(pr), NOW, t + 2000),
        dispatch(WORKFLOWS, s1.state, { type: "card_moved", to: "ai_review" }, failedRound(pr), NOW, t + 2000),
      ];
      for (const again of restarts) {
        assert.deepEqual(started(again.effects).map((r) => [r.nodeId, r.params.round]), [["review", 1]], `${workflow}: a manual restart tries again`);
        assert.equal(again.state.needsYou, null);
      }
    }

    // On your own PR, `factory fix` and a drag into Fix and check start the author's agent the same way.
    const mine = makePr();
    const s0 = createRunState(WORKFLOWS, "author_loop", mine, NOW, t);
    const s1 = dispatch(WORKFLOWS, s0.state, cannotStart(started(s0.effects)[0].id), mine, NOW, t + 100);
    const fixes = [
      dispatch(WORKFLOWS, s1.state, { type: "manual_node", nodeId: "fix_work", params: { kind: "fix", trigger: "manual" }, resetLoop: true }, failedRound(mine), NOW, t + 2000),
      dispatch(WORKFLOWS, s1.state, { type: "card_moved", to: "fixing" }, failedRound(mine), NOW, t + 2000),
    ];
    for (const fix of fixes) {
      assert.deepEqual(started(fix.effects).map((r) => r.nodeId), ["fix_work"]);
      assert.equal(fix.state.needsYou, null);
    }

    // A round that started and then failed keeps its own rule, and is not aborted.
    const ran = dispatch(WORKFLOWS, s0.state, { type: "node_failed", nodeRunId: started(s0.effects)[0].id, error: "the reviewer returned nothing" }, mine, NOW, t + 100);
    assert.equal(ran.state.currentNode, "review_idle");
    assert.equal(count(ran.effects, "stop_node"), 0);
  });

  it("does the same for every foreground job but the perf turn, and names the job that could not start", () => {
    const t = 2_000_000;
    const jobs: [string, string, Record<string, unknown>, string][] = [
      ["author_loop", "review", { kind: "full", round: 1 }, "the AI review"],
      ["author_loop", "fix_work", { kind: "fix", trigger: "round:1" }, "the author's agent"],
      ["author_loop", "fix_check", { run: 1, checkAttempt: 1 }, "the check of the agent's commits"],
      ["author_loop", "fix_revise", { run: 1 }, "the author's agent"],
      ["author_loop", "fix_publish", { run: 1 }, "the author's agent"],
      [BABYSIT_ONLY, "fix_work", { kind: "fix", trigger: "human" }, "the author's agent"],
      [BABYSIT_ONLY, "fix_check", { run: 1, checkAttempt: 1 }, "the check of the agent's commits"],
    ];
    for (const [workflow, node, params, job] of jobs) {
      const pr = workflow === "review_loop" ? theirs() : makePr();
      const s0 = createRunState(WORKFLOWS, workflow, pr, NOW, t, { entry: node, params });
      const run = started(s0.effects)[0];
      assert.equal(run.nodeId, node);
      const s1 = dispatch(WORKFLOWS, s0.state, cannotStart(run.id), pr, NOW, t + 100);
      const restsAt = workflow === "review_loop" ? "human_review" : "needs_you";
      assert.deepEqual([s1.state.workflowId, s1.state.currentNode], [workflow, restsAt], `${workflow}/${node}`);
      assert.equal(s1.state.needsYou, `could not start ${job}: ${ERROR}`);
      assert.equal(count(s1.effects, "stop_node"), 1);
      assert.equal(count(s1.effects, "notify"), 1);
      assert.equal(count(s1.effects, "start_node"), 0, `${workflow}/${node}: nothing else starts in its place`);
      const tick = dispatch(WORKFLOWS, s1.state, { type: "tick" }, failedRound(pr), NOW, t + SETTLED);
      assert.equal(count(tick.effects, "start_node") + count(tick.effects, "notify"), 0, `${workflow}/${node}: a tick does not retry`);
    }
  });

  it("carries on from the posted round when the perf turn cannot start, and tells you", () => {
    const t = 2_500_000;
    const review = (pr: PrSnapshot, high: number): ReviewNodeOutput => ({ round: 1, kind: "full", headSha: pr.headSha, baseSha: pr.baseSha, high, newHigh: high, perfNeeded: true, perfWhy: "it touches the router" });
    const posted = (pr: PrSnapshot, high: number): PrSnapshot => ({ ...pr, postedRounds: 1, fullRoundCount: 1, lastFullRoundHead: pr.headSha, lastRound: { round: 1, headSha: pr.headSha, status: "posted", kind: "full", highValue: high } });
    const perfWhy = (effects: FactoryEffect[]) => effects.flatMap((e) => (e.type === "notify" && e.why.startsWith("could not start the performance review") ? [e.why] : []));

    // Your own PR: the round's findings still reach the author's agent, and the round counts.
    const mine = makePr();
    const m0 = createRunState(WORKFLOWS, "author_loop", mine, NOW, t);
    const m1 = dispatch(WORKFLOWS, m0.state, { type: "node_completed", nodeRunId: started(m0.effects)[0].id, output: review(mine, 2) }, posted(mine, 2), NOW, t + 100);
    const perf = started(m1.effects)[0];
    assert.equal(perf.nodeId, "perf");
    const m2 = dispatch(WORKFLOWS, m1.state, cannotStart(perf.id), posted(mine, 2), NOW, t + 200);
    assert.equal(m2.state.reviewedHead, mine.headSha, "after_review ran: the head is reviewed");
    assert.equal(m2.state.counters.review_loop, 1);
    assert.deepEqual(started(m2.effects).map((r) => [r.nodeId, r.params.trigger]), [["fix_work", "round:1"]]);
    assert.equal(m2.state.needsYou, null);
    assert.equal(count(m2.effects, "stop_node"), 1, "the perf run is still aborted");
    assert.deepEqual(perfWhy(m2.effects), [`could not start the performance review: ${ERROR}; the loop carried on with the round's own findings`]);

    // An approved PR of someone else's: reviewed at its head, so the card shows Babysit, and no second round is due.
    const approved = theirs({ githubStage: "babysit" });
    const a0 = createRunState(WORKFLOWS, "review_loop", approved, NOW, t);
    const a1 = dispatch(WORKFLOWS, a0.state, { type: "node_completed", nodeRunId: started(a0.effects)[0].id, output: review(approved, 0) }, posted(approved, 0), NOW, t + 100);
    const a2 = dispatch(WORKFLOWS, a1.state, cannotStart(started(a1.effects)[0].id), posted(approved, 0), NOW, t + 200);
    assert.deepEqual([a2.state.currentNode, a2.state.reviewedHead], ["human_review", approved.headSha]);
    assert.equal(projectColumn(WORKFLOWS, a2.state, posted(approved, 0)), "babysit");
    assert.equal(perfWhy(a2.effects).length, 1);
    assert.equal(started(dispatch(WORKFLOWS, a2.state, { type: "tick" }, posted(approved, 0), NOW, t + SETTLED).effects).length, 0);
  });

  it("leaves a card you parked by hand before any round finished where it is when the author pushes", () => {
    const t = 2_700_000;
    for (const [workflow, pr, to] of [["review_loop", theirs(), "human_review"], ["review_loop", theirs(), "changes_requested"], ["author_loop", makePr(), "human_review"]] as const) {
      const s0 = createRunState(WORKFLOWS, workflow, pr, NOW, t);
      // Dragged out of Review mid-round 1: the round is stopped (its row is closed as failed), and no head was ever reviewed.
      const parked = dispatch(WORKFLOWS, s0.state, { type: "card_moved", to }, pr, NOW, t + 100);
      assert.equal(parked.state.reviewedHead, null);
      const pushed = { ...failedRound(pr), headSha: "head_2222222" };
      const moved = dispatch(WORKFLOWS, parked.state, { type: "head_moved", headSha: pushed.headSha, baseSha: pushed.baseSha }, pushed, NOW, t + 5000);
      const later = dispatch(WORKFLOWS, moved.state, { type: "tick" }, pushed, NOW, t + 5000 + SETTLED);
      assert.equal(started(moved.effects).length + started(later.effects).length, 0, `${workflow} -> ${to}: the push starts nothing`);
      assert.equal(later.state.currentNode, parked.state.currentNode);
    }
  });

  it("keeps the card's column when a background CI node cannot start: the CI state is handed to you, with one CI ping", () => {
    const t = 3_000_000;
    const failing = [{ name: "ci/test", url: null }];
    const resting: [string, string, PrSnapshot][] = [
      ["author_loop", "babysit", makePr({ failingChecks: failing })],
      ["author_loop", "needs_you", makePr({ failingChecks: failing })],
      ["review_loop", "human_review", theirs({ canAct: true, failingChecks: failing })],
      [BABYSIT_ONLY, "babysit", makePr({ failingChecks: failing })],
    ];
    for (const [workflow, node, pr] of resting) {
      const s0 = createRunState(WORKFLOWS, workflow, { ...pr, failingChecks: [] }, CONFIG, t, { entry: node });
      s0.state.reviewedHead = pr.headSha;
      s0.state.needsYou = node === "babysit" ? null : "2 questions for you";
      const s1 = dispatch(WORKFLOWS, s0.state, { type: "tick" }, pr, CONFIG, t + 1000);
      const sitter = started(s1.effects)[0];
      assert.deepEqual([sitter.nodeId, sitter.background], ["ci_babysit", true]);
      const column = projectColumn(WORKFLOWS, s1.state, pr);

      const s2 = dispatch(WORKFLOWS, s1.state, cannotStart(sitter.id), pr, CONFIG, t + 2000);
      const why = `could not start the CI babysitter: ${ERROR}`;
      assert.equal(s2.state.currentNode, node, `${workflow}/${node}: the card stays in its node`);
      assert.equal(projectColumn(WORKFLOWS, s2.state, pr), column, `${workflow}/${node}: the column does not move`);
      assert.deepEqual([s2.state.ci.head, s2.state.ci.outcome, s2.state.ci.note], [pr.headSha, "needs_human", why]);
      // In Babysit the card also says why; elsewhere what it was already waiting on you for stays.
      assert.equal(s2.state.needsYou, node === "babysit" ? why : "2 questions for you");
      assert.deepEqual(s2.effects.flatMap((e) => (e.type === "ci_ping" ? [e.why] : [])), [why]);
      assert.equal(count(s2.effects, "notify"), 0);
      assert.equal(count(s2.effects, "stop_node"), 1);
      assert.deepEqual(s2.state.active, {});

      // The same failing checks on the next ticks: no retry, no second ping.
      const tick = dispatch(WORKFLOWS, s2.state, { type: "tick" }, pr, CONFIG, t + 3000);
      assert.equal(count(tick.effects, "start_node") + count(tick.effects, "ci_ping"), 0, `${workflow}/${node}: a tick does not retry`);
    }
  });

  it("keeps the column for a base merge and a CI fix that cannot start, too", () => {
    const t = 4_000_000;
    // The merge of the base, started from a conflict before any CI state exists at this head.
    const conflicting = makePr({ conflicting: true });
    const s0 = createRunState(WORKFLOWS, "author_loop", conflicting, CONFIG, t, { entry: "babysit" });
    const sync = started(s0.effects)[0];
    assert.equal(sync.nodeId, "ci_sync");
    const s1 = dispatch(WORKFLOWS, s0.state, cannotStart(sync.id), conflicting, CONFIG, t + 1000);
    assert.equal(s1.state.currentNode, "babysit");
    assert.deepEqual([s1.state.ci.head, s1.state.ci.outcome, s1.state.ci.note], [conflicting.headSha, "needs_human", `could not start the merge of main: ${ERROR}`]);
    assert.equal(count(s1.effects, "ci_ping"), 1);
    // The sync executor recorded its run at this head before it failed, so the merge is not tried again.
    const tick = dispatch(WORKFLOWS, s1.state, { type: "tick" }, { ...conflicting, triedSyncAtHead: true }, CONFIG, t + 2000);
    assert.equal(started(tick.effects).some((r) => r.nodeId === "ci_sync"), false);

    // The agent's CI fix, started by the babysitter.
    const failing = makePr({ failingChecks: [{ name: "ci/test", url: null }] });
    const b0 = createRunState(WORKFLOWS, "author_loop", failing, CONFIG, t, { entry: "babysit" });
    const verdict: BabysitNodeOutput = { outcome: "fix", cause: "unit test", detail: "the PR broke a test", jobs: ["ci/test"], expected: [], fixedBy: [], mergedFixPr: null };
    const b1 = dispatch(WORKFLOWS, b0.state, { type: "node_completed", nodeRunId: started(b0.effects)[0].id, output: verdict }, failing, CONFIG, t + 1000);
    const ciFix = started(b1.effects)[0];
    assert.equal(ciFix.nodeId, "ci_fix_work");
    const b2 = dispatch(WORKFLOWS, b1.state, cannotStart(ciFix.id), failing, CONFIG, t + 2000);
    assert.equal(b2.state.currentNode, "babysit");
    assert.deepEqual([b2.state.ci.outcome, b2.state.ci.note], ["needs_human", `could not start the agent's CI fix: ${ERROR}`]);
    assert.equal(count(b2.effects, "ci_ping"), 1);
    assert.equal(count(dispatch(WORKFLOWS, b2.state, { type: "tick" }, failing, CONFIG, t + 3000).effects, "start_node"), 0);
  });

  it("marks both reasons as local, so they stay out of the PR's public description", () => {
    assert.equal(isLocalReason(noProjectReason(makePr())), true);
    assert.equal(isLocalReason(`could not start the AI review: ${ERROR}`), true);
    assert.equal(isLocalReason("6 AI rounds without converging"), false);
    assert.equal(isLocalReason("the agent stopped: no reply"), false);
  });
});

describe("in-loop conflict sync gate (author_loop)", () => {
  const NOW: FactoryConfig = { ...CONFIG, startDelayMs: 0, botSettleMs: 0 };
  const syncOut = (overrides: Partial<SyncNodeOutput> = {}): SyncNodeOutput => ({
    run: 1,
    reason: "the branch conflicts with main",
    headBefore: "head_1111111",
    headAfter: "head_merged1",
    moved: true,
    summary: "merged main and resolved conflicts",
    asks: 0,
    resolvedLines: ["- lib/llm/src/lib.rs: kept both changes"],
    askReasons: [],
    ...overrides,
  });

  it("merges main before starting a review when a PR is already conflicting, without burning a round", () => {
    const t = 8_000_000;
    const conflicting = makePr({ conflicting: true });
    const s0 = createRunState(WORKFLOWS, "author_loop", conflicting, NOW, t);
    const sync = started(s0.effects)[0];
    assert.equal(sync.nodeId, "loop_sync");
    assert.equal(sync.executor, "ci_sync");
    assert.equal(sync.slot, "fixer");
    assert.equal(Boolean(sync.background), false);
    assert.equal(sync.writes, true);
    assert.equal(projectColumn(WORKFLOWS, s0.state, conflicting), "fixing");
    assert.equal(s0.state.counters.review_loop ?? 0, 0);
    assert.equal(s0.state.counters.loop_sync, 1);

    // Once loop_sync pushes the merged head, review starts immediately on the clean head.
    const clean = makePr({ headSha: "head_merged1", conflicting: false });
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: sync.id, output: syncOut() }, clean, NOW, t + 5000);
    assert.ok(s1.state.factoryHeads.includes("head_merged1"));
    assert.ok(s1.effects.some((e) => e.type === "post_babysit_comment"));
    const rev = started(s1.effects)[0];
    assert.equal(rev.nodeId, "review");
    assert.equal(rev.params.round, 1);
    assert.equal(rev.params.kind, "full");
    assert.equal(s1.state.counters.review_loop ?? 0, 0);
  });

  it("merges main before fix_work if conflicts appear during review, and re-reviews resolved conflicts even when fix_work makes 0 commits", () => {
    const t = 8_100_000;
    const pr = makePr({ conflicting: true });
    const s0 = createRunState(WORKFLOWS, "author_loop", pr, NOW, t, {
      entry: "after_review",
      params: { round: 1, kind: "full", headSha: pr.headSha, high: 2, newHigh: 2 },
    });
    const sync = started(s0.effects)[0];
    assert.equal(sync.nodeId, "loop_sync");
    assert.equal(s0.state.reviewedHead, pr.headSha);

    // Conflicts resolved -> reviewedHead stays at head_1111111 so conflict resolutions cannot escape review.
    const merged = makePr({ headSha: "head_merged1", conflicting: false, postedRounds: 1, lastRound: { round: 1, headSha: pr.headSha, status: "posted", kind: "full", highValue: 2 } });
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: sync.id, output: syncOut() }, merged, NOW, t + 5000);
    assert.equal(s1.state.reviewedHead, pr.headSha);
    const fix = started(s1.effects)[0];
    assert.equal(fix.nodeId, "fix_work");
    assert.equal(fix.params.trigger, "round:1");

    // If fix_work makes 0 commits -> fix_publish -> fix_done sees reviewedHead !== headSha and routes to review_gate.
    const noCommits: FixWorkOutput = { run: 2, kind: "fix", trigger: "round:1", headBefore: merged.headSha, headAfter: merged.headSha, localCommits: [], pushed: false, summary: "skipped all", asks: 0, itemLines: [] };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: fix.id, output: noCommits }, merged, NOW, t + 6000);
    const pub = started(s2.effects)[0];
    assert.equal(pub.nodeId, "fix_publish");
    const pubDone: FixPublishOutput = { run: 2, kind: "fix", trigger: "round:1", headBefore: merged.headSha, headAfter: merged.headSha, moved: false, summary: "replied", asks: 0, itemLines: [] };
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: pub.id, output: pubDone }, merged, NOW, t + 7000);
    const rev2 = started(s3.effects)[0];
    assert.equal(rev2.nodeId, "review");
    assert.equal(rev2.params.round, 2);
  });

  it("carries reviewedHead across a clean merge before fix_work or ready_gate, and re-reviews a conflicted merge before ready_gate", () => {
    const t = 8_200_000;
    const base = makePr({ conflicting: true, postedRounds: 2, fullRoundCount: 2, lastFullRoundHead: "head_1111111", hasDeslopRun: true, lastRound: { round: 2, headSha: "head_1111111", status: "posted", kind: "full", highValue: 0 } });

    // Clean merge before ready_gate -> straight to babysit with ready_for_you.
    const sClean0 = createRunState(WORKFLOWS, "author_loop", base, NOW, t, { entry: "after_review", params: { round: 2, kind: "full", headSha: base.headSha, high: 0, newHigh: 0 } });
    const syncClean = started(sClean0.effects)[0];
    assert.equal(syncClean.nodeId, "loop_sync");
    const mergedClean = { ...base, headSha: "head_clean2", conflicting: false };
    const sClean1 = dispatch(WORKFLOWS, sClean0.state, { type: "node_completed", nodeRunId: syncClean.id, output: syncOut({ headAfter: "head_clean2", resolvedLines: [] }) }, mergedClean, NOW, t + 5000);
    assert.equal(sClean1.state.currentNode, "babysit");
    assert.equal(sClean1.state.reviewedHead, "head_clean2");
    assert.ok(sClean1.effects.some((e) => e.type === "notify" && e.event === "ready_for_you"));

    // Conflicted merge before ready_gate -> routes to review_gate to review conflict resolution instead of saying ready.
    const sConf0 = createRunState(WORKFLOWS, "author_loop", base, NOW, t, { entry: "after_review", params: { round: 2, kind: "full", headSha: base.headSha, high: 0, newHigh: 0 } });
    const syncConf = started(sConf0.effects)[0];
    const mergedConf = { ...base, headSha: "head_conf2", conflicting: false };
    const sConf1 = dispatch(WORKFLOWS, sConf0.state, { type: "node_completed", nodeRunId: syncConf.id, output: syncOut({ headAfter: "head_conf2" }) }, mergedConf, NOW, t + 5000);
    assert.equal(started(sConf1.effects)[0].nodeId, "review");
    assert.equal(sConf1.effects.some((e) => e.type === "notify" && e.event === "ready_for_you"), false);
  });

  it("stops in needs_you on ASK, no-op, start failure, triedSyncAtHead, or cap hit, and resets cap on a person push", () => {
    const t = 8_300_000;
    const conflicting = makePr({ conflicting: true });

    // ASK from sync agent -> needs_you.
    const s0 = createRunState(WORKFLOWS, "author_loop", conflicting, NOW, t);
    const sAsk = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: started(s0.effects)[0].id, output: syncOut({ moved: false, asks: 1, askReasons: ["two incompatible router APIs"] }) }, conflicting, NOW, t + 1000);
    assert.equal(sAsk.state.currentNode, "needs_you");
    assert.match(sAsk.state.needsYou ?? "", /merging main needs your call: two incompatible router APIs/);
    assert.ok(sAsk.effects.some((e) => e.type === "notify" && e.event === "needs_you"));

    // Start failure -> needs_you naming the merge of main.
    const sStartFail = dispatch(WORKFLOWS, s0.state, { type: "node_failed", nodeRunId: started(s0.effects)[0].id, error: "worktree locked", atStart: true }, conflicting, NOW, t + 1000);
    assert.equal(sStartFail.state.currentNode, "needs_you");
    assert.equal(sStartFail.state.needsYou, "could not start the merge of main: worktree locked");

    // Cap at 2 syncs in one loop -> 3rd conflict goes to needs_you, then person push resets counter.
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: started(s0.effects)[0].id, output: syncOut({ headAfter: "head_m1" }) }, makePr({ headSha: "head_m1", conflicting: true }), NOW, t + 2000);
    assert.equal(started(s1.effects)[0].nodeId, "loop_sync");
    assert.equal(s1.state.counters.loop_sync, 2);
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: started(s1.effects)[0].id, output: syncOut({ headBefore: "head_m1", headAfter: "head_m2" }) }, makePr({ headSha: "head_m2", conflicting: true }), NOW, t + 4000);
    assert.equal(s2.state.currentNode, "needs_you");
    assert.match(s2.state.needsYou ?? "", /merged main 2 times in this loop/);

    // A human push (even before round 1 ever posted) resumes from needs_you and resets loop_sync cap.
    const pushedClean = makePr({ headSha: "head_human", conflicting: false });
    const sMoved = dispatch(WORKFLOWS, s2.state, { type: "head_moved", headSha: pushedClean.headSha, baseSha: pushedClean.baseSha }, pushedClean, NOW, t + 5000);
    // If main drifts again by the time the push settles, loop_sync starts fresh at 1.
    const sReset = dispatch(WORKFLOWS, sMoved.state, { type: "tick" }, { ...pushedClean, conflicting: true }, NOW, t + 5000 + CONFIG.settleMs);
    assert.equal(started(sReset.effects)[0].nodeId, "loop_sync");
    assert.equal(sReset.state.counters.loop_sync, 1);

    // And a clean push after stopping before round 1 starts review directly with cap reset.
    const sReview = dispatch(WORKFLOWS, sMoved.state, { type: "tick" }, pushedClean, NOW, t + 5000 + CONFIG.settleMs);
    assert.equal(started(sReview.effects)[0].nodeId, "review");
    assert.equal(sReview.state.counters.loop_sync, 0);
  });

  it("handles takeover during loop_sync and leaves teammate review_loop untouched", () => {
    const t = 8_400_000;
    const conflicting = makePr({ conflicting: true });
    const s0 = createRunState(WORKFLOWS, "author_loop", conflicting, NOW, t);
    assert.equal(started(s0.effects)[0].nodeId, "loop_sync");

    const held = dispatch(WORKFLOWS, s0.state, { type: "hold", by: "you", note: "merging manually" }, conflicting, NOW, t + 1000);
    assert.equal(held.state.taken?.interrupted?.nodeId, "loop_sync");
    assert.ok(held.effects.some((e) => e.type === "stop_node"));

    // Release without moving head -> restarts loop_sync.
    const sameHead = dispatch(WORKFLOWS, held.state, { type: "release", headMoved: false }, conflicting, NOW, t + 2000);
    assert.equal(started(sameHead.effects)[0].nodeId, "loop_sync");

    // Release after you resolved & pushed -> resets loop_sync cap and reviews immediately.
    const resolved = makePr({ headSha: "head_manual", conflicting: false });
    const movedHead = dispatch(WORKFLOWS, held.state, { type: "release", headMoved: true }, resolved, NOW, t + 2000);
    assert.equal(started(movedHead.effects)[0].nodeId, "review");
    assert.equal(movedHead.state.counters.loop_sync, 0);

    // Teammate PR in review_loop does not run loop_sync on conflicts.
    const teammate = makePr({ mine: false, canAct: true, conflicting: true });
    const t0 = createRunState(WORKFLOWS, "review_loop", teammate, NOW, t);
    assert.equal(started(t0.effects)[0].nodeId, "review");
  });

  it("does not race background ci_sync against a foreground review/perf on an approved PR", () => {
    const t = 8_500_000;
    const approved = makePr({ githubStage: "babysit", conflicting: false });
    const s0 = createRunState(WORKFLOWS, "author_loop", approved, NOW, t);
    const rev = started(s0.effects)[0];
    assert.equal(rev.nodeId, "review");

    // PR becomes conflicting while perf is running: tick must not spawn background ci_sync.
    const conflicting = { ...approved, conflicting: true };
    const sPerf = dispatch(
      WORKFLOWS,
      s0.state,
      { type: "node_completed", nodeRunId: rev.id, output: { round: 1, kind: "full", headSha: approved.headSha, baseSha: approved.baseSha, high: 3, newHigh: 3, perfNeeded: true, perfWhy: "hot path" } },
      conflicting,
      NOW,
      t + 1000,
    );
    const perfRun = started(sPerf.effects)[0];
    assert.equal(perfRun.nodeId, "perf");

    const tick = dispatch(WORKFLOWS, sPerf.state, { type: "tick" }, conflicting, NOW, t + 2000);
    assert.deepEqual(started(tick.effects), []);

    // When perf finishes, after_review -> sync_gate cleanly runs foreground loop_sync (not needs_you).
    const sAfter = dispatch(
      WORKFLOWS,
      tick.state,
      { type: "node_completed", nodeRunId: perfRun.id, output: { round: 1, kind: "full", headSha: approved.headSha, totalHigh: 3, newHigh: 3 } },
      conflicting,
      NOW,
      t + 3000,
    );
    assert.equal(started(sAfter.effects)[0]?.nodeId, "loop_sync");
    assert.notEqual(sAfter.state.currentNode, "needs_you");
  });
});
