// Thin IO driver for the Review Graph factory.
// Persists FactoryRunState, executes FactoryEffects (threads, GitHub, timers,
// Slack, notifications, telemetry), and exposes one clean controller to server.ts.
import type Database from "better-sqlite3";
import { BOARD_STAGE_LABEL, type BoardStage, type CardFacts } from "../board-spec.ts";
import { repoSkills, skillFiles, skillsBlock, type ResolvedSkills, type SkillStage } from "../factory-prompts.ts";
import {
  FACTORY_MARKER,
  FACTORY_THREAD,
  babysitComment,
  deslopReportBody,
  findingComment,
  findingHeader,
  hasReply,
  isHighValue,
  type PostedFinding,
} from "../factory-spec.ts";
import { needsYouBlock, needsYouIn, type NeedsYouItem } from "../needs-you.ts";
import { babysitReply, fixRunReply, handoffReply } from "../slack-blocks.ts";
import { createRunState, dispatch, projectCard, projectColumn } from "./engine.ts";
import {
  type ActiveNodeRun,
  type FactoryEffect,
  type FactoryEvent,
  type FactoryEventKind,
  type FactoryRunState,
  type PrSnapshot,
  type WorkflowDef,
} from "./graph.ts";
import { ghHostOf } from "../host-contract.ts";
import { createLearnRunner } from "./learn.ts";
import { createNodeExecutors } from "./nodes/index.ts";
import { createFactoryStore } from "./store.ts";
import { createTakeoverWatcher } from "./takeover.ts";
import { createTelemetry } from "./telemetry.ts";
import type {
  BranchTarget,
  ChangedFile,
  FactoryHostDeps,
  FixRunRow,
  FixRunView,
  GhThread,
  NodeExecContext,
  ReviewRow,
  SlotSpec,
} from "./types.ts";
import { WORKFLOWS, defaultWorkflowId, isBabysitOnly, isLocalReason, manualFixRefusal, sameCause } from "./workflows.ts";

const EVENT_HEADLINE: Record<FactoryEventKind, string> = {
  ready_for_you: "Ready for you",
  ready_again: "Ready for you again",
  needs_you: "Needs you",
  test: "Test ping",
};

const TAKEN_STOP = "stopped: you picked the PR up";

export function createFactory(db: Database.Database, deps: FactoryHostDeps, workflows: Record<string, WorkflowDef> = WORKFLOWS) {
  const store = createFactoryStore(db);
  const { q } = store;
  const s = deps.settings;
  const hostOpts = (row: ReviewRow) => ({ hostId: row.host_id });
  const prLabel = (row: ReviewRow) => `${row.owner}/${row.repo}#${row.number}`;

  // -- Identity (gh viewer login) ---------------------------------------------

  const viewers = new Map<string, string>();
  let myLogin: string | null = null;

  async function viewerLogin(row: ReviewRow): Promise<string> {
    const key = `${row.host_id}|${ghHostOf(row.url)}`;
    const known = viewers.get(key);
    if (known !== undefined) return known;
    const { login } = (await deps.host.call("gh_viewer", { host: ghHostOf(row.url) }, hostOpts(row))) as { login: string };
    viewers.set(key, login);
    return login;
  }

  function isMine(row: ReviewRow): boolean {
    return s.config.authorPipeline && myLogin !== null && row.author === myLogin;
  }

  function canAct(row: ReviewRow): boolean {
    return isMine(row) || repoSkills(deps.factoryFiles.skills, row.owner, row.repo).ci.act === "any";
  }

  // -- Telemetry, branch worktrees, anchors, sidebar --------------------------

  const telemetry = createTelemetry({
    bb: deps.bb,
    factoryFiles: deps.factoryFiles,
    defaultProvider: s.defaultProvider,
    simpleHash: deps.simpleHash,
    errorMessage: deps.errorMessage,
    mapPromptText: deps.mapPromptText,
    isMine,
  });

  const branchTargets = new Map<string, BranchTarget>();
  const prWorkspace = (row: ReviewRow): string | null => (isMine(row) ? branchTargets.get(row.id)?.worktree ?? null : row.worktree);

  async function ensureBranchWorktree(row: ReviewRow): Promise<BranchTarget> {
    const known = branchTargets.get(row.id);
    if (known !== undefined) return known;
    const pr = (await deps.host.call("gh_pr", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number }, hostOpts(row))) as {
      headOwner: string | null;
      headRepo: string | null;
    };
    if (pr.headOwner === null || pr.headRepo === null) throw new Error("GitHub did not say which repository the PR's branch lives in");
    const target = (await deps.host.call(
      "branch_worktree",
      {
        repoPath: row.repo_path,
        branch: row.head_ref,
        headOwner: pr.headOwner,
        headRepo: pr.headRepo,
        baseOwner: row.owner,
        baseRepo: row.repo,
        worktreesDir: s.worktreesDir.trim(),
        key: `${row.owner}__${row.repo}__${row.number}`,
      },
      { ...hostOpts(row), timeoutMs: 5 * 60_000 },
    )) as BranchTarget;
    const resolved = { worktree: target.worktree, remote: target.remote, baseRemote: target.baseRemote };
    branchTargets.set(row.id, resolved);
    return resolved;
  }

  async function ensurePrAnchor(row: ReviewRow, environmentId: string, worktree: string): Promise<void> {
    const key = `anchor:${worktree}`;
    const known = deps.getSharedEnv(key) ?? null;
    if (known !== null) {
      const alive = await deps.bb.sdk.threads.get({ threadId: known }).then((t) => t.archivedAt === null && t.deletedAt === null, () => false);
      if (alive) return;
    }
    const thread = await deps.bb.sdk.threads.spawn({
      projectId: await deps.chatProjectId(row),
      environment: { type: "reuse", environmentId },
      providerId: s.fixerProvider.trim() || s.defaultProvider,
      ...(s.fixerModel.trim() !== "" ? { model: s.fixerModel.trim() } : {}),
      title: `#${row.number} · PR`,
      sectionId: await deps.sectionId(),
      visibility: "hidden",
      input: [
        {
          type: "text",
          text: `This thread holds the Review Desk folder for ${prLabel(row)}: "${row.title}" (${row.url}). Its worktree is ${worktree}, on the PR's branch; ask here about the PR. Reply with only: ok`,
          mentions: [],
        },
      ],
    });
    deps.setSharedEnv(key, thread.id);
    setTimeout(() => void deps.bb.sdk.threads.markRead({ threadId: thread.id }).catch(() => undefined), 90_000);
  }

  function prAnchor(row: ReviewRow): string | null {
    const known = prWorkspace(row);
    if (known !== null) return deps.getSharedEnv(`anchor:${known}`) ?? null;
    const envs = q.threadsForReview
      .all(row.id)
      .map((t) => t.environment_id)
      .filter((e): e is string => e != null);
    const path = deps
      .allSharedEnvs()
      .find((e) => e.key.startsWith("path:") && envs.includes(e.environment_id))
      ?.key.slice("path:".length);
    return path === undefined ? null : deps.getSharedEnv(`anchor:${path}`) ?? null;
  }

  async function prAgentThread(row: ReviewRow): Promise<string | null> {
    if (!isMine(row)) return null;
    const target = await ensureBranchWorktree(row);
    const environmentId = deps.getSharedEnv(`path:${target.worktree}`);
    if (environmentId === undefined) return null;
    await ensurePrAnchor(row, environmentId, target.worktree);
    return deps.getSharedEnv(`anchor:${target.worktree}`) ?? null;
  }

  const tidyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  async function tidyThreads(reviewId: string): Promise<void> {
    const row = deps.getReview(reviewId);
    if (row === undefined || store.getState(reviewId) === null) return;
    const anchor = prAnchor(row);
    const threadIds = [...q.threadsForReview.all(reviewId).map((t) => t.thread_id), ...(anchor === null ? [] : [anchor])];
    for (const threadId of threadIds) {
      const thread = await deps.bb.sdk.threads.get({ threadId }).catch(() => null);
      if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null || thread.visibility === "hidden") continue;
      await deps.bb.sdk.threads.update({ threadId, visibility: "hidden" }).catch(() => undefined);
    }
    const worktree = prWorkspace(row);
    const environmentId = worktree === null ? undefined : deps.getSharedEnv(`path:${worktree}`);
    if (row.state === "OPEN" && worktree !== null && environmentId !== undefined) await ensurePrAnchor(row, environmentId, worktree);
  }

  function tidySoon(reviewId: string): void {
    if (tidyTimers.has(reviewId)) return;
    tidyTimers.set(
      reviewId,
      setTimeout(() => {
        tidyTimers.delete(reviewId);
        void tidyThreads(reviewId).catch((cause: unknown) => deps.bb.log.warn(`tidying ${reviewId}'s threads: ${deps.errorMessage(cause)}`));
      }, 2_000),
    );
  }

  async function anchorSweep(): Promise<void> {
    for (const row of deps.allReviews()) {
      if (row.state !== "OPEN" || !isMine(row) || store.getState(row.id) === null) continue;
      try {
        const target = await ensureBranchWorktree(row);
        const environmentId = deps.getSharedEnv(`path:${target.worktree}`);
        if (environmentId !== undefined) await ensurePrAnchor(row, environmentId, target.worktree);
      } catch (cause) {
        deps.bb.log.warn(`folder thread for ${prLabel(row)}: ${deps.errorMessage(cause)}`);
      }
    }
  }

  async function learnMyLogin(attempt = 0): Promise<void> {
    try {
      const hostId = await deps.primaryHostId();
      const { login } = (await deps.host.call("gh_viewer", {}, { hostId })) as { login: string };
      viewers.set(`${hostId}|github.com`, login);
      myLogin = login;
      for (const row of deps.allReviews()) deps.publish(row.id, "board");
      void anchorSweep();
    } catch (cause) {
      if (attempt < 10) setTimeout(() => void learnMyLogin(attempt + 1), 1000 * (attempt + 1));
      else deps.bb.log.warn(`could not learn your gh login: ${deps.errorMessage(cause)}`);
    }
  }
  setTimeout(() => void learnMyLogin(), 0);

  // -- Skills & GitHub posting helpers ----------------------------------------

  const extraSkills = s.aiReviewSkills.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  const skillsFor = (row: ReviewRow) =>
    extraSkills.flatMap((entry) => {
      const [scope, skill] = entry.includes("=") ? entry.split("=").map((x) => x.trim()) : [null, entry];
      return skill && (scope === null || scope.toLowerCase() === `${row.owner}/${row.repo}`.toLowerCase()) ? [skill] : [];
    });

  async function stageSkills(row: ReviewRow, stage: SkillStage, changedPaths: string[], jobId: string, sha: string | null = null) {
    const map = repoSkills(deps.factoryFiles.skills, row.owner, row.repo);
    const [owner, repo] = map.source.split("/");
    let found: ResolvedSkills = { ref: null, sha: null, root: null, personal: [], repo: [], agents: [], perfDirs: [] };
    try {
      found = (await deps.host.call(
        "factory_skills",
        {
          repoPath: row.repo_path,
          owner: owner || row.owner,
          repo: repo || row.repo,
          personal: [...new Set(Object.values(deps.factoryFiles.skills.personal).flat())],
          changedPaths,
          sha,
        },
        { ...hostOpts(row), timeoutMs: 3 * 60_000 },
      )) as ResolvedSkills;
    } catch (cause) {
      deps.bb.log.warn(`skills for ${prLabel(row)}: ${deps.errorMessage(cause)}`);
    }
    const files = skillFiles(deps.factoryFiles.skills, map, stage, found, skillsFor(row));
    telemetry.noteSkills(jobId, { ref: found.ref, sha: found.sha, files: files.map((f) => ({ name: f.name, source: f.source, digest: f.digest })) });
    return { block: skillsBlock(files, found, map), found, files };
  }

  async function rightLines(row: ReviewRow, baseSha: string, headSha: string, files: ChangedFile[]): Promise<Map<string, Set<number>>> {
    const out = new Map<string, Set<number>>();
    for (const f of files) {
      const { patch } = (await deps.host.call("git_patch", { worktree: row.worktree, baseSha, headSha, path: f.path, oldPath: f.oldPath }, hostOpts(row))) as { patch: string };
      const lines = new Set<number>();
      let next = 0;
      for (const l of patch.split("\n")) {
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
        if (hunk !== null) next = Number(hunk[1]);
        else if (next > 0 && (l.startsWith("+") || l.startsWith(" "))) lines.add(next++);
      }
      out.set(f.path, lines);
    }
    return out;
  }

  async function submitFindings(
    row: ReviewRow,
    baseSha: string,
    headSha: string,
    files: ChangedFile[],
    findings: PostedFinding[],
    round: number,
    body: (offDiff: PostedFinding[]) => string,
    perf = false,
  ): Promise<{ url: string | null; inline: PostedFinding[] }> {
    const wanted = new Set(findings.map((f) => f.path));
    const shown = await rightLines(row, baseSha, headSha, files.filter((f) => wanted.has(f.path)));
    const anchors = (f: PostedFinding) => {
      const lines = shown.get(f.path);
      if (lines === undefined) return false;
      for (let l = f.startLine ?? f.line; l <= f.line; l++) if (!lines.has(l)) return false;
      return true;
    };
    let inline = findings.filter((f) => anchors(f));
    const post = (onDiff: PostedFinding[], commitId: string | null, note = "") =>
      deps.host.call(
        "gh_submit_review",
        {
          owner: row.owner,
          repo: row.repo,
          number: row.number,
          commitId,
          event: "COMMENT",
          body: body(findings.filter((f) => !onDiff.includes(f))) + note,
          comments: onDiff.map((f) => ({ path: f.path, line: f.line, side: "RIGHT" as const, startLine: f.startLine, body: findingComment(f, round, perf) })),
        },
        hostOpts(row),
      ) as Promise<{ url: string | null }>;
    const submit = async (onDiff: PostedFinding[], commitId: string | null, note = "") => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await post(onDiff, commitId, note);
        } catch (cause) {
          const transient = /HTTP 5\d\d|timed? ?out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|rate limit|secondary rate/i.test(deps.errorMessage(cause));
          if (!transient || attempt >= 2) throw cause;
          await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 5_000 : 30_000));
        }
      }
    };
    try {
      return { url: (await submit(inline, headSha)).url, inline };
    } catch (cause) {
      deps.bb.log.warn(`round ${round} of ${prLabel(row)}: inline review refused (${deps.errorMessage(cause)}); posting in body`);
    }
    inline = [];
    try {
      return { url: (await submit(inline, headSha)).url, inline };
    } catch (cause) {
      deps.bb.log.warn(`round ${round} of ${prLabel(row)}: review at ${headSha.slice(0, 10)} refused (${deps.errorMessage(cause)}); posting against latest commit`);
    }
    const note = `\n\n_This round reviewed \`${headSha.slice(0, 10)}\`, which is no longer in this pull request (the branch was rebased or force-pushed while the round ran). Paths and lines refer to that commit; the next round reviews the new head._`;
    return { url: (await submit(inline, null, note)).url, inline };
  }

  async function resolveFindingThreads(row: ReviewRow, atSha: string): Promise<number> {
    const closed = q.findings.all(row.id).filter((f) => f.inline === 1 && (f.status === "fixed" || f.status === "obsolete"));
    if (closed.length === 0) return 0;
    const threads = await deps.refreshThreads(row);
    let resolved = 0;
    for (const f of closed) {
      const headers = [findingHeader(f.severity, f.title, f.round), findingHeader(f.severity, f.title, f.round, true)];
      const thread = threads.find((t) => !t.isResolved && t.path === f.path && headers.some((h) => (t.comments[0]?.body ?? "").startsWith(h)));
      const first = thread?.comments[0];
      if (thread === undefined || first === undefined) continue;
      const note = (f.note ?? "").trim();
      try {
        if (first.databaseId !== null) {
          const body = `${f.status === "fixed" ? "Fixed" : "No longer applies"} as of ${atSha.slice(0, 10)} (AI review)${note === "" ? "." : `: ${note}`}`;
          await deps.host.call("gh_reply", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number, commentId: first.databaseId, body }, hostOpts(row));
        }
        await deps.host.call("gh_resolve", { host: ghHostOf(row.url), threadId: thread.id, resolve: true }, hostOpts(row));
        resolved++;
      } catch (cause) {
        deps.bb.log.warn(`resolving ${f.path}:${f.line} on ${prLabel(row)}: ${deps.errorMessage(cause)}`);
      }
    }
    if (resolved > 0) await deps.refreshThreads(row).catch(() => undefined);
    return resolved;
  }

  async function postBabysitComment(row: ReviewRow, headline: string, detail: string, lines: string[] = []): Promise<void> {
    void deps.slackReply(row.id, babysitReply(headline, [detail, ...lines].filter((l) => l !== "").join("\n")), "babysit");
    try {
      await deps.host.call("gh_comment", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number, body: babysitComment({ headline, detail, lines }) }, hostOpts(row));
    } catch (cause) {
      deps.bb.log.warn(`babysit comment on ${prLabel(row)}: ${deps.errorMessage(cause)}`);
    }
  }

  async function postDeslopReport(row: ReviewRow, run: number): Promise<string | null> {
    const r = q.fixRun.get(row.id, run);
    if (r === undefined || r.kind !== "deslop" || r.status !== "done") throw new Error(`deslop run ${run} is not done`);
    const body = deslopReportBody({ run, summary: r.summary ?? "", items: deps.parseJson<FixRunView["items"]>(r.items_json, []), headBefore: r.head_before, headAfter: r.head_after });
    const posted = (await deps.host.call("gh_submit_review", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number, commitId: row.head_sha, event: "COMMENT", body, comments: [] }, hostOpts(row))) as { url: string | null };
    return posted.url;
  }

  async function mergedFix(row: ReviewRow, numbers: number[]): Promise<number | null> {
    const [owner, repo] = repoSkills(deps.factoryFiles.skills, row.owner, row.repo).source.split("/");
    for (const number of numbers.slice(0, 5)) {
      try {
        const pr = (await deps.host.call("gh_pr", { host: ghHostOf(row.url), owner: owner || row.owner, repo: repo || row.repo, number }, hostOpts(row))) as { state: string };
        if (pr.state === "MERGED") return number;
      } catch (cause) {
        deps.bb.log.warn(`watching ${row.owner}/${row.repo}#${number} for ${prLabel(row)}: ${deps.errorMessage(cause)}`);
      }
    }
    return null;
  }

  function toFixRun(r: FixRunRow): FixRunView {
    return {
      run: r.run,
      kind: r.kind,
      trigger: r.trigger,
      status: r.status,
      summary: r.summary,
      items: deps.parseJson<FixRunView["items"]>(r.items_json, []),
      error: r.error,
      headBefore: r.head_before,
      headAfter: r.head_after,
      threadId: q.thread.get(r.review_id, "fixer")?.thread_id ?? null,
      phase: r.status === "running" ? r.phase : null,
      check: deps.parseJson<FixRunView["check"]>(r.check_json, null),
      startedAt: r.started_at,
      finishedAt: r.finished_at,
    };
  }

  function slackFixRun(row: ReviewRow, run: number): void {
    const r = q.fixRun.get(row.id, run);
    if (r !== undefined) void deps.slackReply(row.id, fixRunReply(toFixRun(r), row.number), `fix:${run}`);
  }

  // -- Notifications (Slack webhook, Event webhook, BB unread) ----------------

  async function ping(row: ReviewRow, event: FactoryEventKind, why: string): Promise<string[]> {
    const sends: Promise<string | null>[] = [];
    const post = async (sink: string, url: string, headers: Record<string, string>, body: unknown) => {
      try {
        const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
        return null;
      } catch (cause) {
        deps.bb.log.warn(`${sink} ping for ${prLabel(row)}: ${deps.errorMessage(cause)}`);
        return `${sink}: ${deps.errorMessage(cause)}`;
      }
    };
    if (s.slackWebhookUrl.trim() !== "") {
      const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const mention = s.slackMention.trim();
      const text = `${mention === "" ? "" : `${mention} `}*${EVENT_HEADLINE[event]}*: <${row.url}|${prLabel(row)}> ${esc(row.title)}\n${esc(why)}`;
      sends.push(post("slack", s.slackWebhookUrl.trim(), {}, { text }));
    }
    if (s.eventWebhookUrl.trim() !== "") {
      const card = deps.summarizeCard(row);
      sends.push(
        post("event webhook", s.eventWebhookUrl.trim(), s.eventWebhookSecret.trim() === "" ? {} : { "X-Webhook-Secret": s.eventWebhookSecret.trim() }, {
          source: "review-desk",
          event,
          headline: EVENT_HEADLINE[event],
          why,
          pr: { url: row.url, repo: `${row.owner}/${row.repo}`, number: row.number, title: row.title, author: row.author, headSha: row.head_sha, stage: card.stage },
          factory: card.factory,
          checks: { ...card.checks, failing: card.failingChecks },
        }),
      );
    }
    if (sends.length === 0) return ["neither slackWebhookUrl nor eventWebhookUrl is set"];
    return (await Promise.all(sends)).filter((f): f is string => f !== null);
  }

  async function letYouKnow(row: ReviewRow, slot: string | undefined, event: FactoryEventKind, why: string): Promise<void> {
    if (store.getState(row.id)?.taken != null) return;
    await ping(row, event, why);
    void deps.slackReply(row.id, handoffReply(EVENT_HEADLINE[event], why, deps.slackMe()));
    const threadId = slot === undefined ? undefined : q.thread.get(row.id, slot)?.thread_id;
    if (threadId === undefined) return;
    try {
      await deps.bb.sdk.threads.update({ threadId, title: `#${row.number} · ${EVENT_HEADLINE[event]}` });
      await deps.bb.sdk.threads.markUnread({ threadId });
    } catch (cause) {
      deps.bb.log.warn(`surface ${threadId}: ${deps.errorMessage(cause)}`);
    }
  }

  async function ciPing(row: ReviewRow, key: string, why: string): Promise<void> {
    const st = store.getState(row.id);
    if (st === null || st.taken !== null) return;
    const now = Date.now();
    if (st.ci.pinged.some((k) => sameCause(k, key)) || (st.ci.head === row.head_sha && now - st.ci.pingedAt < 3 * 3_600_000)) return;
    st.ci = { ...st.ci, head: row.head_sha, pinged: [...st.ci.pinged, key].slice(-20), pingedAt: now };
    st.updatedAt = now;
    store.saveState(st);
    await letYouKnow(row, "babysitter", "needs_you", why);
  }

  // -- Unified thread-slot transport (replaces per-lane DB tables) ------------

  async function sendToSlot(
    row: ReviewRow,
    nodeRunId: string,
    spec: SlotSpec,
    prompt: string,
    opts?: { fallback?: SlotSpec; title?: string },
  ): Promise<{ threadId: string; providerId: string; model: string }> {
    const runWith = async (activeSpec: SlotSpec) => {
      if (activeSpec.writes && store.getState(row.id)?.taken != null) throw new Error(TAKEN_STOP);
      const existing = q.thread.get(row.id, activeSpec.slot);
      const projectId = await deps.chatProjectId(row);
      const ownWorkspace = activeSpec.workspace?.(row) ?? null;
      const shared = activeSpec.shared && ownWorkspace === null ? await deps.sharedWorkspace(row, projectId) : null;
      const ownEnvironment = ownWorkspace === null ? null : deps.getSharedEnv(`path:${ownWorkspace}`) ?? null;
      const wantedProvider = activeSpec.providerId !== "" ? activeSpec.providerId : existing?.provider_id ?? s.defaultProvider;
      const intro = activeSpec.intro(row);
      const introHash = deps.simpleHash(intro);

      if (existing !== undefined) {
        if (activeSpec.freshThread) {
          q.deleteThreadSlot.run(row.id, activeSpec.slot);
          await deps.bb.sdk.threads.archive({ threadId: existing.thread_id }).catch(() => undefined);
        } else {
          try {
            const thread = await deps.bb.sdk.threads.get({ threadId: existing.thread_id });
            const sameIntro = !activeSpec.replaceOnIntroChange || existing.intro_hash === introHash;
            const inGroup = ownWorkspace !== null && ownEnvironment === null && existing.environment_id !== null && existing.environment_id === (await deps.sharedWorkspace(row, projectId)).environmentId;
            const sameEnvironment =
              ownWorkspace !== null
                ? ownEnvironment === null
                  ? !inGroup
                  : existing.environment_id === ownEnvironment
                : shared === null || shared.environmentId === null || existing.environment_id === shared.environmentId;
            const reusable = existing.provider_id === wantedProvider && sameIntro && sameEnvironment;
            if (!reusable && thread.visibility === "visible" && thread.archivedAt === null) {
              await deps.bb.sdk.threads.archive({ threadId: existing.thread_id }).catch(() => undefined);
            }
            if (thread.archivedAt === null && thread.deletedAt === null && reusable) {
              q.setThreadNodeRun.run(nodeRunId, row.id, activeSpec.slot);
              await deps.bb.sdk.threads.send({
                threadId: existing.thread_id,
                mode: "auto",
                ...(activeSpec.model.trim() !== "" ? { model: activeSpec.model.trim() } : {}),
                ...(activeSpec.reasoningLevel === undefined ? {} : { reasoningLevel: activeSpec.reasoningLevel }),
                input: [{ type: "text", text: prompt, mentions: [] }],
              });
              return { threadId: existing.thread_id, providerId: wantedProvider, model: activeSpec.model.trim() };
            }
          } catch {
            // Stale thread; respawn below.
          }
          q.deleteThreadSlot.run(row.id, activeSpec.slot);
        }
      }

      const providers = await deps.bb.sdk.providers.list();
      const provider = providers.find((p) => p.id === wantedProvider);
      if (provider === undefined) throw new Error(`unknown provider ${wantedProvider}`);
      const modes = provider.capabilities.permissionModes;
      const permissionMode = modes.includes("auto") ? "auto" : modes.includes("accept-edits") ? "accept-edits" : undefined;
      const knownEnvironment = ownWorkspace !== null ? ownEnvironment : shared !== null ? shared.environmentId : row.environment_id ?? null;
      const now = Date.now();
      const thread = await deps.bb.sdk.threads.spawn({
        projectId,
        environment:
          knownEnvironment !== null
            ? { type: "reuse", environmentId: knownEnvironment }
            : { type: "host", hostId: row.host_id, workspace: { type: "unmanaged", path: ownWorkspace ?? shared?.path ?? row.worktree } },
        providerId: wantedProvider,
        ...(permissionMode ? { permissionMode } : {}),
        ...(activeSpec.model.trim() !== "" ? { model: activeSpec.model.trim() } : {}),
        ...(activeSpec.reasoningLevel === undefined ? {} : { reasoningLevel: activeSpec.reasoningLevel }),
        title: opts?.title ?? `#${row.number} ${activeSpec.title}`,
        sectionId: await deps.sectionId(),
        visibility: activeSpec.visible || !s.hideSeatThreads ? "visible" : "hidden",
        input: [{ type: "text", text: intro, mentions: [], visibility: "agent-only" }, { type: "text", text: prompt, mentions: [] }],
      });
      q.upsertThread.run(row.id, activeSpec.slot, thread.id, wantedProvider, knownEnvironment, introHash, now);
      q.setThreadNodeRun.run(nodeRunId, row.id, activeSpec.slot);

      if (knownEnvironment === null) {
        void (async () => {
          const envId = thread.environmentId ?? (await deps.waitForEnvironment(thread.id));
          if (envId === null) return;
          q.upsertThread.run(row.id, activeSpec.slot, thread.id, wantedProvider, envId, introHash, now);
          if (ownWorkspace !== null) {
            deps.setSharedEnv(`path:${ownWorkspace}`, envId);
            await deps.bb.sdk.environments.update({ environmentId: envId, name: `#${row.number} · ${row.title}`.slice(0, 60) }).catch(() => undefined);
            void ensurePrAnchor(row, envId, ownWorkspace).catch(() => undefined);
          } else if (shared !== null) {
            deps.setSharedEnv(shared.key, envId);
            await deps.bb.sdk.environments.update({ environmentId: envId, name: s.threadSection.trim() || "Review Desk" }).catch(() => undefined);
          }
        })();
      }
      return { threadId: thread.id, providerId: wantedProvider, model: activeSpec.model.trim() };
    };

    try {
      return await runWith(spec);
    } catch (cause) {
      if (opts?.fallback === undefined) throw cause;
      deps.bb.log.warn(`slot ${spec.slot} on ${prLabel(row)} (${spec.providerId}): ${deps.errorMessage(cause)}; using fallback`);
      return runWith(opts.fallback);
    }
  }

  // -- Nudge (stillWorking) for premature turns without reply fence -----------

  const nudges = new Map<string, number>();
  function stillWorking(
    threadId: string,
    job: string,
    fence: string,
    text: string | null,
    error: string | null,
    current: () => string | null | undefined,
  ): boolean {
    const key = `${threadId}:${job}`;
    if (error !== null || hasReply(text, fence)) {
      nudges.delete(key);
      return false;
    }
    const n = nudges.get(key) ?? 0;
    if (n >= 2) {
      nudges.delete(key);
      return false;
    }
    nudges.set(key, n + 1);
    deps.bb.log.info(`${job} on ${threadId} ended a turn without its ${fence} block; waiting for it to finish (${n + 1}/2)`);
    setTimeout(
      () => {
        void (async () => {
          if (current() !== job || nudges.get(key) !== n + 1) return;
          const thread = await deps.bb.sdk.threads.get({ threadId });
          if (thread.status !== "idle") return;
          const nudge = `Your last message did not end with the ${fence} block, so the job is not finished. If a build, a test, or anything else you started is still running in the background, wait for it in the foreground until it finishes. Then complete the job and reply with the ${fence} block.`;
          await deps.bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text: nudge, mentions: [] }] });
        })().catch((cause: unknown) => deps.bb.log.warn(`nudging ${threadId}: ${deps.errorMessage(cause)}`));
      },
      n === 0 ? 3 * 60_000 : 10 * 60_000,
    );
    return true;
  }

  // -- Snapshot builder (pure facts for engine evaluation) --------------------

  const agentThread = (t: GhThread) => FACTORY_THREAD.test(t.comments[0]?.body ?? "") || deps.isBot(t.comments[0]?.author ?? "");

  function ciFailing(row: ReviewRow): { name: string; url: string | null }[] {
    const st = store.getState(row.id);
    const skip = new Set(st !== null && st.ci.expectedHead === row.head_sha ? st.ci.expectedNames : []);
    return deps.summarizeCard(row).failingChecks.filter((c) => !skip.has(c.name));
  }

  function buildFastSnapshot(
    row: ReviewRow,
    state: FactoryRunState | null,
    extras: { hasFreshHumanReview?: boolean; hasViewerNonApprovalReview?: boolean; mergedFixPr?: number | null } = {},
  ): PrSnapshot {
    const card = deps.summarizeCard(row);
    const threads = deps.cachedThreads(row).filter((t) => !t.isResolved);
    const rounds = q.rounds.all(row.id);
    const posted = rounds.filter((r) => r.status === "posted");
    const lastRound = rounds.at(-1) ?? null;
    const fulls = posted.filter((r) => r.kind === "full");
    const runs = q.fixRuns.all(row.id);

    const openHumanThreads = threads.filter((t) => !agentThread(t)).length;
    const openBotThreads = threads.filter((t) => deps.isBot(t.comments[0]?.author ?? "")).length;
    const openNitThreads = threads.filter((t) => /^\*\*\[NIT\]/.test(t.comments[0]?.body ?? "") && FACTORY_THREAD.test(t.comments[0]?.body ?? "")).length;

    const answeredBotsAt = runs.filter((r) => r.trigger === "threads" && r.head_before === row.head_sha).at(-1)?.started_at ?? 0;
    const unansweredBots = threads.filter((t) => deps.isBot(t.comments[0]?.author ?? "") && (Date.parse(t.comments[0]?.createdAt ?? "") || 0) > answeredBotsAt);
    const newestUnansweredBotAt = unansweredBots.length === 0 ? null : Math.max(...unansweredBots.map((t) => Date.parse(t.comments[0]?.createdAt ?? "") || 0));

    const sinceHuman = runs.slice(Math.max(0, runs.map((r) => r.trigger).lastIndexOf("human")));
    const unresolvedAsks = sinceHuman.flatMap((r) => toFixRun(r).items).filter((i) => i.verdict === "ASK").length;

    const checks = deps.parseJson<{ name: string; conclusion: string | null }[]>(row.checks_json, []);
    const botSet = deps.botNames();
    const botCheck = (name: string) => {
      const n = name.toLowerCase().replace(/[^a-z0-9]/g, "");
      return n.length >= 4 && [...botSet].some((b) => b.replace(/[^a-z0-9]/g, "").startsWith(n) || n.startsWith(b.replace(/[^a-z0-9]/g, "")));
    };
    const botCheckRunning = checks.some(
      (c) => botCheck(c.name) && !deps.checkOk.has((c.conclusion ?? "").toLowerCase()) && !deps.checkFailed.has((c.conclusion ?? "").toLowerCase()),
    );

    const ciTries = [...runs].reverse().findIndex((r) => !r.trigger.startsWith("ci:"));
    const consecutiveCiFixes = ciTries === -1 ? runs.length : ciTries;
    const seen = state?.headSeenAt ?? 0;
    const headAppearedDuringFactoryRun = runs.some(
      (r) =>
        (r.head_after !== null && r.head_after !== r.head_before && (r.head_after.startsWith(row.head_sha) || row.head_sha.startsWith(r.head_after))) ||
        (r.error !== TAKEN_STOP && seen >= r.started_at && seen <= (r.finished_at ?? Date.now()) + 60_000),
    );

    return {
      reviewId: row.id,
      owner: row.owner,
      repo: row.repo,
      number: row.number,
      state: row.state,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      baseRef: row.base_ref,
      mine: isMine(row),
      loginKnown: myLogin !== null,
      githubStage: deps.githubStage(row),
      hasProject: row.project_id !== null,
      canAct: canAct(row),
      conflicting: row.mergeable === "CONFLICTING",
      pendingChecks: card.checks.pending,
      failingChecks: card.failingChecks,
      openHumanThreads,
      openBotThreads,
      openNitThreads,
      unansweredBotThreads: unansweredBots.length,
      newestUnansweredBotAt,
      unresolvedAsks,
      botCheckRunning,
      postedRounds: posted.length,
      lastRound:
        lastRound === null
          ? null
          : {
              round: lastRound.round,
              headSha: lastRound.head_sha,
              status: lastRound.status,
              kind: lastRound.kind === "full" ? "full" : "delta",
              highValue: lastRound.high_value,
            },
      prevPostedHigh: posted.length >= 2 ? posted.at(-2)?.high_value ?? null : null,
      fullRoundCount: fulls.length,
      lastFullRoundHead: fulls.at(-1)?.head_sha ?? null,
      triedThreadsAtHead: runs.some((r) => r.trigger === "threads" && r.head_before === row.head_sha),
      lastThreadsRunAt: runs.filter((r) => r.trigger === "threads").at(-1)?.started_at ?? null,
      triedSyncAtHead: runs.some((r) => r.kind === "sync" && r.status !== "running" && r.head_before === row.head_sha),
      hasDeslopRun: runs.some((r) => r.kind === "deslop"),
      consecutiveCiFixes,
      headAppearedDuringFactoryRun,
      hasFreshHumanReview: extras.hasFreshHumanReview ?? false,
      hasViewerNonApprovalReview: extras.hasViewerNonApprovalReview ?? false,
      mergedFixPr: extras.mergedFixPr ?? null,
    };
  }

  async function buildTickSnapshot(row: ReviewRow, state: FactoryRunState): Promise<PrSnapshot> {
    let hasFreshHumanReview = false;
    let hasViewerNonApprovalReview = false;
    let mergedFixPr: number | null = null;

    const mine = isMine(row);
    const needConv =
      (mine && (state.currentNode === "babysit" || state.currentNode === "needs_you")) ||
      (!mine && state.currentNode === "human_review");

    if (needConv) {
      try {
        const login = await viewerLogin(row);
        const conversation = (await deps.host.call("gh_conversation", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number }, hostOpts(row))) as {
          reviews: { author: string; state: string; body: string; submittedAt: string | null }[];
        };
        deps.setConversationCache(row.id, JSON.stringify(conversation), Date.now());
        if (mine) {
          const runs = q.fixRuns.all(row.id);
          const windows = [
            ...runs.map((r) => [r.started_at, (r.finished_at ?? Date.now()) + 2 * 60_000] as const),
            ...q.rounds.all(row.id).map((r) => [r.started_at, (r.finished_at ?? Date.now()) + 2 * 60_000] as const),
          ];
          const lastRead = runs.filter((r) => r.kind === "fix").at(-1)?.started_at ?? state.enteredAt;
          hasFreshHumanReview = conversation.reviews.some((r) => {
            if (r.body.includes(FACTORY_MARKER) || r.submittedAt === null) return false;
            const at = Date.parse(r.submittedAt);
            if (at <= lastRead) return false;
            if (r.author === login) return !windows.some(([from, to]) => at >= from && at <= to);
            return !deps.isBot(r.author) && !(r.state === "APPROVED" && r.body.trim() === "");
          });
        } else {
          const viewerReviews = conversation.reviews.filter(
            (r) => r.author === login && !r.body.includes(FACTORY_MARKER) && (r.state !== "COMMENTED" || r.body.trim() !== "") && r.submittedAt !== null && Date.parse(r.submittedAt) > state.enteredAt,
          );
          hasViewerNonApprovalReview = viewerReviews.length > 0 && !viewerReviews.some((r) => r.state === "APPROVED");
        }
      } catch (cause) {
        deps.bb.log.warn(`conversation for ${prLabel(row)}: ${deps.errorMessage(cause)}`);
      }
    }

    if (state.ci.head === row.head_sha && state.ci.outcome === "blocked" && state.ci.fixedBy.length > 0 && Date.now() - state.ci.checkedAt >= 10 * 60_000) {
      mergedFixPr = await mergedFix(row, state.ci.fixedBy);
    }

    return buildFastSnapshot(row, state, { hasFreshHumanReview, hasViewerNonApprovalReview, mergedFixPr });
  }

  // -- Node executors, timers, concurrency pump, and serialized dispatch ------

  const executors = createNodeExecutors(deps, store, telemetry);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  function cancelTimer(nodeRunId: string): void {
    const t = timers.get(nodeRunId);
    if (t !== undefined) {
      clearTimeout(t);
      timers.delete(nodeRunId);
    }
  }

  function scheduleTimer(reviewId: string, nodeRunId: string, wakeAt: number): void {
    cancelTimer(nodeRunId);
    const delay = Math.max(250, wakeAt - Date.now());
    timers.set(
      nodeRunId,
      setTimeout(() => {
        timers.delete(nodeRunId);
        void (async () => {
          const row = deps.getReview(reviewId);
          const run = store.getState(reviewId)?.active[nodeRunId];
          // Refresh threads before bot-settle completes so convergence_gate sees every bot comment.
          if (row !== undefined && run?.params.waitKind === "bot_settle") {
            await deps.refreshThreads(row).catch(() => undefined);
          }
          await dispatchForReview(reviewId, { type: "timer_fired", nodeRunId });
        })().catch((cause: unknown) => deps.bb.log.warn(`timer ${nodeRunId} for ${reviewId}: ${deps.errorMessage(cause)}`));
      }, delay),
    );
  }

  function makeExecContext(row: ReviewRow, run: ActiveNodeRun): NodeExecContext {
    return {
      reviewId: row.id,
      row,
      nodeRunId: run.id,
      nodeId: run.nodeId,
      slot: run.slot ?? run.nodeId,
      headSha: run.headSha,
      baseSha: run.baseSha,
      params: run.params,
      sendSlot: (spec, prompt, opts) => {
        // Persist executor-added params (e.g., fix run number) before sending so fast replies never race.
        const cur = store.getState(row.id);
        if (cur !== null && cur.active[run.id] !== undefined) {
          cur.active[run.id].params = { ...run.params };
          store.saveState(cur);
        }
        return sendToSlot(row, run.id, spec, prompt, opts);
      },
      stageSkills: (stage, paths, jobId, sha) => stageSkills(row, stage, paths, jobId, sha),
      ensureBranchWorktree,
      getBranchTarget: (id) => branchTargets.get(id),
      ensurePrAnchor,
      worktreeNow: (r) => takeover.worktreeNow(r),
      notYours: (r) => takeover.notYours(r),
      worktreeTick: (r) => takeover.worktreeTick(r),
      isMine,
      canAct,
      prLabel,
      prWorkspace,
      ciFailing,
      submitFindings,
      resolveFindingThreads,
      postDeslopReport,
      slackFixRun,
      mergedFix,
      syncAfterPush: async (r, headBefore, expectedPushed) => {
        await deps.syncReview(r.id).catch((cause: unknown) => deps.bb.log.warn(`sync after agent on ${prLabel(r)}: ${deps.errorMessage(cause)}`));
        if (expectedPushed && deps.requireReview(r.id).head_sha === headBefore) {
          await new Promise((resolve) => setTimeout(resolve, 8_000));
          await deps.syncReview(r.id).catch(() => undefined);
        }
        return deps.requireReview(r.id);
      },
      isTaken: (id) => store.getState(id)?.taken != null,
    };
  }

  const concurrencyLimit = Math.max(1, Math.round(s.aiReviewConcurrency));

  function launchNode(row: ReviewRow, run: ActiveNodeRun): void {
    const executorName = run.executor;
    if (executorName === undefined) return;
    const executor = executors[executorName];
    if (executor === undefined) {
      deps.bb.log.warn(`unknown node executor "${executorName}" for ${prLabel(row)}`);
      void dispatchForReview(row.id, { type: "node_failed", nodeRunId: run.id, error: `unknown executor ${executorName}`, atStart: true });
      return;
    }
    const execCtx = makeExecContext(row, run);
    void (async () => {
      try {
        await executor.start(execCtx);
        // Persist any params the executor attached during start (e.g., fix run number).
        const cur = store.getState(row.id);
        if (cur !== null && cur.active[run.id] !== undefined) {
          cur.active[run.id].params = { ...execCtx.params };
          store.saveState(cur);
        }
      } catch (cause) {
        const msg = deps.errorMessage(cause);
        deps.bb.log.warn(`start node ${run.nodeId} on ${prLabel(row)}: ${msg}`);
        await dispatchForReview(row.id, { type: "node_failed", nodeRunId: run.id, error: msg, atStart: true });
      }
    })();
  }

  function pumpConcurrency(group = "review"): void {
    const states = store.allStates();
    let running = 0;
    const queued: { state: FactoryRunState; run: ActiveNodeRun }[] = [];
    for (const st of states) {
      for (const run of Object.values(st.active)) {
        if (run.concurrencyGroup !== group) continue;
        if (run.status === "running") running++;
        else if (run.status === "queued" && st.taken === null) queued.push({ state: st, run });
      }
    }
    queued.sort((a, b) => a.run.startedAt - b.run.startedAt);
    for (const item of queued) {
      if (running >= concurrencyLimit) return;
      const row = deps.getReview(item.state.reviewId);
      if (row === undefined) continue;
      // Ensure the thread slot isn't already busy with another node run.
      const slot = item.run.slot ?? item.run.nodeId;
      if ((q.thread.get(row.id, slot)?.node_run_id ?? null) !== null) continue;
      running++;
      void dispatchForReview(row.id, { type: "node_started", nodeRunId: item.run.id }).then(() => {
        const latest = store.getState(row.id)?.active[item.run.id];
        if (latest !== undefined && latest.status === "running") launchNode(row, latest);
      });
    }
  }

  async function executeEffects(reviewId: string, prevState: FactoryRunState | null, effects: FactoryEffect[]): Promise<void> {
    const row = deps.getReview(reviewId);
    let needPump = false;
    let shouldPublish = false;

    for (const eff of effects) {
      switch (eff.type) {
        case "start_node": {
          if (row === undefined) break;
          if (eff.nodeRun.status === "queued" && eff.nodeRun.concurrencyGroup !== undefined) {
            needPump = true;
          } else {
            launchNode(row, eff.nodeRun);
          }
          break;
        }
        case "stop_node": {
          const stoppedRun = prevState?.active[eff.nodeRunId];
          if (row !== undefined && stoppedRun !== undefined && stoppedRun.executor !== undefined) {
            const exec = executors[stoppedRun.executor];
            if (exec?.onAbort) {
              await exec.onAbort(makeExecContext(row, stoppedRun), eff.reason).catch(() => undefined);
            }
          }
          const slot = eff.slot ?? stoppedRun?.slot;
          if (slot !== undefined) {
            const thread = q.thread.get(reviewId, slot);
            if (thread !== undefined && thread.node_run_id === eff.nodeRunId) {
              q.setThreadNodeRun.run(null, reviewId, slot);
              await deps.bb.sdk.threads.stop({ threadId: thread.thread_id }).catch(() => undefined);
            }
          }
          needPump = true;
          break;
        }
        case "schedule_timer": {
          scheduleTimer(reviewId, eff.nodeRunId, eff.wakeAt);
          break;
        }
        case "cancel_timer": {
          cancelTimer(eff.nodeRunId);
          break;
        }
        case "notify": {
          if (row !== undefined) await letYouKnow(row, eff.slot, eff.event, eff.why);
          break;
        }
        case "ci_ping": {
          if (row !== undefined) await ciPing(row, eff.key, eff.why);
          break;
        }
        case "post_babysit_comment": {
          if (row !== undefined) await postBabysitComment(row, eff.headline, eff.detail, eff.lines);
          break;
        }
        case "slack_babysit": {
          void deps.slackReply(reviewId, babysitReply(eff.headline, eff.detail), "babysit");
          break;
        }
        case "remove_pipeline": {
          q.deleteRun.run(reviewId);
          break;
        }
        case "publish_board": {
          shouldPublish = true;
          break;
        }
      }
    }

    if (shouldPublish) deps.publish(reviewId, "board");
    if (needPump) pumpConcurrency();
  }

  // Per-review serialized queue so concurrent events on the same PR never race.
  const reviewLocks = new Map<string, Promise<void>>();
  function serialize<T>(reviewId: string, fn: () => Promise<T>): Promise<T> {
    const prev = reviewLocks.get(reviewId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    reviewLocks.set(reviewId, tail);
    void tail.finally(() => {
      if (reviewLocks.get(reviewId) === tail) reviewLocks.delete(reviewId);
    });
    return next;
  }

  async function dispatchForReview(reviewId: string, event: FactoryEvent, asyncSnapshot = false): Promise<FactoryRunState | null> {
    return serialize(reviewId, async () => {
      const row = deps.getReview(reviewId);
      const prev = store.getState(reviewId);
      if (row === undefined || prev === null) return null;
      const pr = asyncSnapshot ? await buildTickSnapshot(row, prev) : buildFastSnapshot(row, prev);
      const { state, effects } = dispatch(workflows, prev, event, pr, s.config, Date.now());
      const removed = effects.some((e) => e.type === "remove_pipeline");
      if (!removed) store.saveState(state);
      await executeEffects(reviewId, prev, effects);
      return removed ? null : state;
    });
  }

  // -- Takeover & Learn -------------------------------------------------------

  function isOwnThread(reviewId: string, threadId?: string): boolean {
    return threadId !== undefined && threadId !== "" && q.threadByThreadId.get(threadId)?.review_id === reviewId;
  }

  async function takeOver(row: ReviewRow, by: "you" | "worktree", note: string, callerThreadId?: string): Promise<string> {
    if (isOwnThread(row.id, callerThreadId)) {
      return `Ignored: this thread is a Review Desk factory agent for ${prLabel(row)}; carry on without holding the PR.`;
    }
    const prev = store.getState(row.id);
    if (prev === null) throw new Error(`${prLabel(row)} is not in the factory`);
    const already = prev.taken !== null;
    await dispatchForReview(row.id, { type: "hold", by, note });
    if (already) return `you already have ${prLabel(row)}`;
    takeover.clearCleanSince(row.id);
    const next = store.getState(row.id);
    const interrupted = next?.taken?.interrupted ?? null;
    if (interrupted !== null) await takeover.notYours(row);
    const left = (await takeover.worktreeNow(row)) ?? { text: "" };
    telemetry.emit({
      type: "takeover",
      reviewId: row.id,
      pr: prLabel(row),
      by,
      stage: prev.currentNode,
      stoppedRun: interrupted ? `${interrupted.nodeId}:${String(interrupted.params.trigger ?? "")}` : null,
    });
    return [
      `The factory is off ${prLabel(row)} until it is handed back.`,
      interrupted ? `It stopped its ${interrupted.nodeId === "ci_sync" || interrupted.nodeId === "loop_sync" ? "merge of the base" : "agent"} mid-run (${interrupted.nodeId}).` : "",
      left.text === "" ? "" : `${left.text}.`,
    ]
      .filter((x) => x !== "")
      .join(" ");
  }

  async function handBack(row: ReviewRow, why: string, callerThreadId?: string): Promise<string> {
    if (isOwnThread(row.id, callerThreadId)) {
      return `Ignored: this thread is a Review Desk factory agent for ${prLabel(row)}; do not release the PR from inside a factory job.`;
    }
    const prev = store.getState(row.id);
    if (prev === null || prev.taken === null) return `the factory already has ${prLabel(row)}`;
    const wt = await takeover.worktreeNow(row);
    if (wt !== null && !wt.gone) takeover.recordHandBackSignature(row.id, wt.signature);
    takeover.clearCleanSince(row.id);
    telemetry.emit({ type: "handback", reviewId: row.id, pr: prLabel(row), by: prev.taken.by, why, heldMs: Date.now() - prev.taken.at });
    await deps.syncReview(row.id).catch((cause: unknown) => deps.bb.log.warn(`sync of ${prLabel(row)} on hand-back: ${deps.errorMessage(cause)}`));
    const fresh = deps.requireReview(row.id);
    const last = q.lastRound.get(row.id);
    const headMoved = last !== undefined && last.head_sha !== fresh.head_sha;
    await dispatchForReview(row.id, { type: "release", headMoved }, true);
    return `The factory has ${prLabel(row)} again.`;
  }

  const takeover = createTakeoverWatcher({
    deps,
    store,
    getTarget: (id) => branchTargets.get(id),
    deleteTarget: (id) => branchTargets.delete(id),
    allTargets: () => [...branchTargets.entries()],
    ensureBranchWorktree,
    isMine,
    takeOver,
    handBack,
  });

  const learn = createLearnRunner({
    deps,
    store,
    telemetry,
    isMine,
    viewerLogin,
    toFixRun,
    stillWorking,
  });

  // -- Waiting-on-the-author PR description sync ------------------------------

  const needsYouOn = s.needsYouInDescription && s.config.authorPipeline;
  const needsYouTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const needsYouWritten = new Map<string, { block: string | null; at: number }>();

  function computeNeedsYou(row: ReviewRow, st: FactoryRunState): { why: string | null; items: NeedsYouItem[] } {
    const threads = deps.cachedThreads(row);
    const threadOf = new Map<string, GhThread>();
    for (const t of threads) for (const c of t.comments) if (c.url !== null) threadOf.set(c.url, t);
    const finished = q.fixRuns.all(row.id).filter((r) => r.status !== "running");
    const runs = finished
      .slice(Math.max(0, finished.map((r) => r.trigger).lastIndexOf("human")))
      .map((r) => deps.parseJson<FixRunView["items"]>(r.items_json, []));
    const latest = new Map<string, { verdict: string; reason: string }>();
    for (const run of runs)
      for (const i of run) {
        const t = threadOf.get(i.url);
        if (t !== undefined) latest.set(t.id, { verdict: i.verdict, reason: i.reason });
      }
    const items: NeedsYouItem[] = [];
    for (const t of threads) {
      const said = latest.get(t.id);
      const first = t.comments[0];
      if (said === undefined || first === undefined) continue;
      const lines = first.body
        .split("\n")
        .map((l) => l.replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, "").trim())
        .filter((l) => l !== "");
      const firstLine = lines[0] ?? "";
      const finding = FACTORY_THREAD.test(firstLine) ? /^\*\*\[(\w+)\] (.+?)\*\*/.exec(firstLine) : null;
      const bot = deps.isBot(first.author);
      const asked = said.verdict === "ASK" && (!t.isResolved || bot || finding?.[1] === "NIT");
      if (!asked && !(bot && !t.isResolved)) continue;
      const bold = lines.slice(0, 6).map((l) => /^\*\*(.+?)\*\*/.exec(l)?.[1]).find((l) => l !== undefined);
      items.push({
        kind: said.verdict === "ASK" ? "question" : "thread",
        title: finding !== null ? `${finding[1]}: ${finding[2]}` : `${first.author}: ${bold ?? firstLine}`,
        url: first.url ?? "",
        note: said.verdict === "ASK" ? said.reason : `still open after the author's agent answered: ${said.reason}`,
      });
    }
    // CI the factory could not even look at (its job could not start) is about this machine: no item for it.
    if (st.ci.head === row.head_sha && st.ci.outcome === "needs_human" && !isLocalReason(st.ci.note)) {
      items.push({ kind: "ci", title: "CI", url: `${row.url}/checks`, note: st.ci.note || "still failing, and the factory cannot fix it" });
    }
    const why =
      st.currentNode !== "needs_you" || st.needsYou === null || isLocalReason(st.needsYou)
        ? null
        : st.needsYou.startsWith("the agent stopped:")
          ? "the author's agent stopped before it finished"
          : st.needsYou;
    return { why, items };
  }

  async function syncNeedsYou(reviewId: string): Promise<void> {
    const row = deps.getReview(reviewId);
    if (row === undefined || !isMine(row)) return;
    const st = store.getState(reviewId);
    if (row.state === "OPEN" && st !== null && !deps.hasCachedThreads(reviewId)) return;
    const want = row.state === "OPEN" && st !== null ? needsYouBlock({ ...computeNeedsYou(row, st), head: row.head_sha }) : null;
    const wrote = needsYouWritten.get(reviewId);
    const have = wrote !== undefined && Date.now() - wrote.at < 20 * 60_000 ? wrote.block : needsYouIn((row.body ?? "").replace(/\r\n/g, "\n"));
    if (have === want) return;
    needsYouWritten.set(reviewId, { block: want, at: Date.now() });
    const done = (await deps.host.call("gh_pr_needs_you", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number, block: want }, hostOpts(row))) as { changed: boolean };
    if (done.changed) deps.bb.log.info(`${prLabel(row)}: the waiting-on-the-author section ${want === null ? "was removed" : "was updated"}`);
  }

  function needsYouSoon(reviewId: string): void {
    if (!needsYouOn || needsYouTimers.has(reviewId)) return;
    needsYouTimers.set(
      reviewId,
      setTimeout(() => {
        needsYouTimers.delete(reviewId);
        void syncNeedsYou(reviewId).catch((cause: unknown) => deps.bb.log.warn(`waiting-on-the-author of ${reviewId}: ${deps.errorMessage(cause)}`));
      }, 30_000),
    );
  }

  async function dropNeedsYou(row: ReviewRow): Promise<void> {
    if (!isMine(row) || needsYouIn((row.body ?? "").replace(/\r\n/g, "\n")) === null) return;
    await deps.host.call("gh_pr_needs_you", { host: ghHostOf(row.url), owner: row.owner, repo: row.repo, number: row.number, block: null }, hostOpts(row));
  }

  if (!needsYouOn) {
    setTimeout(() => {
      for (const row of deps.allReviews()) void dropNeedsYou(row).catch(() => undefined);
    }, 60_000);
  }

  // -- Thread completion handler (ONE unified router for all graph nodes!) ----

  function handleThreadDone(threadId: string, text: string | null, error: string | null): boolean {
    const slotRow = q.threadByThreadId.get(threadId);
    if (slotRow !== undefined) {
      const nodeRunId = slotRow.node_run_id;
      const st = store.getState(slotRow.review_id);
      const run = nodeRunId === null ? undefined : st?.active[nodeRunId];
      const executor = run?.executor === undefined ? undefined : executors[run.executor];
      if (nodeRunId !== null && executor !== undefined) {
        if (stillWorking(threadId, nodeRunId, executor.fence, text, error, () => q.thread.get(slotRow.review_id, slotRow.slot)?.node_run_id)) {
          return true;
        }
      }
      q.setThreadNodeRun.run(null, slotRow.review_id, slotRow.slot);
      if (nodeRunId === null || run === undefined || executor === undefined) {
        pumpConcurrency();
        return true;
      }
      const row = deps.getReview(slotRow.review_id);
      if (row === undefined) return true;
      void (async () => {
        try {
          const output = await executor.complete(makeExecContext(row, run), text, error);
          // Refresh threads before review/perf/fix completes so convergence_gate sees latest bot/human threads.
          if (run.nodeId === "review" || run.nodeId === "perf" || run.nodeId === "fix_publish" || run.nodeId === "fix_work") {
            await deps.refreshThreads(row).catch(() => undefined);
          }
          await dispatchForReview(row.id, { type: "node_completed", nodeRunId, output });
        } catch (cause) {
          await dispatchForReview(row.id, { type: "node_failed", nodeRunId, error: deps.errorMessage(cause) });
        }
        pumpConcurrency();
      })();
      return true;
    }
    return learn.handleThreadDone(threadId, text, error);
  }

  // -- Reload recovery (generic over any graph node via NodeDef.onReload) -----

  void (async () => {
    const working = async (threadId: string) => {
      try {
        const t = await deps.bb.sdk.threads.get({ threadId });
        return t.status !== "idle" && t.archivedAt === null && t.deletedAt === null;
      } catch {
        return false;
      }
    };
    for (const st of store.allStates()) {
      const row = deps.getReview(st.reviewId);
      if (row === undefined || row.state !== "OPEN") continue;
      for (const run of Object.values(st.active)) {
        if (run.status === "waiting" && run.wakeAt != null) {
          scheduleTimer(st.reviewId, run.id, run.wakeAt);
          continue;
        }
        if (run.status === "running") {
          const slot = run.slot ?? run.nodeId;
          const th = q.thread.get(st.reviewId, slot);
          if (th?.node_run_id === run.id && (await working(th.thread_id))) continue;
          q.setThreadNodeRun.run(null, st.reviewId, slot);
          await dispatchForReview(st.reviewId, { type: "reload_lost", nodeRunId: run.id, reason: "its thread stopped before it replied (plugin reload?)" });
        }
      }
    }
    pumpConcurrency();
  })();

  setTimeout(() => {
    for (const r of deps.allReviews()) if (store.getState(r.id) !== null) tidySoon(r.id);
  }, 15_000);

  // -- Public controller API for server.ts ------------------------------------

  function autoStage(row: ReviewRow): BoardStage | null {
    const st = store.getState(row.id);
    return projectColumn(workflows, st, { state: row.state, mine: isMine(row), githubStage: deps.githubStage(row), headSha: row.head_sha });
  }

  /** What the card says: the stop, the running jobs, and the questions, the last from the list the PR description's section is written from. */
  function cardFacts(row: ReviewRow, st: FactoryRunState): CardFacts {
    const mine = isMine(row);
    return projectCard(workflows, st, { state: row.state, mine, githubStage: deps.githubStage(row), headSha: row.head_sha }, mine ? computeNeedsYou(row, st).items : []);
  }

  function factorySummary(row: ReviewRow) {
    const st = store.getState(row.id);
    if (st === null) return null;
    const rounds = q.rounds.all(row.id);
    const last = rounds.at(-1);

    const graceWait = Object.values(st.active).find((r) => r.status === "waiting" && r.params.waitKind === "grace");
    const botWait = Object.values(st.active).find((r) => r.status === "waiting" && r.params.waitKind === "bot_settle");

    return {
      round: last?.round ?? 0,
      roundsPosted: rounds.filter((r) => r.status === "posted").length,
      roundStatus: last?.status ?? null,
      openFindings: q.findings.all(row.id).filter((f) => f.status === "open" && isHighValue(f.severity)).length,
      reviewUrl: rounds.filter((r) => r.review_url !== null).at(-1)?.review_url ?? null,
      ...cardFacts(row, st),
      babysit: st.ci.head === row.head_sha ? st.ci.outcome : null,
      ci: st.ci.note === "" ? null : { cause: st.ci.cause, fixedBy: st.ci.fixedBy, note: st.ci.note },
      holdUntil: botWait?.wakeAt ?? null,
      taken: st.taken === null ? null : { at: st.taken.at, by: st.taken.by, note: st.taken.note },
      babysitOnly: isBabysitOnly(st),
      startsAt: graceWait?.wakeAt ?? null,
      reviewedHead: st.reviewedHead,
      error: last?.status === "failed" ? last.error : null,
    };
  }

  async function ensureRun(row: ReviewRow, opts: { force?: boolean; entry?: string; params?: Record<string, unknown> } = {}): Promise<FactoryRunState> {
    const existing = store.getState(row.id);
    if (existing !== null) return existing;
    const wfId = defaultWorkflowId(isMine(row));
    const pr = buildFastSnapshot(row, null);
    const { state, effects } = createRunState(workflows, wfId, pr, s.config, Date.now(), opts);
    store.saveState(state);
    await executeEffects(row.id, null, effects);
    return state;
  }

  function openPr(row: ReviewRow): void {
    if (!s.autoAiReview || row.state !== "OPEN") return;
    void ensureRun(row).catch((cause: unknown) => deps.bb.log.warn(`factory open ${prLabel(row)}: ${deps.errorMessage(cause)}`));
  }

  function start(row: ReviewRow, force = false): void {
    void serialize(row.id, async () => {
      const existing = store.getState(row.id);
      if (existing === null) {
        const wfId = defaultWorkflowId(isMine(row));
        const pr = buildFastSnapshot(row, null);
        const { state, effects } = createRunState(workflows, wfId, pr, s.config, Date.now(), { force });
        store.saveState(state);
        await executeEffects(row.id, null, effects);
        return;
      }
      if (force) {
        const pr = buildFastSnapshot(row, existing);
        const { state, effects } = dispatch(workflows, existing, { type: "manual_node", nodeId: "review_gate", params: { force: true } }, pr, s.config, Date.now());
        store.saveState(state);
        await executeEffects(row.id, existing, effects);
      } else {
        const pr = await buildTickSnapshot(row, existing);
        const { state, effects } = dispatch(workflows, existing, { type: "tick" }, pr, s.config, Date.now());
        store.saveState(state);
        await executeEffects(row.id, existing, effects);
      }
    }).catch((cause: unknown) => deps.bb.log.warn(`factory start ${prLabel(row)}: ${deps.errorMessage(cause)}`));
  }

  function stop(reviewId: string): void {
    const prev = store.getState(reviewId);
    if (prev !== null) {
      for (const run of Object.values(prev.active)) cancelTimer(run.id);
    }
    q.deleteRun.run(reviewId);
    deps.publish(reviewId, "board");
  }

  function moveCard(row: ReviewRow, to: BoardStage): boolean {
    const existing = store.getState(row.id);
    if (to === "unreviewed" && existing === null) return false;
    const busyBg = existing !== null && Object.values(existing.active).some((r) => r.background && (r.nodeId === "ci_sync" || r.nodeId.startsWith("ci_fix_")));
    if (to === "fixing" && busyBg) {
      const sync = Object.values(existing!.active).some((r) => r.nodeId === "ci_sync");
      throw new Error(`an agent is ${sync ? `merging ${row.base_ref} into` : "fixing CI on"} ${prLabel(row)}; move the card when it has finished`);
    }
    deps.deleteBoardStage(row.id);
    if (existing === null) {
      if (to === "unreviewed") return true;
      const wfId = defaultWorkflowId(isMine(row));
      const pr = buildFastSnapshot(row, null);
      const { state: init } = createRunState(workflows, wfId, pr, s.config, Date.now(), { entry: "review_idle" });
      const { state, effects } = dispatch(workflows, init, { type: "card_moved", to }, pr, s.config, Date.now());
      if (!effects.some((e) => e.type === "remove_pipeline")) store.saveState(state);
      void executeEffects(row.id, init, effects);
      return true;
    }
    const pr = buildFastSnapshot(row, existing);
    const { state, effects } = dispatch(workflows, existing, { type: "card_moved", to }, pr, s.config, Date.now());
    if (!effects.some((e) => e.type === "remove_pipeline")) store.saveState(state);
    void executeEffects(row.id, existing, effects);
    return true;
  }

  async function advance(reviewId: string, force = false): Promise<void> {
    if (store.getState(reviewId) === null) return;
    await dispatchForReview(reviewId, { type: "tick", force }, true);
  }

  async function onHeadMoved(row: ReviewRow): Promise<void> {
    if (store.getState(row.id) === null) return;
    await dispatchForReview(row.id, { type: "head_moved", headSha: row.head_sha, baseSha: row.base_sha }, false);
  }

  async function startManualFix(row: ReviewRow, kind: "fix" | "deslop"): Promise<void> {
    const refusal = manualFixRefusal({ mine: isMine(row) });
    if (refusal !== null) throw new Error(refusal);
    if (store.getState(row.id) === null) await ensureRun(row, { entry: "babysit" });
    await dispatchForReview(row.id, { type: "manual_node", nodeId: "fix_work", params: { kind, trigger: "manual" }, resetLoop: true });
  }

  function onViewerSubmittedReview(row: ReviewRow, event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES"): void {
    const st = store.getState(row.id);
    if (st === null || event === "APPROVE") return;
    if (isMine(row) && (st.currentNode === "needs_you" || st.currentNode === "babysit")) {
      void dispatchForReview(row.id, { type: "manual_node", nodeId: "fix_work", params: { kind: "fix", trigger: "human" } });
    } else if (!isMine(row) && st.currentNode === "human_review") {
      void dispatchForReview(row.id, { type: "card_moved", to: "changes_requested" });
    }
  }

  function onMerged(row: ReviewRow): void {
    if (store.getState(row.id) === null) return;
    void learn.startLearn(row).catch((cause: unknown) => deps.bb.log.warn(`learn on ${prLabel(row)}: ${deps.errorMessage(cause)}`));
    void dropNeedsYou(row).catch((cause: unknown) => deps.bb.log.warn(`waiting-on-the-author of ${prLabel(row)}: ${deps.errorMessage(cause)}`));
  }

  async function prThreads() {
    const out: {
      reviewId: string;
      owner: string;
      repo: string;
      number: number;
      title: string;
      mine: boolean;
      stage: BoardStage | null;
      needsYou: string | null;
      threads: { id: string; kind: string; label: string; status: string; unread: boolean; updatedAt: number }[];
    }[] = [];
    const slotLabels: Record<string, string> = {
      reviewer: "AI review",
      "reviewer:fresh": "AI review (fresh pass)",
      fixer: "Author's agent",
      checker: "Check",
      babysitter: "CI babysit",
    };
    for (const row of deps.allReviews()) {
      const st = store.getState(row.id);
      if (row.state !== "OPEN" || st === null) continue;
      const entries: { kind: string; label: string; id: string }[] = [];
      const anchor = prAnchor(row);
      if (anchor !== null) entries.push({ kind: "pr", label: "PR", id: anchor });
      for (const th of q.threadsForReview.all(row.id)) {
        entries.push({ kind: th.slot, label: slotLabels[th.slot] ?? th.slot, id: th.thread_id });
      }
      const threads: { id: string; kind: string; label: string; status: string; unread: boolean; updatedAt: number }[] = [];
      for (const e of entries) {
        const t = await deps.bb.sdk.threads.get({ threadId: e.id }).catch(() => null);
        if (t === null || t.archivedAt !== null || t.deletedAt !== null) continue;
        threads.push({ id: e.id, kind: e.kind, label: e.label, status: t.status, unread: t.latestAttentionAt > (t.lastReadAt ?? 0), updatedAt: t.updatedAt });
      }
      if (threads.length === 0) continue;
      const card = deps.summarizeCard(row);
      out.push({ reviewId: row.id, owner: row.owner, repo: row.repo, number: row.number, title: row.title, mine: isMine(row), stage: card.stage, needsYou: cardFacts(row, st).needsYou, threads });
    }
    return out;
  }

  function showSummary(row: ReviewRow) {
    const st = store.getState(row.id);
    const rounds = q.rounds.all(row.id);
    const findings = q.findings.all(row.id);
    const runs = q.fixRuns.all(row.id);
    const card = deps.summarizeCard(row);
    const activeNodes = st === null ? [] : Object.values(st.active).map((a) => `${a.nodeId}[${a.status}]`);
    const facts = st === null ? null : cardFacts(row, st);
    const lines = [
      `${row.owner}/${row.repo}#${row.number} is in ${card.stage === null ? "merged or closed" : BOARD_STAGE_LABEL[card.stage]}${st ? ` (workflow: ${st.workflowId}, node: ${st.currentNode}${activeNodes.length > 0 ? `, active: ${activeNodes.join(", ")}` : ""})` : ""}${facts?.needsYou ? `; needs you: ${facts.needsYou}` : ""}${facts !== null && facts.questions.length > 0 ? `; ${facts.questions.length} question${facts.questions.length === 1 ? "" : "s"} for you` : ""}${st?.taken ? `; you have it since ${new Date(st.taken.at).toISOString()} (${st.taken.note})` : ""}`,
      ...rounds.map(
        (r) =>
          `  round ${r.round} (${r.kind === "full" ? "full" : "delta"}${r.perf === null ? "" : `, perf ${r.perf}`}) ${r.status} at ${r.head_sha.slice(0, 10)}${r.high_value === null ? "" : `, ${r.high_value} above nit`}${r.review_url ? ` ${r.review_url}` : ""}${r.error ? ` (${r.error})` : ""}`,
      ),
      ...findings.map((f) => `    [${f.status}] r${f.round} ${f.severity} ${f.path}:${f.line} ${f.title}`),
      ...runs.map(
        (r) =>
          `  ${r.kind} run ${r.run} (${r.trigger}) ${r.status}${r.status === "running" && r.phase ? ` [${r.phase}]` : ""}${r.checks > 0 ? `, checked ${r.checks}x` : ""}${r.head_after ? ` -> ${r.head_after.slice(0, 10)}` : ""}${r.error ? `: ${r.error}` : ""}${r.summary ? `\n    ${r.summary}` : ""}`,
      ),
    ];
    return { state: st, rounds, findings, runs, text: lines.join("\n") };
  }

  function removeReview(reviewId: string): void {
    const prev = store.getState(reviewId);
    if (prev !== null) for (const run of Object.values(prev.active)) cancelTimer(run.id);
    store.removeReview(reviewId);
    branchTargets.delete(reviewId);
  }

  function clearEnvironments(reviewId: string): void {
    q.clearThreadEnvironments.run(reviewId);
    // The branch worktree was resolved against the checkout or the worktrees dir that just changed: the next job resolves it again.
    branchTargets.delete(reviewId);
  }

  function dispose(): void {
    takeover.dispose();
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    for (const t of tidyTimers.values()) clearTimeout(t);
    tidyTimers.clear();
    for (const t of needsYouTimers.values()) clearTimeout(t);
    needsYouTimers.clear();
  }

  return {
    store,
    telemetry,
    isMine,
    autoStage,
    factorySummary,
    hasRun: (reviewId: string) => store.getState(reviewId) !== null,
    getState: (reviewId: string) => store.getState(reviewId),
    fixRuns: (reviewId: string) => q.fixRuns.all(reviewId).map(toFixRun),
    openPr,
    start,
    stop,
    moveCard,
    advance,
    onHeadMoved,
    startManualFix,
    onViewerSubmittedReview,
    onMerged,
    hold: takeOver,
    release: handBack,
    handleThreadDone,
    ping,
    resolveFindingThreads,
    postDeslopReport,
    startLearn: (row: ReviewRow, force = false) => learn.startLearn(row, force),
    getLearnJob: (reviewId: string) => q.learnJob.get(reviewId) ?? null,
    stageSkills,
    needsYouPreview: (row: ReviewRow) => {
      const st = store.getState(row.id);
      const block = st === null || !isMine(row) ? null : needsYouBlock({ ...computeNeedsYou(row, st), head: row.head_sha });
      return { block, inDescription: needsYouIn(row.body ?? "") !== null };
    },
    needsYouSoon,
    dropNeedsYou,
    tidySoon,
    prThreads,
    prAgentThread,
    ensureBranchWorktree,
    getBranchTarget: (reviewId: string) => branchTargets.get(reviewId),
    showSummary,
    removeReview,
    clearEnvironments,
    dispose,
  };
}

export type FactoryController = ReturnType<typeof createFactory>;
