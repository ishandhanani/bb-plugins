// Pluggable CI Babysitter node executor.
import { BABYSIT_FENCE, babysitIntro, parseBabysitReply } from "../../factory-spec.ts";
import { babysitPrompt, repoSkills } from "../../factory-prompts.ts";
import type { FactoryStore } from "../store.ts";
import type { FactoryTelemetry } from "../telemetry.ts";
import type { FactoryHostDeps, NodeExecContext, NodeExecutor, SlotSpec } from "../types.ts";
import type { BabysitNodeOutput } from "../workflows.ts";

function reasoning(level: string): { reasoningLevel?: string } {
  return level.trim() === "" ? {} : { reasoningLevel: level.trim() };
}

export function createBabysitExecutor(deps: FactoryHostDeps, store: FactoryStore, telemetry: FactoryTelemetry): NodeExecutor {
  const { q } = store;
  const s = deps.settings;

  const babysitSpec = (ctx: NodeExecContext): SlotSpec => ({
    slot: "babysitter",
    title: "CI babysit",
    intro: babysitIntro,
    shared: true,
    workspace: ctx.prWorkspace,
    visible: false,
    providerId: s.babysitProvider.trim(),
    model: s.babysitModel,
    ...reasoning(s.babysitReasoning),
    replaceOnIntroChange: false,
  });

  return {
    fence: BABYSIT_FENCE,

    async start(ctx) {
      if (ctx.isMine(ctx.row)) await ctx.ensureBranchWorktree(ctx.row).catch(() => undefined);
      const pass = Number(ctx.params.pass ?? 1);
      const failing = (ctx.params.failing as { name: string; url: string | null }[] | undefined) ?? ctx.ciFailing(ctx.row);
      const conflicting = Boolean(ctx.params.conflicting ?? ctx.row.mergeable === "CONFLICTING");
      const jobId = `${ctx.reviewId}:babysit:${ctx.headSha}:${pass}`;
      const map = repoSkills(deps.factoryFiles.skills, ctx.row.owner, ctx.row.repo);
      const skills = await ctx.stageSkills("babysit", [], jobId);
      const prompt = babysitPrompt(deps.factoryFiles, {
        owner: ctx.row.owner,
        repo: ctx.row.repo,
        number: ctx.row.number,
        headSha: ctx.headSha,
        baseRef: ctx.row.base_ref,
        pass,
        maxPasses: s.config.maxBabysitPasses,
        failing,
        conflicting,
        canAct: ctx.canAct(ctx.row),
        mine: ctx.isMine(ctx.row),
        skills: skills.block,
        guide: map.ci.guide,
      });
      const spec = babysitSpec(ctx);
      telemetry.notePrompt(jobId, prompt, spec.intro(ctx.row));
      await ctx.sendSlot(spec, prompt);
    },

    async complete(ctx, text, error): Promise<BabysitNodeOutput> {
      const pass = Number(ctx.params.pass ?? 1);
      const jobId = `${ctx.reviewId}:babysit:${ctx.headSha}:${pass}`;
      const threadId = q.thread.get(ctx.reviewId, "babysitter")?.thread_id ?? null;
      const spec = babysitSpec(ctx);

      let parsed: ReturnType<typeof parseBabysitReply>;
      try {
        if (error !== null || text === null) throw new Error(error ?? "no reply");
        parsed = parseBabysitReply(text);
      } catch (failure) {
        const detail = `the babysitter failed: ${deps.errorMessage(failure)}`;
        telemetry.recordJob({
          jobId,
          stage: "babysit",
          row: ctx.row,
          providerId: spec.providerId,
          model: spec.model,
          threadId,
          status: "failed",
          error: error ?? deps.errorMessage(failure),
          reply: text,
          result: { outcome: "needs_human", cause: "", detail, fixedBy: [] },
        });
        telemetry.emitOutcome(jobId, "babysit_outcome", "needs_human", detail);
        return { outcome: "needs_human", cause: "", detail, jobs: [], expected: [], fixedBy: [], mergedFixPr: null };
      }

      let mergedFixPr: number | null = null;
      if (parsed.outcome === "blocked" && parsed.fixedBy.length > 0) {
        mergedFixPr = await ctx.mergedFix(ctx.row, parsed.fixedBy);
      }

      telemetry.recordJob({
        jobId,
        stage: "babysit",
        row: ctx.row,
        providerId: spec.providerId,
        model: spec.model,
        threadId,
        status: "ok",
        error: null,
        reply: text,
        result: { outcome: parsed.outcome, cause: parsed.cause, detail: parsed.detail, fixedBy: parsed.fixedBy },
      });
      telemetry.emitOutcome(jobId, "babysit_outcome", parsed.outcome, parsed.detail);

      return { ...parsed, mergedFixPr };
    },
  };
}
