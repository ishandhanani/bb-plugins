// Pluggable Commit Checker node executor: a fresh-context adversarial review of local commits, then rechecks in the same thread.
import { CHECK_FENCE, checkerIntro, parseCheckReply, type CheckVerdict } from "../../factory-spec.ts";
import { checkPrompt, recheckPrompt } from "../../factory-prompts.ts";
import type { FactoryStore } from "../store.ts";
import type { FactoryTelemetry } from "../telemetry.ts";
import type { FactoryHostDeps, FixRunView, NodeExecContext, NodeExecutor, SlotSpec } from "../types.ts";
import type { CheckNodeOutput } from "../workflows.ts";

function reasoning(level: string): { reasoningLevel?: string } {
  return level.trim() === "" ? {} : { reasoningLevel: level.trim() };
}

export function createCheckExecutor(deps: FactoryHostDeps, store: FactoryStore, telemetry: FactoryTelemetry): NodeExecutor {
  const { q } = store;
  const s = deps.settings;

  const checkerSpec = (ctx: NodeExecContext): SlotSpec => ({
    slot: "checker",
    title: "check",
    intro: (row) => checkerIntro({ owner: row.owner, repo: row.repo, number: row.number, title: row.title, worktree: ctx.getBranchTarget(row.id)?.worktree ?? row.worktree }),
    providerId: s.aiReviewProvider.trim(),
    model: s.checkModel,
    writes: true,
    ...reasoning(s.factoryReasoning),
    replaceOnIntroChange: false,
    freshThread: true,
    visible: false,
    workspace: (row) => ctx.getBranchTarget(row.id)?.worktree ?? null,
  });

  return {
    fence: CHECK_FENCE,

    async start(ctx) {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      const r = q.fixRun.get(ctx.reviewId, run);
      if (r === undefined) throw new Error(`fix run ${run} is gone`);
      q.setFixRunPhase.run("check", ctx.reviewId, run);
      deps.publish(ctx.reviewId, "board");

      const commits = (ctx.params.localCommits as { sha: string; title: string }[] | undefined) ?? [];
      const jobId = `${ctx.reviewId}:check:${run}:${r.checks + 1}`;
      const skills = await ctx.stageSkills("check", [], jobId);
      const head = commits.at(-1)?.sha ?? "HEAD";
      // After a revise, the same thread settles its own rejections instead of a fresh reviewer starting over.
      const recheck = ctx.params.recheck as { rejections: { commit: string; reason: string }[]; checkedHead: string | null } | undefined;
      const isRecheck = recheck !== undefined && recheck.checkedHead !== null && recheck.rejections.length > 0;
      const prompt = isRecheck
        ? recheckPrompt(deps.factoryFiles, { headBefore: r.head_before, checkedHead: recheck.checkedHead!, head, rejections: recheck.rejections, response: String(ctx.params.summary ?? "") })
        : checkPrompt(deps.factoryFiles, {
            owner: ctx.row.owner,
            repo: ctx.row.repo,
            number: ctx.row.number,
            baseSha: ctx.row.base_sha,
            headBefore: r.head_before,
            head,
            items: deps.parseJson<FixRunView["items"]>(r.items_json, []),
            skills: skills.block,
          });
      const spec = isRecheck ? { ...checkerSpec(ctx), freshThread: false } : checkerSpec(ctx);
      telemetry.notePrompt(jobId, prompt, spec.intro(ctx.row));
      const { threadId } = await ctx.sendSlot(spec, prompt, { title: `#${ctx.row.number} · Check` });
      await deps.bb.sdk.threads.update({ threadId, title: `#${ctx.row.number} · Check` }).catch(() => undefined);
    },

    async complete(ctx, text, error): Promise<CheckNodeOutput> {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      const r = q.fixRun.get(ctx.reviewId, run);
      if (r === undefined) throw new Error(`fix run ${run} is gone`);
      const jobId = `${ctx.reviewId}:check:${run}:${r.checks + 1}`;
      const threadId = q.thread.get(ctx.reviewId, "checker")?.thread_id ?? null;
      const spec = checkerSpec(ctx);
      let verdict: { summary: string; verdicts: CheckVerdict[] };
      try {
        if (error !== null || text === null) throw new Error(error ?? "the check returned nothing");
        verdict = parseCheckReply(text);
      } catch (cause) {
        const msg = deps.errorMessage(cause);
        telemetry.recordJob({
          jobId,
          stage: "check",
          row: ctx.row,
          providerId: spec.providerId,
          model: spec.model,
          threadId,
          status: "failed",
          error: msg,
          reply: text,
          run,
        });
        deps.bb.log.warn(`check of run ${run} on ${ctx.prLabel(ctx.row)}: ${msg}`);
        throw cause;
      }
      q.setFixRunCheck.run(JSON.stringify(verdict), ctx.reviewId, run);
      const rejected = verdict.verdicts.filter((v) => v.verdict === "REJECT");
      telemetry.recordJob({
        jobId,
        stage: "check",
        row: ctx.row,
        providerId: spec.providerId,
        model: spec.model,
        threadId,
        status: "ok",
        reply: text,
        run,
        result: { attempt: r.checks + 1, commits: verdict.verdicts.length, rejected: rejected.length, verdicts: verdict.verdicts },
      });
      telemetry.emitOutcome(`${ctx.reviewId}:fix:${run}`, "check_rejected", rejected.length, rejected.map((v) => `${v.commit.slice(0, 10)}: ${v.reason}`).join(" | ").slice(0, 1_000));
      return {
        rejected: rejected.map((v) => ({ commit: v.commit, reason: v.reason, repeat: v.repeat })),
        worktree: ctx.getBranchTarget(ctx.reviewId)?.worktree ?? "the PR branch's worktree",
        head: ((ctx.params.localCommits as { sha: string }[] | undefined) ?? []).at(-1)?.sha,
      };
    },

    // The check is a step of a fix run: stopped, or not started, it closes that run as the fixer's steps do.
    async onAbort(ctx, reason) {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      if (q.fixRun.get(ctx.reviewId, run)?.status === "running") {
        q.setFixRunFailed.run(reason, Date.now(), ctx.reviewId, run);
        ctx.slackFixRun(ctx.row, run);
      }
      await ctx.notYours(ctx.row);
    },
  };
}
