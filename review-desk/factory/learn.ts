// Post-merge learn job: compares human reviewer comments against AI findings
// and records recall + addressed rate to telemetry.
import { FACTORY_MARKER, FACTORY_THREAD, LEARN_FENCE, hasReply, parseLearnReply } from "../factory-spec.ts";
import { learnPrompt } from "../factory-prompts.ts";
import { ghHostOf } from "../host-contract.ts";
import { withNeedsYou } from "../needs-you.ts";
import type { FactoryStore } from "./store.ts";
import type { FactoryTelemetry } from "./telemetry.ts";
import type { FactoryHostDeps, FixRunRow, FixRunView, ReviewRow } from "./types.ts";

interface FindingOutcome {
  id: string;
  label: string;
  source: string;
  model: string | null;
  status: string;
}

function addressedRate(findings: FindingOutcome[], judged: { id: string; outcome: string }[]) {
  const verdict = new Map(judged.map((j) => [j.id, j.outcome]));
  const outcome = (f: FindingOutcome) => (f.status === "fixed" ? "addressed" : f.status === "obsolete" ? "declined" : verdict.get(f.id) ?? "unjudged");
  const tally = (rows: FindingOutcome[]) => {
    const t = { posted: rows.length, addressed: 0, declined: 0, ignored: 0, unjudged: 0 };
    for (const f of rows) t[outcome(f) as "addressed" | "declined" | "ignored" | "unjudged"]++;
    return t;
  };
  const by = (key: (f: FindingOutcome) => string) => Object.fromEntries([...new Set(findings.map(key))].map((k) => [k, tally(findings.filter((f) => key(f) === k))]));
  return { ...tally(findings), byLabel: by((f) => f.label), bySource: by((f) => f.source), byModel: by((f) => f.model ?? "unknown") };
}

export function createLearnRunner(opts: {
  deps: FactoryHostDeps;
  store: FactoryStore;
  telemetry: FactoryTelemetry;
  isMine: (row: ReviewRow) => boolean;
  viewerLogin: (row: ReviewRow) => Promise<string>;
  toFixRun: (r: FixRunRow) => FixRunView;
  stillWorking: (threadId: string, job: string, fence: string, text: string | null, error: string | null, current: () => string | null | undefined) => boolean;
}) {
  const { deps, store, telemetry } = opts;
  const { q } = store;
  const s = deps.settings;
  const hostOpts = (row: ReviewRow) => ({ hostId: row.host_id });
  const prLabel = (row: ReviewRow) => `${row.owner}/${row.repo}#${row.number}`;

  function learnIntro(row: ReviewRow): string {
    return [
      `You compare what human reviewers said on merged pull request #${row.number} of ${row.owner}/${row.repo} ("${row.title}") with what the AI review found. Answer with exactly one fenced block tagged ${LEARN_FENCE} containing JSON, and nothing after it.`,
      `The PR's worktree is ${row.worktree}; run git and gh there when you need the code. You are read-only: never modify files, commit, push, or post to GitHub.`,
    ].join("\n");
  }

  async function startLearn(row: ReviewRow, force = false): Promise<string> {
    const rounds = q.rounds.all(row.id).filter((r) => r.status === "posted");
    if (rounds.length === 0) return "no AI round ran on this PR";
    const known = q.learnJob.get(row.id);
    if (known !== undefined && !force) return `already ${known.status}`;
    const login = await opts.viewerLogin(row);
    const threads = await deps.refreshThreads(row).catch(() => deps.cachedThreads(row));
    const conversation = (await deps.host.call("gh_conversation", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number }, hostOpts(row))) as {
      reviews: { url: string | null; author: string; state: string; body: string; submittedAt: string | null }[];
      comments: { url: string | null; author: string; body: string; createdAt: string | null }[];
    };
    const factoryPosted = (body: string) =>
      body.includes(FACTORY_MARKER) || FACTORY_THREAD.test(body.split("\n")[0] ?? "") || /\(AI final check\)/.test(body.split("\n")[0] ?? "");
    const clip = (text: string, n: number) => (text.length <= n ? text : `${text.slice(0, n)}...`);

    const commitOf = new Map<string, string>();
    try {
      const res = (await deps.host.call("gh_comment_commits", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number }, hostOpts(row))) as {
        commits: { url: string; commitId: string }[];
      };
      for (const c of res.commits) commitOf.set(c.url, c.commitId);
    } catch (cause) {
      deps.bb.log.warn(`comment commits of ${prLabel(row)}: ${deps.errorMessage(cause)}`);
    }

    const commits = new Map<string, Promise<boolean>>();
    const hasCommit = (sha: string): Promise<boolean> => {
      let hit = commits.get(sha);
      if (hit === undefined) {
        hit = deps.host.call("git_commit", { worktree: row.worktree, sha }, hostOpts(row)).then(() => true, () => false);
        commits.set(sha, hit);
      }
      return hit;
    };
    // A file at a commit: its text, or absent when the commit is here and has no such file (a comment on a deleted
    // file, left side). Neither when it cannot be read: a binary file, or a commit this worktree does not have.
    type Shown = { text: string | null; absent: boolean };
    const shown = new Map<string, Promise<Shown>>();
    const fileAt = (sha: string, path: string): Promise<Shown> => {
      const key = `${sha}:${path}`;
      let hit = shown.get(key);
      if (hit === undefined) {
        hit = deps.host
          .call("git_show", { worktree: row.worktree, sha, path }, hostOpts(row))
          .then(async (r: { content: string | null; binary: boolean }) => ({ text: r.content, absent: r.content === null && !r.binary && (await hasCommit(sha)) }))
          .catch(() => ({ text: null, absent: false }));
        shown.set(key, hit);
      }
      return hit;
    };

    type Timing = { commit: string | null; timing: "reviewed" | "unreviewed_head" | "before_review"; timingBy?: "content" };
    const timing = async (url: string | null, at: string | null, path: string | null): Promise<Timing> => {
      const commit = url === null ? null : commitOf.get(url) ?? null;
      const when = at === null ? Date.now() : Date.parse(at);
      const before = rounds.filter((r) => (r.finished_at ?? Infinity) <= when);
      if (before.length === 0) return { commit, timing: "before_review" };
      if (commit === null || before.some((r) => r.head_sha === commit)) return { commit, timing: "reviewed" };
      if (path !== null) {
        const commented = await fileAt(commit, path);
        if (commented.text !== null || commented.absent) {
          for (const head of new Set(before.map((r) => r.head_sha).reverse())) {
            const reviewed = await fileAt(head, path);
            if (commented.absent ? reviewed.absent : reviewed.text === commented.text) return { commit, timing: "reviewed", timingBy: "content" };
          }
        }
      }
      return { commit, timing: "unreviewed_head" };
    };

    const humans: Record<string, unknown>[] = [];
    for (const t of threads) {
      const first = t.comments[0];
      if (first === undefined || factoryPosted(first.body) || deps.isBot(first.author)) continue;
      humans.push({
        url: first.url,
        author: first.author,
        path: t.path,
        line: t.line ?? t.originalLine,
        createdAt: first.createdAt,
        ...(await timing(first.url, first.createdAt, t.path)),
        resolved: t.isResolved,
        body: clip(first.body, 4_000),
        replies: t.comments.slice(1, 6).map((c) => ({ author: c.author, body: clip(c.body, 500) })),
      });
    }
    for (const r of conversation.reviews) {
      if (r.body.trim() === "" || factoryPosted(r.body) || deps.isBot(r.author) || (r.author === login && opts.isMine(row))) continue;
      humans.push({ url: r.url, author: r.author, path: null, line: null, createdAt: r.submittedAt, ...(await timing(r.url, r.submittedAt, null)), state: r.state, body: clip(r.body, 4_000) });
    }
    for (const c of conversation.comments) {
      if (factoryPosted(c.body) || deps.isBot(c.author) || (c.author === login && opts.isMine(row))) continue;
      humans.push({ url: c.url, author: c.author, path: null, line: null, createdAt: c.createdAt, ...(await timing(c.url, c.createdAt, null)), body: clip(c.body, 4_000) });
    }

    const all = q.findings.all(row.id);
    const modelOf = new Map(rounds.map((r) => [r.round, r.model]));
    const findings = all.map((f) => ({
      id: f.id,
      round: f.round,
      label: f.severity,
      source: f.source ?? "review",
      model: modelOf.get(f.round) ?? null,
      path: f.path,
      line: f.line,
      title: f.title,
      body: clip(f.body, 800),
      status: f.status,
      note: f.note,
      inline: f.inline === 1,
    }));
    const open = findings.filter((f) => f.status === "open");
    const roundRows = rounds.map((r) => ({
      round: r.round,
      kind: r.kind === "full" ? "full" : "delta",
      model: r.model,
      headSha: r.head_sha,
      startedAt: new Date(r.started_at).toISOString(),
      finishedAt: r.finished_at === null ? null : new Date(r.finished_at).toISOString(),
      perf: r.perf,
      reviewUrl: r.review_url,
      jobId: `${row.id}:round:${r.round}`,
    }));
    const fixItems = q.fixRuns.all(row.id).map((r) => ({
      run: r.run,
      kind: r.kind,
      trigger: r.trigger,
      status: r.status,
      headBefore: r.head_before,
      headAfter: r.head_after,
      items: opts.toFixRun(r).items,
      check: opts.toFixRun(r).check,
    }));
    telemetry.emit({
      type: "pr_closed",
      reviewId: row.id,
      pr: prLabel(row),
      url: row.url,
      mine: opts.isMine(row),
      state: row.state,
      headSha: row.head_sha,
      baseRef: row.base_ref,
      prBody: clip(withNeedsYou(row.body ?? "", null), 6_000),
      humans,
      findings,
      rounds: roundRows,
      fixRuns: fixItems,
    });

    const now = Date.now();
    if (humans.length === 0 && open.length === 0) {
      const result = { total: 0, found: 0, demoted: 0, missed: 0, items: [], reviewedFirst: { total: 0, found: 0, demoted: 0, missed: 0 }, addressed: addressedRate(findings, []) };
      q.saveLearnJob.run({ review_id: row.id, thread_id: null, status: "done", result_json: JSON.stringify(result), error: null, started_at: now, finished_at: now });
      telemetry.emit({ type: "recall", reviewId: row.id, pr: prLabel(row), mine: opts.isMine(row), ...result, roundJob: roundRows.at(-1)?.jobId ?? null });
      return "no human comments and no open findings; nothing to judge";
    }

    q.saveLearnJob.run({
      review_id: row.id,
      thread_id: null,
      status: "running",
      result_json: JSON.stringify({ humans: humans.map((h) => ({ url: h.url, timing: h.timing, timingBy: h.timingBy, commit: h.commit })), findings }),
      error: null,
      started_at: now,
      finished_at: null,
    });
    try {
      const prompt = learnPrompt(deps.factoryFiles, { pr: prLabel(row), humans, findings, fixItems, rounds: roundRows, open, mergedSha: row.head_sha });
      const intro = learnIntro(row);
      telemetry.notePrompt(`${row.id}:learn`, prompt, intro);
      const projectId = await deps.chatProjectId(row);
      const shared = await deps.sharedWorkspace(row, projectId);
      const providerId = s.aiReviewProvider.trim() || s.defaultProvider;
      const providers = await deps.bb.sdk.providers.list();
      const provider = providers.find((p) => p.id === providerId);
      const modes = provider?.capabilities.permissionModes ?? [];
      const permissionMode = modes.includes("auto") ? "auto" : modes.includes("accept-edits") ? "accept-edits" : undefined;
      const thread = await deps.bb.sdk.threads.spawn({
        projectId,
        environment: shared.environmentId !== null ? { type: "reuse", environmentId: shared.environmentId } : { type: "host", hostId: row.host_id, workspace: { type: "unmanaged", path: shared.path } },
        providerId,
        ...(permissionMode ? { permissionMode } : {}),
        ...(s.aiReviewModel.trim() !== "" ? { model: s.aiReviewModel.trim() } : {}),
        title: `#${row.number} learn`,
        sectionId: await deps.sectionId(),
        visibility: "hidden",
        input: [{ type: "text", text: intro, mentions: [], visibility: "agent-only" }, { type: "text", text: prompt, mentions: [] }],
      });
      const current = q.learnJob.get(row.id);
      if (current !== undefined) q.saveLearnJob.run({ ...current, thread_id: thread.id });
      return `matching ${humans.length} human comment${humans.length === 1 ? "" : "s"} against ${findings.length} AI finding${findings.length === 1 ? "" : "s"}, and judging ${open.length} that no round closed`;
    } catch (cause) {
      q.saveLearnJob.run({ review_id: row.id, thread_id: null, status: "failed", result_json: null, error: deps.errorMessage(cause), started_at: now, finished_at: Date.now() });
      throw cause;
    }
  }

  async function completeLearn(reviewId: string, text: string | null, error: string | null): Promise<void> {
    const row = deps.getReview(reviewId);
    const job = q.learnJob.get(reviewId);
    if (row === undefined || job === undefined || job.status !== "running") return;
    const jobId = `${reviewId}:learn`;
    const providerId = s.aiReviewProvider.trim() || s.defaultProvider;
    try {
      if (error !== null || text === null) throw new Error(error ?? "the learn thread returned nothing");
      const reply = parseLearnReply(text);
      const captured = deps.parseJson<{ humans?: { url: string; timing: string; timingBy?: string; commit?: string | null }[]; findings?: FindingOutcome[] }>(job.result_json, {});
      const humanOf = new Map((captured.humans ?? []).map((h) => [h.url, h]));
      const items = reply.items.map((i) => {
        const human = humanOf.get(i.url);
        return { ...i, timing: human?.timing ?? "unknown", ...(human?.timingBy ? { timingBy: human.timingBy } : {}), commit: human?.commit ?? null };
      });
      const tally = (rows: typeof items) => ({
        total: rows.length,
        found: rows.filter((i) => i.match === "found").length,
        demoted: rows.filter((i) => i.match === "demoted").length,
        missed: rows.filter((i) => i.match === "missed").length,
      });
      const reviewedFirst = tally(items.filter((i) => i.timing === "reviewed"));
      const result = { ...tally(items), reviewedFirst, addressed: addressedRate(captured.findings ?? [], reply.findings), summary: reply.summary, items };
      q.saveLearnJob.run({ ...job, status: "done", result_json: JSON.stringify(result), finished_at: Date.now() });
      const roundJob = `${reviewId}:round:${q.rounds.all(reviewId).filter((r) => r.status === "posted").at(-1)?.round ?? 0}`;
      telemetry.emit({ type: "recall", reviewId, pr: prLabel(row), mine: opts.isMine(row), ...result, roundJob });
      telemetry.recordJob({
        jobId,
        stage: "learn",
        row,
        providerId,
        model: s.aiReviewModel,
        threadId: job.thread_id,
        startedAt: job.started_at,
        status: "ok",
        reply: text,
        result: { total: result.total, found: result.found, demoted: result.demoted, missed: result.missed, reviewedFirst, addressed: result.addressed },
      });
      if (reviewedFirst.total > 0) {
        telemetry.emitOutcome(roundJob, "human_recall", reviewedFirst.found / reviewedFirst.total, `${reviewedFirst.found} found, ${reviewedFirst.demoted} demoted, ${reviewedFirst.missed} missed of ${reviewedFirst.total} comments made on a reviewed head`);
      }
      if (result.addressed.posted > 0) {
        telemetry.emitOutcome(roundJob, "addressed_rate", result.addressed.addressed / result.addressed.posted, `${result.addressed.addressed} of ${result.addressed.posted} AI findings led to a change`);
      }
    } catch (cause) {
      q.saveLearnJob.run({ ...job, status: "failed", error: deps.errorMessage(cause).slice(0, 2_000), finished_at: Date.now() });
      telemetry.recordJob({ jobId, stage: "learn", row, providerId, model: s.aiReviewModel, threadId: job.thread_id, startedAt: job.started_at, status: "failed", error: deps.errorMessage(cause), reply: text });
      deps.bb.log.warn(`learn on ${prLabel(row)}: ${deps.errorMessage(cause)}`);
    }
    if (job.thread_id !== null) await deps.bb.sdk.threads.archive({ threadId: job.thread_id }).catch(() => undefined);
  }

  function handleThreadDone(threadId: string, text: string | null, error: string | null): boolean {
    const learn = q.learnJobByThread.get(threadId);
    if (learn === undefined) return false;
    if (error === null && !hasReply(text, LEARN_FENCE)) {
      if (opts.stillWorking(threadId, "learn", LEARN_FENCE, text, error, () => (q.learnJob.get(learn.review_id)?.status === "running" ? "learn" : null))) return true;
    }
    void completeLearn(learn.review_id, text, error);
    return true;
  }

  return { startLearn, handleThreadDone };
}
