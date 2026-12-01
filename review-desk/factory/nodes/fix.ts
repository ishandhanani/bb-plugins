// Pluggable Fixer node executors: fix_work, fix_revise, fix_publish, and ci_sync.
import { FIX_FENCE, fixerIntro, parseFixReply, syncPrompt } from "../../factory-spec.ts";
import { ciFixPrompt, deslopPrompt, fixPrompt, publishPrompt, revisePrompt } from "../../factory-prompts.ts";
import type { FactoryStore } from "../store.ts";
import type { FactoryTelemetry, TelemetryStage } from "../telemetry.ts";
import type { FactoryHostDeps, FixRunRow, FixRunView, NodeExecContext, NodeExecutor, ReviewRow, SlotSpec } from "../types.ts";
import type { FixPublishOutput, FixWorkOutput, SyncNodeOutput } from "../workflows.ts";

function reasoning(level: string): { reasoningLevel?: string } {
  return level.trim() === "" ? {} : { reasoningLevel: level.trim() };
}

function fixStage(r: FixRunRow | undefined): TelemetryStage {
  if (r?.kind === "deslop") return "deslop";
  if (r?.kind === "sync") return "sync";
  if (r?.trigger.startsWith("ci:")) return "ci_fix";
  return "fix";
}

export function createFixExecutors(deps: FactoryHostDeps, store: FactoryStore, telemetry: FactoryTelemetry): Record<string, NodeExecutor> {
  const { q } = store;
  const s = deps.settings;
  const hostOpts = (row: ReviewRow) => ({ hostId: row.host_id });

  const fixerSpec = (ctx: NodeExecContext, kind: string): SlotSpec => ({
    slot: "fixer",
    title: "author's agent",
    intro: (row) => {
      const target = ctx.getBranchTarget(row.id);
      return fixerIntro({
        owner: row.owner,
        repo: row.repo,
        number: row.number,
        title: row.title,
        headRef: row.head_ref,
        worktree: target?.worktree ?? row.worktree,
        remote: target?.remote ?? "origin",
        mine: ctx.isMine(row),
      });
    },
    providerId: s.fixerProvider.trim(),
    model: kind === "deslop" && s.deslopModel.trim() !== "" ? s.deslopModel : s.fixerModel,
    ...reasoning(s.factoryReasoning),
    writes: true,
    replaceOnIntroChange: true,
    visible: false,
    workspace: (row) => ctx.getBranchTarget(row.id)?.worktree ?? null,
  });

  async function recordAndFailRun(ctx: NodeExecContext, run: number, message: string): Promise<void> {
    const existing = q.fixRun.get(ctx.reviewId, run);
    if (existing !== undefined && existing.status === "running") {
      q.setFixRunFailed.run(message, Date.now(), ctx.reviewId, run);
      ctx.slackFixRun(ctx.row, run);
      const threadId = q.thread.get(ctx.reviewId, "fixer")?.thread_id ?? null;
      const spec = fixerSpec(ctx, existing.kind);
      telemetry.recordJob({
        jobId: `${ctx.reviewId}:fix:${run}`,
        stage: fixStage(existing),
        row: ctx.row,
        providerId: spec.providerId,
        model: spec.model,
        threadId,
        startedAt: existing.started_at,
        status: "failed",
        error: message,
        run,
      });
    }
    await ctx.notYours(ctx.row);
  }

  async function finalizeDoneRun(
    ctx: NodeExecContext,
    r: FixRunRow,
    reply: ReturnType<typeof parseFixReply>,
    text: string,
  ): Promise<{ fresh: ReviewRow; items: FixRunView["items"]; asks: number; moved: boolean }> {
    const items = reply.items.length > 0 ? reply.items : deps.parseJson<FixRunView["items"]>(r.items_json, []);
    q.setFixRunDone.run(reply.head || r.head_after || null, reply.summary || r.summary || "", JSON.stringify(items), Date.now(), ctx.reviewId, r.run);
    ctx.slackFixRun(ctx.row, r.run);

    const count = (v: string) => items.filter((i) => i.verdict === v).length;
    const fixJob = `${ctx.reviewId}:fix:${r.run}`;
    const spec = fixerSpec(ctx, r.kind);
    const threadId = q.thread.get(ctx.reviewId, "fixer")?.thread_id ?? null;
    telemetry.recordJob({
      jobId: fixJob,
      stage: fixStage(r),
      row: ctx.row,
      providerId: spec.providerId,
      model: spec.model,
      threadId,
      startedAt: r.started_at,
      status: "ok",
      reply: text,
      run: r.run,
      result: {
        trigger: r.trigger,
        pushed: reply.pushed,
        headBefore: r.head_before,
        headAfter: reply.head || null,
        fix: count("FIX"),
        skip: count("SKIP"),
        ask: count("ASK"),
        items,
        checks: r.checks,
        check: deps.parseJson<FixRunView["check"]>(r.check_json, null),
      },
    });
    telemetry.emitOutcome(fixJob, "pushed", reply.pushed);
    if (r.kind === "deslop") telemetry.emitOutcome(fixJob, "cleanups", items.filter((i) => (i.commit ?? "") !== "").length);
    if (r.kind === "sync") telemetry.emitOutcome(fixJob, "conflicts_resolved", items.filter((i) => i.verdict === "FIX").length, r.trigger);
    const raised = /^round:(\d+)$/.exec(r.trigger);
    if (r.kind === "fix" && raised !== null) {
      const roundJob = `${ctx.reviewId}:round:${raised[1]}`;
      telemetry.emitOutcome(roundJob, "author_fix", count("FIX"));
      telemetry.emitOutcome(roundJob, "author_skip", count("SKIP"));
      telemetry.emitOutcome(roundJob, "author_ask", count("ASK"));
    }

    const fresh = await ctx.syncAfterPush(ctx.row, r.head_before, reply.pushed, r.kind === "sync");
    const asks = count("ASK");
    if (r.phase === "publish" && r.kind !== "sync" && r.head_after !== null && r.head_after !== r.head_before && fresh.head_sha === r.head_before) {
      const msg = `it did not push its commits (they are local in ${ctx.getBranchTarget(ctx.reviewId)?.worktree ?? "the PR branch's worktree"})`;
      await recordAndFailRun(ctx, r.run, msg);
      throw new Error(msg);
    }
    if (r.kind === "deslop") {
      await ctx.postDeslopReport(fresh, r.run).catch((cause: unknown) => deps.bb.log.warn(`deslop report on ${ctx.prLabel(fresh)}: ${deps.errorMessage(cause)}`));
    }
    const moved =
      r.kind === "sync" || r.trigger.startsWith("ci:")
        ? fresh.head_sha !== r.head_before && (reply.pushed || (reply.head.length >= 7 && fresh.head_sha.startsWith(reply.head)))
        : fresh.head_sha !== r.head_before;
    return { fresh, items, asks, moved };
  }

  async function inspectLocalCommits(ctx: NodeExecContext, r: FixRunRow, reply: ReturnType<typeof parseFixReply>): Promise<FixWorkOutput> {
    q.setFixRunWork.run(reply.head || null, reply.summary, JSON.stringify(reply.items), ctx.reviewId, r.run);
    let commits: { sha: string; title: string }[] = [];
    try {
      const target = await ctx.ensureBranchWorktree(ctx.row);
      const range = (await deps.host.call("git_range", { worktree: target.worktree, from: r.head_before, to: "HEAD" }, hostOpts(ctx.row))) as {
        commits: { sha: string; title: string }[];
      };
      commits = range.commits;
    } catch (cause) {
      deps.bb.log.warn(`commits of run ${r.run} on ${ctx.prLabel(ctx.row)}: ${deps.errorMessage(cause)}`);
      if (reply.head !== "" && !r.head_before.startsWith(reply.head) && !reply.head.startsWith(r.head_before)) commits = [{ sha: reply.head, title: "" }];
    }
    const kind: "fix" | "deslop" | "ci_fix" = r.kind === "deslop" ? "deslop" : r.trigger.startsWith("ci:") ? "ci_fix" : "fix";
    const items = reply.items;
    const asks = items.filter((i) => i.verdict === "ASK").length;
    const itemLines = items.map((i) => `- ${i.verdict}: ${i.reason.trim().replace(/\n+/g, " ")}`);

    // If no commits and deslop/ci_fix, finalize right here so fix_runs & telemetry record completion cleanly.
    if (commits.length === 0 && (kind === "deslop" || kind === "ci_fix")) {
      const current = q.fixRun.get(ctx.reviewId, r.run) ?? r;
      await finalizeDoneRun(ctx, current, reply, "");
    }
    return {
      run: r.run,
      kind,
      trigger: r.trigger,
      headBefore: r.head_before,
      headAfter: reply.head || null,
      localCommits: commits,
      pushed: reply.pushed,
      summary: reply.summary,
      asks,
      itemLines,
    };
  }

  const fixWorkExecutor: NodeExecutor = {
    fence: FIX_FENCE,

    async start(ctx) {
      const where = await ctx.ensureBranchWorktree(ctx.row).catch(() => undefined);
      if (where !== undefined && !where.worktree.endsWith("__branch") && (await ctx.worktreeTick(ctx.row))) {
        throw new Error("stopped: you picked the PR up");
      }
      if (ctx.isTaken(ctx.reviewId)) throw new Error("stopped: you picked the PR up");

      const paramKind = String(ctx.params.kind ?? "fix");
      const dbKind = paramKind === "deslop" ? "deslop" : "fix";
      const trigger = String(ctx.params.trigger ?? (paramKind === "ci_fix" ? `ci:${String(ctx.params.diagnosis ?? "")}` : "manual"));
      const run = (q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0) + 1;
      ctx.params.run = run;
      q.insertFixRun.run(ctx.reviewId, run, dbKind, trigger, ctx.row.head_sha, Date.now(), "work");

      try {
        const target = await ctx.ensureBranchWorktree(ctx.row);
        const last = q.rounds.all(ctx.reviewId).filter((r) => r.status === "posted").at(-1);
        const jobId = `${ctx.reviewId}:fix:${run}`;
        const pr = { owner: ctx.row.owner, repo: ctx.row.repo, number: ctx.row.number, baseSha: ctx.row.base_sha, headSha: ctx.row.head_sha };
        const skills = (await ctx.stageSkills("fix", [], jobId)).block;
        const prompt =
          dbKind === "deslop"
            ? deslopPrompt(deps.factoryFiles, { ...pr, skills })
            : trigger.startsWith("ci:")
              ? ciFixPrompt(deps.factoryFiles, { ...pr, skills, diagnosis: trigger.slice(3), failing: ctx.ciFailing(ctx.row) })
              : fixPrompt(deps.factoryFiles, {
                  ...pr,
                  skills,
                  source:
                    trigger === "human"
                      ? "a reviewer's comments on the PR"
                      : trigger === "threads"
                        ? "the bot reviews and the AI review's NITs that are still open"
                        : trigger.startsWith("round:")
                          ? `AI review round ${last?.round ?? 0}`
                          : "your request",
                  reviewUrl: trigger.startsWith("round:") ? last?.review_url ?? null : null,
                });

        const spec = fixerSpec(ctx, dbKind);
        telemetry.notePrompt(jobId, prompt, spec.intro(ctx.row));
        const { threadId } = await ctx.sendSlot(spec, prompt, { title: `#${ctx.row.number} · ${dbKind === "deslop" ? "Deslop" : "Fixing"}` });
        const envId = q.thread.get(ctx.reviewId, "fixer")?.environment_id ?? null;
        if (envId !== null && deps.getSharedEnv(`path:${target.worktree}`) === undefined) {
          deps.setSharedEnv(`path:${target.worktree}`, envId);
          await deps.bb.sdk.environments.update({ environmentId: envId, name: `#${ctx.row.number} · ${ctx.row.title}`.slice(0, 60) }).catch(() => undefined);
        }
        if (envId !== null) void ctx.ensurePrAnchor(ctx.row, envId, target.worktree).catch(() => undefined);
        await deps.bb.sdk.threads.update({ threadId, title: `#${ctx.row.number} · ${dbKind === "deslop" ? "Deslop" : "Fixing"}` }).catch(() => undefined);
        ctx.slackFixRun(ctx.row, run);
      } catch (cause) {
        await recordAndFailRun(ctx, run, deps.errorMessage(cause));
        throw cause;
      }
    },

    async complete(ctx, text, error): Promise<FixWorkOutput> {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      const r = q.fixRun.get(ctx.reviewId, run);
      if (r === undefined) throw new Error(`fix run ${run} of ${ctx.reviewId} is gone`);
      try {
        if (error !== null || text === null) throw new Error(error ?? "the author's agent returned nothing");
        const reply = parseFixReply(text);
        return await inspectLocalCommits(ctx, r, reply);
      } catch (cause) {
        await recordAndFailRun(ctx, run, deps.errorMessage(cause));
        throw cause;
      }
    },

    async onAbort(ctx, reason) {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      if (run > 0) await recordAndFailRun(ctx, run, reason);
    },
  };

  const fixReviseExecutor: NodeExecutor = {
    fence: FIX_FENCE,

    async start(ctx) {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      const r = q.fixRun.get(ctx.reviewId, run);
      if (r === undefined) throw new Error(`fix run ${run} is gone`);
      q.setFixRunPhase.run("revise", ctx.reviewId, run);
      deps.publish(ctx.reviewId, "board");
      const rejections = (ctx.params.rejections as { commit: string; reason: string }[] | undefined) ?? [];
      try {
        await ctx.sendSlot(fixerSpec(ctx, r.kind), revisePrompt(deps.factoryFiles, { rejections }));
      } catch (cause) {
        await recordAndFailRun(ctx, run, deps.errorMessage(cause));
        throw cause;
      }
    },

    async complete(ctx, text, error): Promise<FixWorkOutput> {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      const r = q.fixRun.get(ctx.reviewId, run);
      if (r === undefined) throw new Error(`fix run ${run} is gone`);
      try {
        if (error !== null || text === null) throw new Error(error ?? "the author's agent returned nothing");
        const reply = parseFixReply(text);
        return await inspectLocalCommits(ctx, r, reply);
      } catch (cause) {
        await recordAndFailRun(ctx, run, deps.errorMessage(cause));
        throw cause;
      }
    },

    async onAbort(ctx, reason) {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      if (run > 0) await recordAndFailRun(ctx, run, reason);
    },
  };

  const fixPublishExecutor: NodeExecutor = {
    fence: FIX_FENCE,

    async start(ctx) {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      const r = q.fixRun.get(ctx.reviewId, run);
      if (r === undefined) throw new Error(`fix run ${run} is gone`);
      q.setFixRunPhase.run("publish", ctx.reviewId, run);
      deps.publish(ctx.reviewId, "board");
      const checked = String(ctx.params.checked ?? "passed") as "passed" | "none" | "unchecked";
      try {
        const target = await ctx.ensureBranchWorktree(ctx.row);
        const checkLine =
          checked === "passed"
            ? "The check passed your commits. Publish them now."
            : checked === "none"
              ? "You made no commits, so there is nothing to push: skip step 1 and reply on the threads."
              : "The check did not run on these commits. If they are not pushed yet, publish them now; the next review round reads them.";
        await ctx.sendSlot(fixerSpec(ctx, r.kind), publishPrompt(deps.factoryFiles, { checkLine, push: `git push ${target.remote} HEAD:${ctx.row.head_ref}` }));
      } catch (cause) {
        await recordAndFailRun(ctx, run, deps.errorMessage(cause));
        throw cause;
      }
    },

    async complete(ctx, text, error): Promise<FixPublishOutput> {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      const r = q.fixRun.get(ctx.reviewId, run);
      if (r === undefined) throw new Error(`fix run ${run} is gone`);
      try {
        if (error !== null || text === null) throw new Error(error ?? "the author's agent returned nothing");
        const reply = parseFixReply(text);
        const { fresh, items, asks, moved } = await finalizeDoneRun(ctx, r, reply, text);
        const kind: "fix" | "deslop" | "ci_fix" = r.kind === "deslop" ? "deslop" : r.trigger.startsWith("ci:") ? "ci_fix" : "fix";
        return {
          run,
          kind,
          trigger: r.trigger,
          headBefore: r.head_before,
          headAfter: fresh.head_sha,
          moved,
          summary: reply.summary || r.summary || "",
          asks,
          itemLines: items.map((i) => `- ${i.verdict}: ${i.reason.trim().replace(/\n+/g, " ")}`),
        };
      } catch (cause) {
        await recordAndFailRun(ctx, run, deps.errorMessage(cause));
        throw cause;
      }
    },

    async onAbort(ctx, reason) {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      if (run > 0) await recordAndFailRun(ctx, run, reason);
    },
  };

  const ciSyncExecutor: NodeExecutor = {
    fence: FIX_FENCE,

    async start(ctx) {
      const where = await ctx.ensureBranchWorktree(ctx.row).catch(() => undefined);
      if (where !== undefined && !where.worktree.endsWith("__branch") && (await ctx.worktreeTick(ctx.row))) {
        throw new Error("stopped: you picked the PR up");
      }
      if (ctx.isTaken(ctx.reviewId)) throw new Error("stopped: you picked the PR up");

      const trigger = String(ctx.params.trigger ?? `sync:CI needs the latest ${ctx.row.base_ref}`);
      const run = (q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0) + 1;
      ctx.params.run = run;
      q.insertFixRun.run(ctx.reviewId, run, "sync", trigger, ctx.row.head_sha, Date.now(), null);

      try {
        const target = await ctx.ensureBranchWorktree(ctx.row);
        const local = (await deps.host.call("git_range", { worktree: target.worktree, from: ctx.row.head_sha, to: "HEAD" }, hostOpts(ctx.row))) as {
          commits: { sha: string; title: string }[];
        };
        if (local.commits.length > 0) {
          throw new Error(
            `${local.commits.length} unpushed commit${local.commits.length === 1 ? "" : "s"} in ${target.worktree} (${local.commits.map((c) => c.sha.slice(0, 10)).join(", ")}); push or drop them before the base is merged`,
          );
        }
        const prompt = syncPrompt({
          owner: ctx.row.owner,
          repo: ctx.row.repo,
          number: ctx.row.number,
          baseRef: ctx.row.base_ref,
          baseRemote: target.baseRemote,
          reason: trigger.replace(/^sync:/, ""),
        });
        const spec = fixerSpec(ctx, "sync");
        telemetry.notePrompt(`${ctx.reviewId}:fix:${run}`, prompt, spec.intro(ctx.row));
        const { threadId } = await ctx.sendSlot(spec, prompt, { title: `#${ctx.row.number} · Merging ${ctx.row.base_ref}` });
        const envId = q.thread.get(ctx.reviewId, "fixer")?.environment_id ?? null;
        if (envId !== null && deps.getSharedEnv(`path:${target.worktree}`) === undefined) {
          deps.setSharedEnv(`path:${target.worktree}`, envId);
          await deps.bb.sdk.environments.update({ environmentId: envId, name: `#${ctx.row.number} · ${ctx.row.title}`.slice(0, 60) }).catch(() => undefined);
        }
        if (envId !== null) void ctx.ensurePrAnchor(ctx.row, envId, target.worktree).catch(() => undefined);
        await deps.bb.sdk.threads.update({ threadId, title: `#${ctx.row.number} · Merging ${ctx.row.base_ref}` }).catch(() => undefined);
        ctx.slackFixRun(ctx.row, run);
      } catch (cause) {
        await recordAndFailRun(ctx, run, deps.errorMessage(cause));
        throw cause;
      }
    },

    async complete(ctx, text, error): Promise<SyncNodeOutput> {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      const r = q.fixRun.get(ctx.reviewId, run);
      if (r === undefined) throw new Error(`sync run ${run} is gone`);
      try {
        if (error !== null || text === null) throw new Error(error ?? "the author's agent returned nothing");
        const reply = parseFixReply(text);
        const { fresh, items, asks, moved } = await finalizeDoneRun(ctx, r, reply, text);
        const resolved = items.filter((i) => i.verdict === "FIX");
        const askReasons = items.filter((i) => i.verdict === "ASK").map((i) => i.reason);
        const sitter = q.thread.get(ctx.reviewId, "babysitter")?.thread_id;
        if (moved && asks === 0 && sitter !== undefined) {
          await deps.bb.sdk.threads.update({ threadId: sitter, title: `#${ctx.row.number} · Babysit` }).catch(() => undefined);
        }
        return {
          run,
          reason: r.trigger.replace(/^sync:/, ""),
          headBefore: r.head_before,
          headAfter: fresh.head_sha,
          moved,
          summary: reply.summary || r.summary || "",
          asks,
          resolvedLines: resolved.map((i) => `- ${i.reason.trim().replace(/\n+/g, " ")}`),
          askReasons,
        };
      } catch (cause) {
        await recordAndFailRun(ctx, run, deps.errorMessage(cause));
        throw cause;
      }
    },

    async onAbort(ctx, reason) {
      const run = Number(ctx.params.run ?? q.fixRuns.all(ctx.reviewId).at(-1)?.run ?? 0);
      if (run > 0) await recordAndFailRun(ctx, run, reason);
    },
  };

  return {
    fix_work: fixWorkExecutor,
    fix_revise: fixReviseExecutor,
    fix_publish: fixPublishExecutor,
    ci_sync: ciSyncExecutor,
  };
}
