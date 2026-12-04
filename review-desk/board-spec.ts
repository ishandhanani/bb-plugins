// The board over tracked pull requests, shared by server.ts and app.tsx.
//
// You add a PR to the board; that starts the factory, approved or not. An open
// PR then sits in the column its auto stage says: the PR factory's stage, or
// GitHub's state when it is not in the factory. Someone else's PR shows in
// Babysit once a person has approved it and the factory has reviewed its
// current head. A card you put in Babysit by hand is babysit-only: CI is cared
// for and no AI review round runs until you drag it to another column.
// You can drag a card somewhere else; a dragged card holds its
// column until the auto stage changes, then follows it again. A merged or
// closed PR leaves the columns (stage null) and waits in the "merged or
// closed" strip until you remove it.
//
// The factory is one loop: Review -> Fix and check -> Review, until the head a
// round reviewed is the PR's current head and nothing above a nit is open.
// Then the PR is ready for you. Nothing requests reviewers for you.
export const BOARD_STAGES = ["unreviewed", "ai_review", "fixing", "human_review", "changes_requested", "babysit"] as const;
export type BoardStage = (typeof BOARD_STAGES)[number];

export const BOARD_STAGE_LABEL: Record<BoardStage, string> = {
  unreviewed: "Not started",
  ai_review: "Review",
  fixing: "Fix and check",
  human_review: "Your review",
  changes_requested: "Changes requested",
  babysit: "Babysit",
};

export const BOARD_STAGE_HINT: Record<BoardStage, string> = {
  unreviewed: "On the board, with the factory off",
  ai_review: "AI review of every pushed head: the whole PR first, then what changed; a perf review when the diff touches a request path. Every finding is posted",
  fixing: "Your PR: the author's agent fixes the feedback, a fresh-context check argues against each commit, and only then is anything pushed",
  human_review: "AI review is done at the current head; your turn to approve or comment",
  changes_requested: "A reviewer asked for changes; waiting on the author",
  babysit: "Approved by you or others and reviewed at the current head; watch CI until it merges. A new push sends it back to Review. A card you drag here yourself is CI only: no AI review until you drag it out",
};

export function isBoardStage(value: unknown): value is BoardStage {
  return typeof value === "string" && (BOARD_STAGES as readonly string[]).includes(value);
}

/** The stages the PR factory drives. Not started comes from GitHub; Babysit comes from an approval of a reviewed head, from the loop finishing on your own PR, or from your own drag (babysit-only). */
export const PIPELINE_STAGES = ["ai_review", "fixing", "human_review", "changes_requested", "babysit"] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export function isPipelineStage(value: unknown): value is PipelineStage {
  return typeof value === "string" && (PIPELINE_STAGES as readonly string[]).includes(value);
}

/**
 * The board's two rows. Your own PRs run the whole loop and end in Babysit (or
 * in Needs you, when only you can unblock them); everyone else's are reviewed
 * and handed to you.
 */
export const BOARD_LANES = [
  { id: "mine", label: "My PRs", stages: ["unreviewed", "ai_review", "fixing", "human_review", "babysit"] },
  { id: "reviewing", label: "Reviewing", stages: ["unreviewed", "ai_review", "human_review", "changes_requested", "babysit"] },
] as const satisfies readonly { id: string; label: string; stages: readonly BoardStage[] }[];
export type BoardLane = (typeof BOARD_LANES)[number]["id"];

/** Column names that read differently in a lane. */
export function stageLabel(stage: BoardStage, lane: BoardLane): string {
  if (lane === "mine" && stage === "human_review") return "Needs you";
  return BOARD_STAGE_LABEL[stage];
}

/** What a column means in a lane, for its tooltip and its empty state. */
export function stageHint(stage: BoardStage, lane: BoardLane): string {
  if (lane === "mine" && stage === "human_review") return "Only you can unblock these: a question from the author's agent, a commit the check and the agent still disagree on, or a job that stopped";
  if (lane === "mine" && stage === "babysit") return "Reviewed at the current head, nothing above a nit open. CI is babysat; request reviewers when you want. A new push, or a reviewer's comments, sends it back through the loop. A card you drag here yourself is CI only: reviewers are answered, and no AI review runs until you drag it out";
  return BOARD_STAGE_HINT[stage];
}

/** The jobs a card can say are running. round and perf: an AI review round and its perf turn. fix, deslop, ci_fix: the author's agent. sync: a merge of the base branch. babysit: a CI babysit pass. other: a node with no name here. */
export const CARD_JOB_KINDS = ["round", "perf", "fix", "deslop", "ci_fix", "sync", "babysit", "other"] as const;
export const CARD_JOB_PHASES = ["work", "check", "revise", "publish"] as const;

/** A job running or queued on a PR now. */
export interface CardJob {
  kind: (typeof CARD_JOB_KINDS)[number];
  /** The factory's node, which names a job of kind "other". */
  node: string;
  /** The step of a fix, a deslop, or a CI fix; null for the other jobs. */
  phase: (typeof CARD_JOB_PHASES)[number] | null;
  /** Waiting for a free slot: it has not started. */
  queued: boolean;
  /** CI work in the background: the card keeps its column while it runs. */
  background: boolean;
  /** round and perf: the round's number, and whether it reads the whole PR. */
  round: number;
  whole: boolean;
  /** The revise step: how many commits the check rejected. */
  rejected: number;
}

/** A question the author's agent left for you on a thread: the finding or the thread, where it is, and what must be decided. */
export interface CardQuestion {
  title: string;
  url: string;
  note: string;
}

/**
 * What a card says about its PR now: three facts that do not exclude each other. projectCard (factory/engine.ts)
 * decides them from the factory's state; the board and the Slack card only show them.
 */
export interface CardFacts {
  /** Why the factory cannot go on without you. Set only while the card rests, with no foreground job, in Needs you / Your review, or in Babysit with CI handed to you. */
  needsYou: string | null;
  /** The jobs running or queued on the PR now, the foreground job first. */
  working: CardJob[];
  /** Your own open PR: the open questions of the author's agent, whether or not a job runs. */
  questions: CardQuestion[];
}

/** A running job in a few words, for the card's Working chip. */
export function jobLabel(job: CardJob): string {
  if (job.kind === "round") return `Round ${job.round}${job.whole && job.round > 1 ? " · whole PR" : ""}${job.queued ? " · queued" : ""}`;
  if (job.kind === "perf") return `Round ${job.round} · perf`;
  if (job.kind === "sync") return "Merging base";
  if (job.kind === "babysit") return "CI babysit";
  if (job.kind === "other") return job.node;
  const name = job.kind === "deslop" ? "Deslop" : job.kind === "ci_fix" ? "CI fix" : "Fix";
  if (job.phase === "check") return `${name}: checking commits`;
  if (job.phase === "revise") return `${name}: revising ${job.rejected} rejected`;
  if (job.phase === "publish") return `${name}: pushing`;
  return job.kind === "deslop" ? "Deslopping" : job.kind === "ci_fix" ? "Fixing CI" : "Fixing";
}

/** What a running job is. */
function jobHint(job: CardJob): string {
  if (job.kind === "round") return `${job.queued ? "Queued behind other reviews. " : ""}${job.whole ? "A review of the whole PR" : "A review of what changed since the last round"}`;
  if (job.kind === "perf") return "The diff touches a request path: a performance review with the repository's perf skills";
  if (job.kind === "sync") return "The author's agent merges the base branch into the PR's branch";
  if (job.kind === "babysit") return "The CI babysitter reads the failing checks: it re-runs a job, has the base merged or the failure fixed, or hands CI to you";
  if (job.kind === "other") return "";
  return "The author's agent commits, a fresh-context check reads each commit, and only then is anything pushed";
}

/** The Working chip's tooltip: what the job it names is, and any other job that runs with it. */
export function workingHint(jobs: readonly CardJob[]): string {
  return jobs.flatMap((job, i) => (i === 0 ? [jobHint(job)] : [`Also running: ${jobLabel(job)}`])).filter((line) => line !== "").join("\n");
}

/** The Questions chip's text. */
export function questionsLabel(count: number): string {
  return `${count} question${count === 1 ? "" : "s"}`;
}

/** How many questions the Questions chip's tooltip lists: a browser cuts a long native tooltip. */
const QUESTIONS_SHOWN = 8;

/** The Questions chip's tooltip: one line for each of the first questions, the finding or the thread and what must be decided, and how many more there are. */
export function questionsHint(questions: readonly CardQuestion[]): string {
  const clip = (text: string, max: number) => {
    const flat = Array.from(text.replace(/\s+/g, " ").trim());
    return flat.length > max ? `${flat.slice(0, max - 1).join("").trimEnd()}…` : flat.join("");
  };
  const more = questions.length - QUESTIONS_SHOWN;
  return [
    "The author's agent asks you:",
    ...questions.slice(0, QUESTIONS_SHOWN).map((q) => `- ${clip(`${clip(q.title, 60)}: ${q.note}`, 160)}`),
    ...(more > 0 ? [`and ${more} more, listed at the bottom of the PR description`] : []),
  ].join("\n");
}
