import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jobLabel, questionsHint, questionsLabel, workingHint, type CardFacts } from "../../board-spec.ts";
import type { NeedsYouItem } from "../../needs-you.ts";
import type { ReviewSummary } from "../../server.ts";
import { nowLine } from "../../slack-blocks.ts";
import { createRunState, dispatch, projectCard, projectColumn } from "../engine.ts";
import type { ActiveNodeRun, FactoryConfig, FactoryEffect, FactoryRunState, PrSnapshot } from "../graph.ts";
import { BABYSIT_ONLY, WORKFLOWS, type BabysitNodeOutput, type FixPublishOutput, type FixWorkOutput, type PerfNodeOutput, type ReviewNodeOutput } from "../workflows.ts";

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
    number: 19757,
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
const workOut = (overrides: Partial<FixWorkOutput> = {}): FixWorkOutput => ({ run: 1, kind: "fix", trigger: "round:2", headBefore: "head_1111111", headAfter: "local_1", localCommits: [{ sha: "local_1", title: "fix" }], pushed: false, summary: "fixed", asks: 0, itemLines: [], ...overrides });
const pubOut = (overrides: Partial<FixPublishOutput> = {}): FixPublishOutput => ({ run: 1, kind: "fix", trigger: "round:1", headBefore: "head_1111111", headAfter: "head_1111111", moved: false, summary: "answered", asks: 0, itemLines: [], ...overrides });

/** A card at rest in a node, with the reason it holds. */
function resting(workflow: string, node: string, pr: PrSnapshot, needsYou: string | null): FactoryRunState {
  const { state } = createRunState(WORKFLOWS, workflow, { ...pr, failingChecks: [], conflicting: false }, CONFIG, 1_000_000, { entry: node });
  assert.deepEqual([state.currentNode, state.active], [node, {}]);
  return { ...state, reviewedHead: pr.headSha, needsYou };
}

/** The state with one more job in it, as the engine records a started node. */
function withJob(state: FactoryRunState, job: Partial<ActiveNodeRun> & { nodeId: string }): FactoryRunState {
  const run: ActiveNodeRun = { id: `nr_${job.nodeId}`, executor: job.nodeId, status: "running", headSha: "head_1111111", baseSha: "base_0000000", params: {}, startedAt: 1_000_000, ...job };
  return { ...state, ...(run.background ? {} : { currentNode: run.nodeId }), active: { ...state.active, [run.id]: run } };
}

/** The Waiting-on-the-author list of a PR: two questions, a bot's thread that is still open, and CI. */
const WAITING: NeedsYouItem[] = [
  { kind: "question", title: "WARNING: The gate reads the load twice", url: "https://github.com/ai-dynamo/dynamo/pull/19757#discussion_r1", note: "Keep the second read, or fold it into the first?" },
  { kind: "thread", title: "coderabbitai: Unused import", url: "https://github.com/ai-dynamo/dynamo/pull/19757#discussion_r2", note: "still open after the author's agent answered: removed in abc1234" },
  { kind: "question", title: "octocat: Should this be a flag?", url: "https://github.com/ai-dynamo/dynamo/pull/19757#discussion_r3", note: "A flag changes the public API: your call" },
  { kind: "ci", title: "CI", url: "https://github.com/ai-dynamo/dynamo/pull/19757/checks", note: "the runner is out of disk" },
];
const QUESTIONS = WAITING.filter((i) => i.kind === "question").map(({ title, url, note }) => ({ title, url, note }));

const card = (state: FactoryRunState, pr: PrSnapshot, waiting: NeedsYouItem[] = []): CardFacts => projectCard(WORKFLOWS, state, pr, waiting);
/** The card's chips as the board words them: the stop, the Working chip, the Questions chip. */
const chips = (facts: CardFacts) => ({
  needsYou: facts.needsYou === null ? null : "Needs you",
  working: facts.working.length === 0 ? null : jobLabel(facts.working[0]),
  questions: facts.questions.length === 0 ? null : questionsLabel(facts.questions.length),
});

describe("what a card says: stopped, working, and questions are three facts", () => {
  const TWO = "the author's agent has 2 questions for you";

  it("says Needs you, and nothing else, for a card that rests in its needs-you node with a reason", () => {
    const stops: [string, string, PrSnapshot, string][] = [
      ["author_loop", "needs_you", makePr(), "6 AI rounds without converging"],
      ["author_loop", "needs_you", makePr(), "the agent stopped: the check rejected 1 commit twice, so nothing was pushed"],
      ["author_loop", "needs_you", makePr(), "no bb project has a checkout of ai-dynamo/dynamo: add one"],
      ["author_loop", "needs_you", makePr(), "could not start the AI review: HTTP 400"],
      [BABYSIT_ONLY, "needs_you", makePr(), TWO],
    ];
    for (const [workflow, node, pr, why] of stops) {
      const state = resting(workflow, node, pr, why);
      assert.equal(projectColumn(WORKFLOWS, state, pr), "human_review");
      assert.deepEqual(card(state, pr), { needsYou: why, working: [], questions: [] }, why);
    }
    // No reason, no stop: a card dragged into Needs you says nothing.
    assert.equal(card(resting("author_loop", "needs_you", makePr(), null), makePr()).needsYou, null);
  });

  it("names every kind of job on the Working chip, with no Needs you", () => {
    const pr = makePr();
    const idle = resting("author_loop", "review_idle", pr, null);
    const jobs: [Partial<ActiveNodeRun> & { nodeId: string }, string][] = [
      [{ nodeId: "review", status: "queued", params: { kind: "full", round: 1 } }, "Round 1 · queued"],
      [{ nodeId: "review", params: { kind: "full", round: 1 } }, "Round 1"],
      [{ nodeId: "review", params: { kind: "delta", round: 2 } }, "Round 2"],
      [{ nodeId: "review", params: { kind: "full", round: 3 } }, "Round 3 · whole PR"],
      [{ nodeId: "perf", params: { kind: "delta", round: 2 } }, "Round 2 · perf"],
      [{ nodeId: "fix_work", params: { kind: "fix" } }, "Fixing"],
      [{ nodeId: "fix_check", params: { kind: "fix" } }, "Fix: checking commits"],
      [{ nodeId: "fix_revise", params: { kind: "fix", rejections: [{ commit: "a", reason: "no test" }, { commit: "b", reason: "wrong" }] } }, "Fix: revising 2 rejected"],
      [{ nodeId: "fix_publish", params: { kind: "fix" } }, "Fix: pushing"],
      [{ nodeId: "fix_work", params: { kind: "deslop" } }, "Deslopping"],
      [{ nodeId: "fix_check", params: { kind: "deslop" } }, "Deslop: checking commits"],
      [{ nodeId: "fix_publish", params: { kind: "deslop" } }, "Deslop: pushing"],
      [{ nodeId: "ci_babysit", background: true }, "CI babysit"],
      [{ nodeId: "ci_sync", background: true }, "Merging base"],
      [{ nodeId: "loop_sync", executor: "ci_sync" }, "Merging base"],
      [{ nodeId: "ci_fix_work", executor: "fix_work", background: true, params: { kind: "ci_fix" } }, "Fixing CI"],
      [{ nodeId: "ci_fix_check", executor: "fix_check", background: true, params: { kind: "ci_fix" } }, "CI fix: checking commits"],
      [{ nodeId: "ci_fix_revise", executor: "fix_revise", background: true, params: { kind: "ci_fix", rejections: [{ commit: "a", reason: "no" }] } }, "CI fix: revising 1 rejected"],
      [{ nodeId: "ci_fix_publish", executor: "fix_publish", background: true, params: { kind: "ci_fix" } }, "CI fix: pushing"],
      // A node this file has no name for still counts as work, under its own name.
      [{ nodeId: "security", executor: "security" }, "security"],
    ];
    for (const [job, label] of jobs) {
      const facts = card(withJob(idle, job), pr);
      assert.deepEqual(chips(facts), { needsYou: null, working: label, questions: null }, label);
      assert.deepEqual([facts.working.length, facts.working[0].queued, facts.working[0].background], [1, job.status === "queued", job.background === true], label);
    }
    // A wait is not a job: the start delay and the wait for bots keep their own chips.
    const waiting = createRunState(WORKFLOWS, "author_loop", pr, CONFIG, 1_000_000);
    assert.deepEqual(Object.values(waiting.state.active).map((r) => r.status), ["waiting"]);
    assert.deepEqual(card(waiting.state, pr).working, []);
  });

  it("takes the jobs from the nodes the workflows start, step by step through a round and a fix", () => {
    const t = 2_000_000;
    const old = makePr({ postedRounds: 1, fullRoundCount: 1, lastFullRoundHead: "head_1111111", lastRound: { round: 1, headSha: "head_1111111", status: "posted", kind: "full", highValue: 2 } });
    // The author's agent ended its run with two questions and no push: the card stops in Needs you.
    const s0 = createRunState(WORKFLOWS, "author_loop", old, CONFIG, t, { entry: "fix_done", params: pubOut({ asks: 2 }) as unknown as Record<string, unknown> });
    s0.state.reviewedHead = old.headSha;
    assert.deepEqual(chips(card(s0.state, old, WAITING)), { needsYou: "Needs you", working: null, questions: "2 questions" });
    assert.equal(card(s0.state, old, WAITING).needsYou, TWO);

    // You push. Round 2 is queued, runs, and takes its perf turn; the questions stay open and nothing needs you.
    const pr = { ...old, headSha: "head_2222222" };
    const moved = dispatch(WORKFLOWS, s0.state, { type: "head_moved", headSha: pr.headSha, baseSha: pr.baseSha }, pr, CONFIG, t + 1000);
    const s1 = dispatch(WORKFLOWS, moved.state, { type: "tick" }, pr, CONFIG, t + 1000 + CONFIG.settleMs);
    const review = started(s1.effects)[0];
    assert.equal(s1.state.needsYou, null, "the reason goes when the job starts");
    assert.deepEqual(chips(card(s1.state, pr, WAITING)), { needsYou: null, working: "Round 2 · queued", questions: "2 questions" });
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_started", nodeRunId: review.id }, pr, CONFIG, t + 2000);
    assert.equal(chips(card(s2.state, pr, WAITING)).working, "Round 2");
    const out: ReviewNodeOutput = { round: 2, kind: "delta", headSha: pr.headSha, baseSha: pr.baseSha, high: 1, newHigh: 1, perfNeeded: true, perfWhy: "request path" };
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: review.id, output: out }, pr, CONFIG, t + 3000);
    assert.equal(chips(card(s3.state, pr, WAITING)).working, "Round 2 · perf");
    const perfOut: PerfNodeOutput = { round: 2, kind: "delta", headSha: pr.headSha, totalHigh: 1, newHigh: 1 };
    const s4 = dispatch(WORKFLOWS, s3.state, { type: "node_completed", nodeRunId: started(s3.effects)[0].id, output: perfOut }, pr, CONFIG, t + 4000);

    // The fix: work, check, revise, check, publish.
    assert.deepEqual(chips(card(s4.state, pr, WAITING)), { needsYou: null, working: "Fixing", questions: "2 questions" });
    const s5 = dispatch(WORKFLOWS, s4.state, { type: "node_completed", nodeRunId: started(s4.effects)[0].id, output: workOut() }, pr, CONFIG, t + 5000);
    assert.equal(chips(card(s5.state, pr, WAITING)).working, "Fix: checking commits");
    const s6 = dispatch(WORKFLOWS, s5.state, { type: "node_completed", nodeRunId: started(s5.effects)[0].id, output: { rejected: [{ commit: "local_1", reason: "no test" }], worktree: "/wt" } }, pr, CONFIG, t + 6000);
    assert.equal(chips(card(s6.state, pr, WAITING)).working, "Fix: revising 1 rejected");
    const s7 = dispatch(WORKFLOWS, s6.state, { type: "node_completed", nodeRunId: started(s6.effects)[0].id, output: workOut({ headAfter: "local_2", localCommits: [{ sha: "local_2", title: "with a test" }] }) }, pr, CONFIG, t + 7000);
    assert.equal(chips(card(s7.state, pr, WAITING)).working, "Fix: checking commits");
    const s8 = dispatch(WORKFLOWS, s7.state, { type: "node_completed", nodeRunId: started(s7.effects)[0].id, output: { rejected: [], worktree: "/wt" } }, pr, CONFIG, t + 8000);
    assert.deepEqual(chips(card(s8.state, pr, WAITING)), { needsYou: null, working: "Fix: pushing", questions: "2 questions" });
  });

  it("shows open questions whether or not anything runs, and only the question items of the Waiting-on-the-author list", () => {
    const pr = makePr();
    // At rest in Babysit with nothing running: the questions alone.
    const babysit = card(resting("author_loop", "babysit", pr, null), pr, WAITING);
    assert.deepEqual(babysit, { needsYou: null, working: [], questions: QUESTIONS });
    assert.equal(questionsLabel(babysit.questions.length), "2 questions");
    assert.equal(
      questionsHint(babysit.questions),
      "The author's agent asks you:\n- WARNING: The gate reads the load twice: Keep the second read, or fold it into the first?\n- octocat: Should this be a flag?: A flag changes the public API: your call",
    );
    assert.equal(questionsLabel(1), "1 question");
    // The bot's open thread and CI are in the PR description's section, not on the chip.
    assert.deepEqual(card(resting("author_loop", "babysit", pr, null), pr, WAITING.filter((i) => i.kind !== "question")).questions, []);
    // A merged or closed PR has no section, and no questions: on the card, in `factory show`, or on Slack.
    for (const state of ["MERGED", "CLOSED"]) {
      assert.deepEqual(card(resting("author_loop", "babysit", pr, "left over"), { ...pr, state }, WAITING), { needsYou: null, working: [], questions: [] }, state);
    }
  });

  it("caps the Questions tooltip, which a browser cuts when it is long", () => {
    const long = "Keep the second read of the load, which the gate needs for ranks that are not eligible, or fold it into the first read and pass the value down through the three callers that sit between them?";
    const many = Array.from({ length: 23 }, (_, i) => ({ title: `WARNING: Finding ${i + 1} ${"with a long title ".repeat(6)}`, url: "", note: `${long}\n\nSecond paragraph.` }));
    const lines = questionsHint(many).split("\n");
    assert.equal(lines.length, 10);
    assert.equal(lines[0], "The author's agent asks you:");
    assert.match(lines[1], /^- WARNING: Finding 1 with a long title .*…: Keep the second read .*…$/);
    assert.match(lines[8], /^- WARNING: Finding 8 /);
    assert.equal(lines[9], "and 15 more, listed at the bottom of the PR description");
    assert.ok(lines.slice(1, 9).every((line) => Array.from(line).length <= 162), "each question is one short line");
    assert.ok(questionsHint(many).length < 1_500);
    // Eight or fewer: all of them, and no count.
    assert.equal(questionsHint(many.slice(0, 8)).split("\n").length, 9);
    assert.equal(questionsLabel(many.length), "23 questions");
  });

  it("shows 2 questions and Fixing, and no Needs you, for the PR whose fix run started after it stopped with questions", () => {
    // The live card: round 2 ran after a push and its fix run is working, with the reason of the earlier stop still stored.
    const pr = makePr({ githubStage: "unreviewed" });
    const state = withJob(resting("author_loop", "needs_you", pr, TWO), { nodeId: "fix_work", slot: "fixer", writes: true, params: { kind: "fix", trigger: "round:2" } });
    assert.deepEqual([state.currentNode, state.needsYou], ["fix_work", TWO]);
    const facts = card(state, pr, WAITING);
    assert.deepEqual(chips(facts), { needsYou: null, working: "Fixing", questions: "2 questions" });
    assert.equal(workingHint(facts.working), "The author's agent commits, a fresh-context check reads each commit, and only then is anything pushed");

    // Slack's card says the same.
    const slack = { mergeable: "MERGEABLE", factory: { ...facts, taken: null, holdUntil: null, babysit: null, ci: null } } as unknown as ReviewSummary;
    assert.equal(nowLine(slack), "fixing · 2 questions for you");
  });

  it("does not say Needs you for a reason left over while a foreground job runs, is queued, or waits", () => {
    const pr = makePr();
    const stopped = resting("author_loop", "needs_you", pr, TWO);
    for (const job of [
      { nodeId: "review", status: "queued" as const, params: { kind: "delta", round: 2 } },
      { nodeId: "review", params: { kind: "delta", round: 2 } },
      { nodeId: "perf", params: { kind: "delta", round: 2 } },
      { nodeId: "fix_work", params: { kind: "fix" } },
      { nodeId: "fix_check", params: { kind: "fix" } },
      { nodeId: "fix_publish", params: { kind: "deslop" } },
    ]) {
      const facts = card(withJob(stopped, job), pr);
      assert.equal(facts.needsYou, null, job.nodeId);
      assert.equal(facts.working.length, 1, job.nodeId);
    }
    // The wait for bot reviews is the loop carrying on, too.
    const wait: FactoryRunState = { ...stopped, currentNode: "bot_settle_wait", active: { wait_1: { id: "wait_1", nodeId: "bot_settle_wait", status: "waiting", headSha: pr.headSha, baseSha: pr.baseSha, params: { waitKind: "bot_settle" }, startedAt: 0, wakeAt: 1 } } };
    assert.deepEqual(card(wait, pr), { needsYou: null, working: [], questions: [] });
    // A reason is a stop only where a card rests for you: not in Review, and not in Fix and check with its job gone.
    assert.equal(card(resting("author_loop", "review_idle", pr, TWO), pr).needsYou, null);
    assert.equal(card({ ...stopped, currentNode: "fix_work" }, pr).needsYou, null);
  });

  it("keeps the stop while background CI work runs, and shows that work", () => {
    const t = 3_000_000;
    const failing = makePr({ failingChecks: [{ name: "ci/test", url: null }] });
    const s0 = resting("author_loop", "needs_you", failing, TWO);
    // The CI babysitter starts in the background: the card still needs you, and says what runs.
    const s1 = dispatch(WORKFLOWS, s0, { type: "tick" }, failing, CONFIG, t);
    const sitter = started(s1.effects)[0];
    assert.deepEqual([sitter.nodeId, sitter.background, s1.state.currentNode, s1.state.needsYou], ["ci_babysit", true, "needs_you", TWO]);
    assert.deepEqual(chips(card(s1.state, failing, WAITING)), { needsYou: "Needs you", working: "CI babysit", questions: "2 questions" });
    assert.equal(card(s1.state, failing).working[0].background, true);

    // It finds a failure the PR caused: the CI fix runs in the background, its commits are checked, and the stop stays.
    const verdict: BabysitNodeOutput = { outcome: "fix", cause: "unit test", detail: "the PR broke a test", jobs: ["ci/test"], expected: [], fixedBy: [], mergedFixPr: null };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: sitter.id, output: verdict }, failing, CONFIG, t + 1000);
    assert.deepEqual(chips(card(s2.state, failing)), { needsYou: "Needs you", working: "Fixing CI", questions: null });
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: started(s2.effects)[0].id, output: workOut({ kind: "ci_fix", trigger: "ci:the PR broke a test" }) }, failing, CONFIG, t + 2000);
    assert.deepEqual(chips(card(s3.state, failing)), { needsYou: "Needs you", working: "CI fix: checking commits", questions: null });
    assert.equal(s3.state.needsYou, TWO);

    // A conflict: the base merge, in the background.
    const conflicting = makePr({ conflicting: true });
    const sync = dispatch(WORKFLOWS, resting("author_loop", "needs_you", conflicting, TWO), { type: "tick" }, conflicting, CONFIG, t);
    assert.deepEqual(chips(card(sync.state, conflicting)), { needsYou: "Needs you", working: "Merging base", questions: null });

    // A foreground job and a background one: the chip names the foreground job, its tooltip the other.
    const both = withJob(withJob(resting("author_loop", "review_idle", failing, null), { nodeId: "ci_babysit", background: true }), { nodeId: "review", params: { kind: "delta", round: 2 } });
    const facts = card(both, failing);
    assert.deepEqual(facts.working.map(jobLabel), ["Round 2", "CI babysit"]);
    assert.equal(workingHint(facts.working), "A review of what changed since the last round\nAlso running: CI babysit");
  });

  it("says Needs you in Babysit only when CI care handed CI to you", () => {
    const t = 4_000_000;
    const done = makePr({ postedRounds: 2, fullRoundCount: 2, lastFullRoundHead: "head_1111111", hasDeslopRun: true, lastRound: { round: 2, headSha: "head_1111111", status: "posted", kind: "full", highValue: 0 } });
    const failing = { ...done, failingChecks: [{ name: "ci/test", url: null }] };
    // The loop ends with CI failing: the card is in Babysit, the babysitter runs, and nothing needs you.
    const s0 = createRunState(WORKFLOWS, "author_loop", failing, { ...CONFIG, botSettleMs: 0 }, t, { entry: "after_review", params: { round: 2, kind: "full", headSha: failing.headSha, high: 0, newHigh: 0 } });
    assert.deepEqual([s0.state.currentNode, s0.state.needsYou], ["babysit", null]);
    assert.deepEqual(chips(card(s0.state, failing)), { needsYou: null, working: "CI babysit", questions: null });

    // The babysitter cannot settle it: the reason is on the card.
    const verdict: BabysitNodeOutput = { outcome: "needs_human", cause: "disk", detail: "the runner is out of disk", jobs: [], expected: [], fixedBy: [], mergedFixPr: null };
    const s1 = dispatch(WORKFLOWS, s0.state, { type: "node_completed", nodeRunId: started(s0.effects)[0].id, output: verdict }, failing, CONFIG, t + 1000);
    assert.deepEqual(card(s1.state, failing), { needsYou: "the runner is out of disk", working: [], questions: [] });
  });

  it("keeps Your review's meaning on someone else's PR, shows the work there, and never the questions", () => {
    const theirs = makePr({ mine: false, canAct: false });
    const why = "AI round 2 found nothing above a nit";
    // Your review is the lane's resting column: the card says why it is your turn.
    const yours = resting("review_loop", "human_review", theirs, why);
    assert.equal(projectColumn(WORKFLOWS, yours, theirs), "human_review");
    assert.deepEqual(card(yours, theirs, WAITING), { needsYou: why, working: [], questions: [] });

    // A round on a new push: the Working chip, and the earlier reason does not show.
    assert.deepEqual(chips(card(withJob(yours, { nodeId: "review", status: "queued", params: { kind: "delta", round: 3 } }), theirs, WAITING)), { needsYou: null, working: "Round 3 · queued", questions: null });
    assert.deepEqual(chips(card(withJob(yours, { nodeId: "perf", params: { kind: "delta", round: 3 } }), theirs)), { needsYou: null, working: "Round 3 · perf", questions: null });

    // Waiting for the author, in Review or in Changes requested: a reason left over is not a stop.
    assert.equal(card(resting("review_loop", "review_idle", theirs, why), theirs).needsYou, null);
    assert.equal(card(resting("review_loop", "changes_requested", theirs, why), theirs).needsYou, null);

    // Approved and reviewed at this head, the card shows in Babysit wherever it rests. The reason it holds is the hand-off
    // to Your review, not a stop: it does not show, whatever CI does short of handing itself to you.
    const approved = makePr({ mine: false, canAct: false, githubStage: "babysit" });
    for (const node of ["human_review", "review_idle", "changes_requested"]) {
      const handed = resting("review_loop", node, approved, why);
      assert.equal(projectColumn(WORKFLOWS, handed, approved), "babysit");
      assert.equal(card(handed, approved).needsYou, null, node);
      for (const outcome of ["running", "rerun", "waiting", "blocked", "ok"]) {
        const ci = { ...handed.ci, head: approved.headSha, outcome, note: outcome === "blocked" ? "blocked on the base branch" : "" };
        assert.equal(card({ ...handed, ci }, approved).needsYou, null, `${node}, CI ${outcome}`);
      }
      // CI handed to you with nothing said (the pass cap, reached before the approval): still not the hand-off reason.
      assert.equal(card({ ...handed, ci: { ...handed.ci, head: approved.headSha, outcome: "needs_human", note: "" } }, approved).needsYou, null, node);
    }
    // A stop on this machine is a stop wherever the card shows: an approved card in Babysit still says it.
    for (const local of ["no bb project has a checkout of o/r: add one", "could not start the CI babysitter: HTTP 400"]) {
      assert.equal(card(resting("review_loop", "human_review", approved, local), approved).needsYou, local);
    }
    // The same card before the approval is in Your review, and says why.
    assert.equal(card(resting("review_loop", "human_review", approved, why), { ...approved, githubStage: "unreviewed" }).needsYou, why);

    // CI care hands CI to you: a stop, with what CI care said, through the real babysitter.
    const failing = { ...approved, failingChecks: [{ name: "ci/test", url: null }] };
    const s1 = dispatch(WORKFLOWS, resting("review_loop", "human_review", approved, why), { type: "tick" }, failing, CONFIG, 6_000_000);
    assert.deepEqual(chips(card(s1.state, failing)), { needsYou: null, working: "CI babysit", questions: null });
    const said = "the branch conflicts with main; the factory does not push to this PR";
    const verdict: BabysitNodeOutput = { outcome: "needs_human", cause: "conflict", detail: said, jobs: [], expected: [], fixedBy: [], mergedFixPr: null };
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: started(s1.effects)[0].id, output: verdict }, failing, CONFIG, 6_001_000);
    assert.equal(projectColumn(WORKFLOWS, s2.state, failing), "babysit");
    assert.deepEqual(card(s2.state, failing), { needsYou: said, working: [], questions: [] });
    // A push while it waits for the author in Review: the head is not reviewed, the card leaves Babysit, and what CI said was about the old head.
    const pushed = { ...failing, headSha: "head_2222222" };
    const waiting = { ...s2.state, currentNode: "review_idle" };
    assert.equal(card(waiting, failing).needsYou, said);
    assert.equal(projectColumn(WORKFLOWS, waiting, pushed), "ai_review");
    assert.equal(card(waiting, pushed).needsYou, null);
  });

  it("covers babysit-only: CI work and the author's agent show as working, and its needs-you node is the stop", () => {
    const t = 5_000_000;
    const pr = makePr();
    const parked = resting(BABYSIT_ONLY, "babysit", pr, null);
    assert.deepEqual(card(parked, pr), { needsYou: null, working: [], questions: [] });

    // A reviewer's comments: the author's agent, in the foreground.
    const s1 = dispatch(WORKFLOWS, parked, { type: "tick" }, { ...pr, hasFreshHumanReview: true }, CONFIG, t);
    assert.deepEqual(chips(card(s1.state, pr, WAITING)), { needsYou: null, working: "Fixing", questions: "2 questions" });
    // It ends with a question: the mode's Needs you.
    const s2 = dispatch(WORKFLOWS, s1.state, { type: "node_completed", nodeRunId: started(s1.effects)[0].id, output: workOut({ localCommits: [], headAfter: null }) }, pr, CONFIG, t + 1000);
    const s3 = dispatch(WORKFLOWS, s2.state, { type: "node_completed", nodeRunId: started(s2.effects)[0].id, output: pubOut({ asks: 1 }) }, pr, CONFIG, t + 2000);
    assert.deepEqual([s3.state.workflowId, s3.state.currentNode], [BABYSIT_ONLY, "needs_you"]);
    assert.deepEqual(card(s3.state, pr), { needsYou: "the author's agent has 1 question for you", working: [], questions: [] });

    // CI care in the background, and CI handed to you.
    const failing = { ...pr, failingChecks: [{ name: "ci/test", url: null }] };
    const s4 = dispatch(WORKFLOWS, parked, { type: "tick" }, failing, CONFIG, t);
    assert.deepEqual(chips(card(s4.state, failing)), { needsYou: null, working: "CI babysit", questions: null });
    const verdict: BabysitNodeOutput = { outcome: "needs_human", cause: "disk", detail: "the runner is out of disk", jobs: [], expected: [], fixedBy: [], mergedFixPr: null };
    const s5 = dispatch(WORKFLOWS, s4.state, { type: "node_completed", nodeRunId: started(s4.effects)[0].id, output: verdict }, failing, CONFIG, t + 1000);
    assert.deepEqual(card(s5.state, failing), { needsYou: "the runner is out of disk", working: [], questions: [] });
  });

  it("says the same on Slack's card as on the board's", () => {
    const line = (facts: CardFacts, more: Record<string, unknown> = {}) => nowLine({ mergeable: "MERGEABLE", factory: { ...facts, taken: null, holdUntil: null, babysit: null, ci: null, ...more } } as unknown as ReviewSummary);
    const pr = makePr();
    const stopped = resting("author_loop", "needs_you", pr, TWO);
    assert.equal(line(card(stopped, pr, WAITING)), `needs you: ${TWO} · 2 questions for you`);
    assert.equal(line(card(withJob(stopped, { nodeId: "review", status: "queued", params: { kind: "delta", round: 2 } }), pr)), "AI round 2 queued");
    assert.equal(line(card(withJob(stopped, { nodeId: "perf", params: { kind: "delta", round: 2 } }), pr)), "AI round 2: perf review");
    assert.equal(line(card(withJob(stopped, { nodeId: "fix_check", params: { kind: "deslop" } }), pr)), "deslopping: commits being checked");
    assert.equal(line(card(withJob(stopped, { nodeId: "ci_sync", background: true }), pr)), `needs you: ${TWO} · merging the base`);
    assert.equal(line(card(withJob(stopped, { nodeId: "ci_fix_work", executor: "fix_work", background: true, params: { kind: "ci_fix" } }), pr)), `needs you: ${TWO} · fixing CI`);
    // You have the PR: that is all the line says, as before.
    assert.match(line(card(stopped, pr, WAITING), { taken: { at: 0, by: "you", note: "" } }), /^you have it/);
    // Nothing stopped and no foreground job: the wait for bots or what blocks the merge, as before, next to background CI work and the questions.
    const babysit = resting("author_loop", "babysit", pr, null);
    assert.equal(line(card(babysit, pr)), "");
    assert.equal(line(card(babysit, pr), { holdUntil: 1 }), "waiting for bot reviews before ready");
    assert.equal(line(card(babysit, pr, WAITING), { babysit: "blocked", ci: { cause: "", fixedBy: [], note: "blocked on the base branch" } }), "CI blocked on the base branch · 2 questions for you");
    assert.equal(line(card(withJob(babysit, { nodeId: "ci_babysit", background: true }), pr), { holdUntil: 1 }), "CI babysit pass · waiting for bot reviews before ready");
  });
});
