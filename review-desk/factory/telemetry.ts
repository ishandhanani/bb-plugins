// Telemetry for every factory job and outcome, appended to
// ~/.review-desk/telemetry/events.jsonl so factory-learn reads it directly.
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { FactoryFiles } from "../factory-prompts.ts";
import { fixerIntro, syncPrompt } from "../factory-spec.ts";
import type { ReviewRow } from "./types.ts";

const TELEMETRY_FILE = join(homedir(), ".review-desk", "telemetry", "events.jsonl");

export type TelemetryStage = "ai_review" | "perf_review" | "fix" | "deslop" | "ci_fix" | "check" | "learn" | "map" | "babysit" | "sync";

export function clipText(value: unknown, n: number): string {
  const text = typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value);
  return text.length <= n ? text : `${text.slice(0, n)}... [${text.length - n} more chars]`;
}

export function createTelemetry(opts: {
  bb: BbPluginApi;
  factoryFiles: FactoryFiles;
  defaultProvider: string;
  simpleHash: (text: string) => string;
  errorMessage: (cause: unknown) => string;
  mapPromptText: string;
  isMine: (row: ReviewRow) => boolean;
}) {
  const promptVersion = (...parts: unknown[]) => opts.simpleHash(parts.map((p) => String(p)).join("\n"));
  const promptVersions: Record<TelemetryStage, string> = {
    ai_review: opts.factoryFiles.versions.review ?? "",
    perf_review: opts.factoryFiles.versions.perf ?? "",
    fix: opts.factoryFiles.versions.fix ?? "",
    deslop: opts.factoryFiles.versions.fix ?? "",
    ci_fix: opts.factoryFiles.versions.fix ?? "",
    check: opts.factoryFiles.versions.check ?? "",
    learn: opts.factoryFiles.versions.learn ?? "",
    map: promptVersion(opts.mapPromptText),
    babysit: opts.factoryFiles.versions.babysit ?? "",
    sync: promptVersion(syncPrompt, fixerIntro),
  };

  const jobSkills = new Map<string, { ref: string | null; sha: string | null; files: { name: string; source: string; digest: string }[] }>();
  const jobPrompts = new Map<string, { text: string; intro: string; startedAt: number }>();

  function emit(record: Record<string, unknown>): void {
    try {
      mkdirSync(join(homedir(), ".review-desk", "telemetry"), { recursive: true });
      const now = Date.now();
      // at: epoch milliseconds, what every reader compares. time: the same instant as text, for people and for state.json.
      appendFileSync(TELEMETRY_FILE, `${JSON.stringify({ ...record, at: now, time: new Date(now).toISOString() })}\n`);
    } catch (cause) {
      opts.bb.log.warn(`telemetry: ${opts.errorMessage(cause)}`);
    }
  }

  function emitOutcome(jobId: string, name: string, value: number | string | boolean, rationale?: string): void {
    emit({ type: "outcome", jobId, name, value, ...(rationale ? { rationale } : {}) });
  }

  async function jobTrajectory(threadId: string, startedAt: number, finishedAt: number): Promise<unknown[]> {
    const kept: unknown[] = [];
    let beforeSeq: string | undefined;
    for (let page = 0; page < 200; page++) {
      const rows = await opts.bb.sdk.threads.events.list({
        threadId,
        types: ["item/started", "item/completed", "thread/contextWindowUsage/updated"],
        order: "desc",
        limit: "100",
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
      });
      if (rows.length === 0) break;
      for (const row of rows) {
        const at = Number((row as { createdAt?: number }).createdAt ?? 0);
        if (at < startedAt - 5_000 || at > finishedAt + 5_000) continue;
        const data = (row as { data?: Record<string, unknown> }).data ?? {};
        const item = (data.item ?? {}) as Record<string, unknown>;
        kept.push({
          type: row.type,
          createdAt: at,
          ...(row.type === "thread/contextWindowUsage/updated"
            ? { usedTokens: ((data.contextWindowUsage ?? {}) as { usedTokens?: number }).usedTokens ?? null }
            : {
                item: {
                  type: item.type,
                  id: item.id,
                  ...(item.command !== undefined ? { command: clipText(item.command, 4_000) } : {}),
                  ...(item.aggregatedOutput !== undefined ? { aggregatedOutput: clipText(item.aggregatedOutput, 8_000) } : {}),
                  ...(item.status !== undefined ? { status: item.status } : {}),
                  ...(item.tool !== undefined ? { tool: item.tool, arguments: clipText(item.arguments, 4_000), result: clipText(item.result, 8_000) } : {}),
                  ...(item.path !== undefined ? { path: item.path } : {}),
                  ...(item.text !== undefined ? { text: clipText(item.text, 8_000) } : {}),
                  ...(Array.isArray(item.content) ? { content: [clipText((item.content as unknown[]).join("\n"), 4_000)] } : {}),
                },
              }),
        });
      }
      const oldest = rows.at(-1) as { seq?: number | string; createdAt?: number };
      if (Number(oldest.createdAt ?? 0) < startedAt - 5_000 || rows.length < 100) break;
      beforeSeq = String(oldest.seq);
    }
    return kept.reverse();
  }

  function notePrompt(jobId: string, text: string, intro: string): void {
    jobPrompts.set(jobId, { text, intro, startedAt: Date.now() });
  }

  function noteSkills(jobId: string, value: { ref: string | null; sha: string | null; files: { name: string; source: string; digest: string }[] }): void {
    jobSkills.set(jobId, value);
  }

  function getSkills(jobId: string) {
    return jobSkills.get(jobId) ?? null;
  }

  function deleteSkills(jobId: string): void {
    jobSkills.delete(jobId);
  }

  function recordJob(job: {
    jobId: string;
    stage: TelemetryStage;
    row: ReviewRow;
    providerId: string;
    model: string;
    threadId: string | null;
    startedAt?: number;
    status: "ok" | "failed";
    error?: string | null;
    reply?: string | null;
    result?: Record<string, unknown>;
    round?: number;
    run?: number;
  }): void {
    const asked = jobPrompts.get(job.jobId);
    jobPrompts.delete(job.jobId);
    const skills = jobSkills.get(job.jobId) ?? null;
    jobSkills.delete(job.jobId);
    const startedAt = job.startedAt ?? asked?.startedAt ?? Date.now();
    const finishedAt = Date.now();
    void (async () => {
      const events =
        job.threadId === null
          ? []
          : await jobTrajectory(job.threadId, startedAt, finishedAt).catch((cause: unknown) => {
              opts.bb.log.warn(`telemetry trajectory for ${job.jobId}: ${opts.errorMessage(cause)}`);
              return [];
            });
      emit({
        type: "job",
        jobId: job.jobId,
        stage: job.stage,
        reviewId: job.row.id,
        pr: `${job.row.owner}/${job.row.repo}#${job.row.number}`,
        mine: opts.isMine(job.row),
        headSha: job.row.head_sha,
        ...(job.round === undefined ? {} : { round: job.round }),
        ...(job.run === undefined ? {} : { run: job.run }),
        threadId: job.threadId,
        providerId: job.providerId || opts.defaultProvider,
        model: job.model.trim() || null,
        prompt: { name: job.stage, version: promptVersions[job.stage], intro: asked?.intro ?? null, text: asked?.text ?? null },
        skills,
        startedAt,
        finishedAt,
        status: job.status,
        error: job.error ?? null,
        reply: job.reply === undefined || job.reply === null ? null : clipText(job.reply, 50_000),
        result: job.result ?? {},
        events,
      });
    })();
  }

  return { emit, emitOutcome, notePrompt, noteSkills, getSkills, deleteSkills, recordJob };
}

export type FactoryTelemetry = ReturnType<typeof createTelemetry>;
