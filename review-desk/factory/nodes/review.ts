// Pluggable Review & Perf node executors.
import {
  AI_LABELS,
  AI_REVIEW_FENCE,
  isHighValue,
  postedInRound,
  parseAiReply,
  reviewBody,
  reviewerIntro,
  type AiLabel,
  type PostedFinding,
} from "../../factory-spec.ts";
import { perfPrompt, perfReason, repoSkills, reviewPrompt } from "../../factory-prompts.ts";
import { withNeedsYou } from "../../needs-you.ts";
import { roundReply } from "../../slack-blocks.ts";
import type { FactoryStore } from "../store.ts";
import { clipText, type FactoryTelemetry } from "../telemetry.ts";
import type { ChangedFile, FactoryHostDeps, GhThread, NodeExecContext, NodeExecutor, ReviewRow, RoundRow, SlotSpec } from "../types.ts";
import type { PerfNodeOutput, ReviewNodeOutput } from "../workflows.ts";

function reasoning(level: string): { reasoningLevel?: string } {
  return level.trim() === "" ? {} : { reasoningLevel: level.trim() };
}

function threadLine(t: GhThread): string {
  const first = t.comments[0];
  const last = t.comments.at(-1);
  const oneLine = (body: string | undefined, n: number) => (body ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const replies =
    t.comments.length > 1 && last !== undefined
      ? ` (${t.comments.length - 1} repl${t.comments.length === 2 ? "y" : "ies"}, last by @${last.author}: ${oneLine(last.body, 100)})`
      : "";
  return `${t.path}:${t.line ?? t.originalLine ?? "?"} @${first?.author ?? "?"}: ${oneLine(first?.body, 140)}${replies}`;
}

export function toPosted(
  files: ChangedFile[],
  findings: { severity: string; path: string; line: number; endLine?: number | null; title: string; body: string; suggestion?: string | null }[],
): PostedFinding[] {
  return findings.map((f) => {
    const clean = f.path.trim().replace(/^\.\//, "");
    const path = files.find((x) => x.path === clean)?.path ?? files.find((x) => x.path.endsWith(`/${clean}`))?.path ?? clean;
    const end = typeof f.endLine === "number" && f.endLine > f.line ? Math.round(f.endLine) : null;
    return {
      severity: f.severity,
      path,
      line: end ?? Math.round(f.line),
      startLine: end === null ? null : Math.round(f.line),
      title: f.title.trim().slice(0, 200),
      body: f.body.trim(),
      suggestion: f.suggestion ?? null,
    };
  });
}

export function createReviewExecutors(deps: FactoryHostDeps, store: FactoryStore, telemetry: FactoryTelemetry): Record<string, NodeExecutor> {
  const { q } = store;
  const s = deps.settings;
  const hostOpts = (row: ReviewRow) => ({ hostId: row.host_id });

  const reviewerSpec = (ctx: NodeExecContext): SlotSpec => ({
    slot: ctx.slot,
    title: "AI review",
    intro: reviewerIntro,
    shared: true,
    workspace: ctx.prWorkspace,
    visible: false,
    providerId: s.aiReviewProvider.trim(),
    model: s.aiReviewModel,
    ...reasoning(s.factoryReasoning),
    replaceOnIntroChange: false,
  });

  const freshPassSpec = (ctx: NodeExecContext): SlotSpec => {
    const base = reviewerSpec(ctx);
    if (s.finalPassProvider.trim() === "") return { ...base, freshThread: true };
    return {
      ...base,
      title: "AI review (fresh pass)",
      providerId: s.finalPassProvider.trim(),
      model: s.finalPassModel.trim(),
      reasoningLevel: s.finalPassReasoning.trim() === "" ? undefined : s.finalPassReasoning.trim(),
      freshThread: true,
    };
  };

  async function roundPaths(row: ReviewRow, r: RoundRow, files: ChangedFile[]): Promise<string[]> {
    const prev = q.rounds.all(row.id).filter((x) => x.status === "posted" && x.round < r.round).at(-1);
    if (prev === undefined || r.kind === "full") return files.map((f) => f.path);
    const since = await deps.host
      .call("git_files", { worktree: row.worktree, baseSha: prev.head_sha, headSha: r.head_sha }, hostOpts(row))
      .catch(() => ({ files }));
    const touched = new Set((since.files as ChangedFile[]).map((f) => f.path));
    return files.map((f) => f.path).filter((path) => touched.has(path));
  }

  const reviewExecutor: NodeExecutor = {
    fence: AI_REVIEW_FENCE,

    async start(ctx) {
      const round = Number(ctx.params.round ?? q.rounds.all(ctx.reviewId).filter((r) => r.status === "posted").length + 1);
      const kind: "full" | "delta" = ctx.params.kind === "full" ? "full" : "delta";
      q.insertRound.run(ctx.reviewId, round, ctx.baseSha, ctx.headSha, Date.now(), kind);
      q.setRoundRunning.run(Date.now(), ctx.reviewId, round);
      deps.publish(ctx.reviewId, "board");

      const { files } = (await deps.host.call("git_files", { worktree: ctx.row.worktree, baseSha: ctx.baseSha, headSha: ctx.headSha }, hostOpts(ctx.row))) as {
        files: ChangedFile[];
      };
      const prev = q.rounds.all(ctx.reviewId).filter((x) => x.status === "posted" && x.round < round).at(-1);
      const stillOpenAll = q.findings.all(ctx.reviewId).filter((f) => f.status === "open");
      const prior = [...stillOpenAll.filter((f) => isHighValue(f.severity)), ...stillOpenAll.filter((f) => !isHighValue(f.severity))].slice(0, 80);
      if (ctx.isMine(ctx.row)) await ctx.ensureBranchWorktree(ctx.row);

      const jobId = `${ctx.reviewId}:round:${round}`;
      const skills = await ctx.stageSkills("review", files.map((f) => f.path), jobId);
      q.setRoundSkills.run(JSON.stringify(telemetry.getSkills(jobId)), ctx.reviewId, round);

      const prompt = reviewPrompt(deps.factoryFiles, {
        owner: ctx.row.owner,
        repo: ctx.row.repo,
        number: ctx.row.number,
        title: ctx.row.title,
        author: ctx.row.author,
        baseRef: ctx.row.base_ref,
        baseSha: ctx.baseSha,
        headSha: ctx.headSha,
        round,
        kind,
        prev: prev === undefined ? null : { baseSha: prev.base_sha, headSha: prev.head_sha },
        prior: prior.map((f) => ({ id: f.id, round: f.round, severity: f.severity, path: f.path, line: f.line, title: f.title, body: f.body })),
        threads: deps.cachedThreads(ctx.row).filter((t) => !t.isResolved).slice(0, 60).map(threadLine),
        changedPaths: files.map((f) => f.path),
        skills: skills.block,
        empirical: s.aiReviewEmpirical,
      });

      const isFreshPass = kind === "full" && prev !== undefined;
      const spec = isFreshPass ? freshPassSpec(ctx) : reviewerSpec(ctx);
      telemetry.notePrompt(jobId, prompt, spec.intro(ctx.row));
      await ctx.sendSlot(spec, prompt, isFreshPass ? { fallback: { ...reviewerSpec(ctx), freshThread: true } } : undefined);
    },

    async complete(ctx, text, error): Promise<ReviewNodeOutput> {
      const round = Number(ctx.params.round ?? q.lastRound.get(ctx.reviewId)?.round ?? 1);
      const r = q.round.get(ctx.reviewId, round);
      if (r === undefined) throw new Error(`round ${round} of ${ctx.reviewId} is gone`);
      const thread = q.thread.get(ctx.reviewId, ctx.slot);
      const threadId = thread?.thread_id ?? null;
      const usedProvider = thread?.provider_id ?? (s.aiReviewProvider.trim() || s.defaultProvider);
      const isFreshPass = r.kind === "full" && round > 1;
      const usedModel = isFreshPass && usedProvider === s.finalPassProvider.trim() ? s.finalPassModel.trim() : s.aiReviewModel.trim();
      const jobId = `${ctx.reviewId}:round:${round}`;

      try {
        if (error !== null || text === null) throw new Error(error ?? "the reviewer returned nothing");
        const reply = parseAiReply(text);
        const now = Date.now();
        const open = new Map(q.findings.all(ctx.reviewId).filter((f) => f.status === "open").map((f) => [f.id, f]));
        const resolved: { title: string; status: "fixed" | "obsolete"; note: string }[] = [];
        for (const prev of reply.previous) {
          const f = open.get(prev.id);
          if (f === undefined || (prev.status !== "fixed" && prev.status !== "obsolete")) continue;
          q.setFindingStatus.run(prev.status, prev.note, now, f.id);
          telemetry.emitOutcome(`${ctx.reviewId}:round:${f.round}`, `finding_${prev.status}`, 1, `${f.severity} ${f.path}:${f.line} ${f.title}`);
          open.delete(f.id);
          resolved.push({ title: f.title, status: prev.status, note: prev.note });
        }
        const stillOpen = [...open.values()].filter((f) => isHighValue(f.severity)).map((f) => ({ title: f.title, severity: f.severity }));
        const { files } = (await deps.host.call("git_files", { worktree: ctx.row.worktree, baseSha: r.base_sha, headSha: r.head_sha }, hostOpts(ctx.row))) as {
          files: ChangedFile[];
        };
        const findings = postedInRound(r.kind, toPosted(files, reply.findings));
        const counts = Object.fromEntries(AI_LABELS.map((l) => [l, 0])) as Record<AiLabel, number>;
        for (const f of findings) counts[f.severity as AiLabel]++;
        const newHigh = findings.filter((f) => isHighValue(f.severity)).length;
        const high = newHigh + stillOpen.length;
        const mine = ctx.isMine(ctx.row);
        const next = mine ? "The author's agent picks up this feedback next." : undefined;
        const { url: reviewUrl, inline } = await ctx.submitFindings(ctx.row, r.base_sha, r.head_sha, files, findings, round, (offDiff) =>
          reviewBody({
            round,
            read: reply.read,
            summary: reply.summary,
            counts,
            resolved,
            stillOpen,
            nits: [],
            offDiff,
            handoff: !mine && high === 0,
            ...(next === undefined ? {} : { next }),
          }),
        );
        for (const f of findings) {
          q.insertFinding.run(deps.newId(), ctx.reviewId, round, f.path, f.line, f.startLine, f.severity, f.title, f.body, f.suggestion, inline.includes(f) ? 1 : 0, now, "review");
        }
        q.setRoundModel.run(`${usedProvider}:${usedModel}`, ctx.reviewId, round);
        q.setRoundPosted.run(reply.summary, high, reviewUrl, text.slice(0, 200_000), Date.now(), ctx.reviewId, round);
        void deps.slackReply(ctx.reviewId, roundReply({ round, counts, findings, reviewUrl }));
        telemetry.recordJob({
          jobId,
          stage: "ai_review",
          row: ctx.row,
          providerId: usedProvider,
          model: usedModel,
          threadId,
          startedAt: r.started_at,
          status: "ok",
          reply: text,
          round,
          result: {
            kind: r.kind === "full" ? "full" : "delta",
            findings: findings.length,
            high,
            counts,
            inline: inline.length,
            resolved: resolved.length,
            stillOpen: stillOpen.length,
            reviewUrl,
            read: reply.read,
            perf: reply.perf ?? null,
            prBody: clipText(withNeedsYou(ctx.row.body ?? "", null), 6_000),
          },
        });
        telemetry.emitOutcome(jobId, "high_value_findings", high);
        await ctx.resolveFindingThreads(ctx.row, r.head_sha).catch((cause: unknown) => deps.bb.log.warn(`resolving threads on ${ctx.prLabel(ctx.row)}: ${deps.errorMessage(cause)}`));

        // Determine if a perf turn is warranted.
        let perfWhy: string | null = null;
        if (s.config.perfReview && r.perf === null) {
          try {
            const paths = await roundPaths(ctx.row, r, files);
            const perfJobId = `${ctx.reviewId}:perf:${round}`;
            const perfSkills = await ctx.stageSkills("perf", paths, perfJobId);
            perfWhy = perfReason(perfSkills.found, paths, reply.perf ?? null);
            if (perfWhy === null) telemetry.deleteSkills(perfJobId);
          } catch (cause) {
            deps.bb.log.warn(`perf check of ${ctx.prLabel(ctx.row)}: ${deps.errorMessage(cause)}`);
          }
        }

        return {
          round,
          kind: r.kind === "full" ? "full" : "delta",
          headSha: r.head_sha,
          baseSha: r.base_sha,
          high,
          newHigh,
          perfNeeded: perfWhy !== null,
          perfWhy,
        };
      } catch (cause) {
        const msg = deps.errorMessage(cause);
        q.setRoundStatus.run("failed", msg, Date.now(), ctx.reviewId, round);
        telemetry.recordJob({
          jobId,
          stage: "ai_review",
          row: ctx.row,
          providerId: usedProvider,
          model: usedModel,
          threadId,
          startedAt: r.started_at,
          status: "failed",
          error: msg,
          reply: text,
          round,
        });
        deps.bb.log.warn(`round ${round} of ${ctx.prLabel(ctx.row)}: ${msg}`);
        throw cause;
      }
    },

    async onAbort(ctx, reason) {
      const round = Number(ctx.params.round ?? q.lastRound.get(ctx.reviewId)?.round ?? 0);
      const r = q.round.get(ctx.reviewId, round);
      if (r !== undefined && (r.status === "queued" || r.status === "running")) {
        q.setRoundStatus.run("failed", reason, Date.now(), ctx.reviewId, round);
      }
    },
  };

  const perfExecutor: NodeExecutor = {
    fence: AI_REVIEW_FENCE,

    async start(ctx) {
      const round = Number(ctx.params.round ?? q.lastRound.get(ctx.reviewId)?.round ?? 1);
      const r = q.round.get(ctx.reviewId, round);
      if (r === undefined) throw new Error(`round ${round} of ${ctx.reviewId} is gone`);
      const jobId = `${ctx.reviewId}:perf:${round}`;
      const { files } = (await deps.host.call("git_files", { worktree: ctx.row.worktree, baseSha: r.base_sha, headSha: r.head_sha }, hostOpts(ctx.row))) as {
        files: ChangedFile[];
      };
      const paths = await roundPaths(ctx.row, r, files);
      const map = repoSkills(deps.factoryFiles.skills, ctx.row.owner, ctx.row.repo);
      const skills = await ctx.stageSkills("perf", paths, jobId);
      const why = String(ctx.params.perfWhy ?? "") || "it touches a request path";
      q.setRoundPerf.run("running", null, ctx.reviewId, round);
      const prompt = perfPrompt(deps.factoryFiles, {
        owner: ctx.row.owner,
        repo: ctx.row.repo,
        number: ctx.row.number,
        baseSha: r.base_sha,
        headSha: r.head_sha,
        why,
        skills: skills.block,
        measure: map.measure,
      });
      const isFreshPass = r.kind === "full" && round > 1;
      const spec = isFreshPass ? { ...freshPassSpec(ctx), freshThread: false } : reviewerSpec(ctx);
      telemetry.notePrompt(jobId, prompt, spec.intro(ctx.row));
      await ctx.sendSlot(spec, prompt, isFreshPass ? { fallback: reviewerSpec(ctx) } : undefined);
    },

    async complete(ctx, text, error): Promise<PerfNodeOutput> {
      const round = Number(ctx.params.round ?? q.lastRound.get(ctx.reviewId)?.round ?? 1);
      const r = q.round.get(ctx.reviewId, round);
      if (r === undefined) throw new Error(`round ${round} of ${ctx.reviewId} is gone`);
      const thread = q.thread.get(ctx.reviewId, ctx.slot);
      const threadId = thread?.thread_id ?? null;
      const usedProvider = thread?.provider_id ?? (s.aiReviewProvider.trim() || s.defaultProvider);
      const isFreshPass = r.kind === "full" && round > 1;
      const usedModel = isFreshPass && usedProvider === s.finalPassProvider.trim() ? s.finalPassModel.trim() : s.aiReviewModel.trim();
      const jobId = `${ctx.reviewId}:perf:${round}`;

      try {
        if (error !== null || text === null) throw new Error(error ?? "the reviewer returned nothing");
        const reply = parseAiReply(text);
        const { files } = (await deps.host.call("git_files", { worktree: ctx.row.worktree, baseSha: r.base_sha, headSha: r.head_sha }, hostOpts(ctx.row))) as {
          files: ChangedFile[];
        };
        const findings = postedInRound(r.kind, toPosted(files, reply.findings));
        const counts = Object.fromEntries(AI_LABELS.map((l) => [l, 0])) as Record<AiLabel, number>;
        for (const f of findings) counts[f.severity as AiLabel]++;
        const next =
          findings.length === 0
            ? "No cost findings on the request path."
            : ctx.isMine(ctx.row)
              ? "The author's agent picks up this feedback next."
              : "Posted with this round's review.";
        const { url, inline } = await ctx.submitFindings(
          ctx.row,
          r.base_sha,
          r.head_sha,
          files,
          findings,
          round,
          (offDiff) => reviewBody({ round, perf: true, read: reply.read, summary: reply.summary, counts, resolved: [], stillOpen: [], nits: [], offDiff, handoff: false, next }),
          true,
        );
        const now = Date.now();
        for (const f of findings) {
          q.insertFinding.run(deps.newId(), ctx.reviewId, round, f.path, f.line, f.startLine, f.severity, f.title, f.body, f.suggestion, inline.includes(f) ? 1 : 0, now, "perf");
        }
        q.setRoundPerf.run("posted", url, ctx.reviewId, round);
        telemetry.recordJob({
          jobId,
          stage: "perf_review",
          row: ctx.row,
          providerId: usedProvider,
          model: usedModel,
          threadId,
          status: "ok",
          reply: text,
          round,
          result: { findings: findings.length, counts, inline: inline.length, reviewUrl: url, read: reply.read },
        });
        telemetry.emitOutcome(jobId, "perf_findings", findings.length);
      } catch (cause) {
        const msg = deps.errorMessage(cause);
        q.setRoundPerf.run("failed", null, ctx.reviewId, round);
        telemetry.recordJob({
          jobId,
          stage: "perf_review",
          row: ctx.row,
          providerId: usedProvider,
          model: usedModel,
          threadId,
          status: "failed",
          error: msg,
          reply: text,
          round,
        });
        deps.bb.log.warn(`perf review, round ${round} of ${ctx.prLabel(ctx.row)}: ${msg}`);
      }

      const all = q.findings.all(ctx.reviewId);
      const totalHigh = all.filter((f) => f.status === "open" && isHighValue(f.severity)).length;
      const newHigh = all.filter((f) => f.round === round && isHighValue(f.severity)).length;
      q.setRoundHigh.run(totalHigh, ctx.reviewId, round);
      return { round, kind: r.kind === "full" ? "full" : "delta", headSha: r.head_sha, totalHigh, newHigh };
    },

    async onAbort(ctx) {
      const round = Number(ctx.params.round ?? q.lastRound.get(ctx.reviewId)?.round ?? 0);
      const r = q.round.get(ctx.reviewId, round);
      if (r !== undefined && r.perf === "running") q.setRoundPerf.run("failed", null, ctx.reviewId, round);
    },
  };

  return { review: reviewExecutor, perf: perfExecutor };
}
