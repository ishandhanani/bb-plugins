// Worktree watcher & takeover detector. Observes the user's branch worktree and
// emits Hold / Release calls into the factory runner without mutating graph state directly.
import type { FactoryStore } from "./store.ts";
import type { BranchTarget, FactoryHostDeps, ReviewRow } from "./types.ts";

export interface WorktreeNow {
  gone: boolean;
  text: string;
  clean: boolean;
  dirty: boolean;
  unpushed: number;
  yours: boolean;
  signature: string;
}

export function createTakeoverWatcher(opts: {
  deps: FactoryHostDeps;
  store: FactoryStore;
  getTarget: (reviewId: string) => BranchTarget | undefined;
  deleteTarget: (reviewId: string) => void;
  allTargets: () => [string, BranchTarget][];
  ensureBranchWorktree: (row: ReviewRow) => Promise<BranchTarget>;
  isMine: (row: ReviewRow) => boolean;
  takeOver: (row: ReviewRow, by: "you" | "worktree", note: string) => Promise<string>;
  handBack: (row: ReviewRow, why: string) => Promise<string>;
}) {
  const { deps, store } = opts;
  const { q } = store;
  const prLabel = (row: ReviewRow) => `${row.owner}/${row.repo}#${row.number}`;
  const cleanSince = new Map<string, number>();

  const handedBackAt = {
    get: (reviewId: string) => deps.getSlackKv(`factory:handed-back:${reviewId}`),
    set: (reviewId: string, signature: string) => deps.setSlackKv(`factory:handed-back:${reviewId}`, signature),
  };

  async function worktreeNow(row: ReviewRow): Promise<WorktreeNow | null> {
    const target = opts.getTarget(row.id);
    if (target === undefined) return null;
    try {
      const state = (await deps.host.call(
        "worktree_state",
        { worktree: target.worktree, pushed: row.head_sha, base: `${target.baseRemote}/${row.base_ref}` },
        { hostId: row.host_id },
      )) as { exists: boolean; branch: string; head: string; status: string; dirty: boolean; unpushed: number; rebased: boolean };
      if (!state.exists || (state.branch !== row.head_ref && !state.branch.endsWith(`/${row.head_ref}`))) {
        opts.deleteTarget(row.id);
        return { gone: true, text: `${target.worktree} is gone or on another branch`, clean: true, dirty: false, unpushed: 0, yours: false, signature: "" };
      }
      const factoryHeads = q.fixRuns.all(row.id).map((r) => r.head_after).filter((h): h is string => h !== null && h.length >= 7);
      const ahead = state.unpushed > 0 || state.rebased;
      const ownCommits = ahead && factoryHeads.some((h) => state.head.startsWith(h) || h.startsWith(state.head));
      const signature = `${state.head}:${state.status}`;
      const known = handedBackAt.get(row.id) === signature;
      const parts = [
        state.unpushed > 0 ? `${state.unpushed} unpushed commit${state.unpushed === 1 ? "" : "s"}${ownCommits ? " the factory's agent left" : ""}` : "",
        state.rebased ? `a rebase that is not pushed${ownCommits && state.unpushed === 0 ? ", by the factory's agent" : ""}` : "",
        state.dirty ? "uncommitted changes" : "",
      ].filter((x) => x !== "");
      const clean = !state.dirty && !ahead;
      return {
        gone: false,
        text: clean ? `${target.worktree} is clean at ${state.head.slice(0, 10)}` : `${target.worktree} has ${parts.join(" and ")}`,
        clean,
        dirty: state.dirty,
        unpushed: state.unpushed,
        yours: !known && (state.dirty || (ahead && !ownCommits)),
        signature,
      };
    } catch (cause) {
      deps.bb.log.warn(`worktree of ${prLabel(row)}: ${deps.errorMessage(cause)}`);
      return null;
    }
  }

  async function notYours(row: ReviewRow): Promise<void> {
    const target = opts.getTarget(row.id);
    if (target === undefined) return;
    try {
      const state = (await deps.host.call(
        "worktree_state",
        { worktree: target.worktree, pushed: row.head_sha, base: `${target.baseRemote}/${row.base_ref}` },
        { hostId: row.host_id },
      )) as { exists: boolean; head: string; status: string };
      if (state.exists) handedBackAt.set(row.id, `${state.head}:${state.status}`);
    } catch {
      // The next look decides.
    }
  }

  function clearCleanSince(reviewId: string): void {
    cleanSince.delete(reviewId);
  }

  function recordHandBackSignature(reviewId: string, signature: string): void {
    handedBackAt.set(reviewId, signature);
  }

  async function worktreeTick(row: ReviewRow): Promise<boolean> {
    const taken = () => store.getState(row.id)?.taken != null;
    const st = store.getState(row.id);
    if (st === null || row.state !== "OPEN") return false;
    if (st.taken !== null && st.taken.by === "you") return true;
    // Any active agent running on this PR may be touching the worktree.
    const busy = Object.values(st.active).some((r) => r.status === "running" || r.status === "queued");
    if (busy) return taken();

    let state = await worktreeNow(row);
    if (state === null) return taken();
    if (st.taken === null) {
      if (!state.yours) return taken();
      if (!state.dirty) {
        await deps.syncReview(row.id).catch(() => undefined);
        state = await worktreeNow(deps.requireReview(row.id));
        if (state === null || !state.yours) return taken();
      }
      const latest = store.getState(row.id);
      if (latest === null || latest.taken !== null || Object.values(latest.active).some((r) => r.status === "running")) return taken();
      deps.bb.log.info(await opts.takeOver(row, "worktree", `there is work in its worktree the factory did not do: ${state.text}`));
      return true;
    }

    if (!state.gone && !state.clean && !state.dirty) {
      await deps.syncReview(row.id).catch(() => undefined);
      state = (await worktreeNow(deps.requireReview(row.id))) ?? state;
    }
    if (!taken()) return false;
    if (state.gone) {
      deps.bb.log.info(await opts.handBack(row, "its worktree is gone or on another branch"));
      return false;
    }
    if (state.yours) {
      cleanSince.delete(row.id);
      const note = `${state.text}; it is handed back once that is pushed`;
      const cur = store.getState(row.id);
      if (cur !== null && cur.taken !== null && cur.taken.note !== note) {
        cur.taken = { ...cur.taken, note };
        cur.updatedAt = Date.now();
        store.saveState(cur);
        deps.publish(row.id, "board");
      }
      return true;
    }
    const since = cleanSince.get(row.id) ?? Date.now();
    cleanSince.set(row.id, since);
    if (Date.now() - since < Math.max(0, deps.settings.takeoverIdleMinutes) * 60_000) return true;
    deps.bb.log.info(await opts.handBack(row, `nothing of yours has been left unpushed in its worktree for ${deps.settings.takeoverIdleMinutes} minutes`));
    return false;
  }

  const timer = setInterval(() => {
    void (async () => {
      for (const st of store.allStates()) {
        if (st.taken === null || st.taken.by === "you") continue;
        const row = deps.getReview(st.reviewId);
        if (row !== undefined && row.state === "OPEN" && opts.getTarget(row.id) === undefined) {
          await opts.ensureBranchWorktree(row).catch(() => undefined);
        }
      }
      for (const [reviewId, target] of opts.allTargets()) {
        if (target.worktree.endsWith("__branch")) continue;
        const row = deps.getReview(reviewId);
        if (row === undefined || row.state !== "OPEN" || store.getState(reviewId) === null) continue;
        await worktreeTick(row).catch((cause: unknown) => deps.bb.log.warn(`watching the worktree of ${prLabel(row)}: ${deps.errorMessage(cause)}`));
      }
    })();
  }, 2 * 60_000);

  function dispose(): void {
    clearInterval(timer);
  }

  return { worktreeNow, notYours, worktreeTick, clearCleanSince, recordHandBackSignature, dispose };
}
