// Pure Review Graph transition engine: deterministic, side-effect-free state
// transitions for nodes, forks, joins, waits, decisions, takeover, and board
// column projection. Zero DB, BB SDK, or network dependencies.
import type { BoardStage, CardFacts, CardJob } from "../board-spec.ts";
import type { NeedsYouItem } from "../needs-you.ts";
import {
  EMPTY_CI_STATE,
  type ActiveNodeRun,
  type BranchOutcome,
  type EdgeResult,
  type EvalContext,
  type FactoryConfig,
  type FactoryEffect,
  type FactoryEvent,
  type FactoryRunState,
  type NodeDef,
  type NodeSideEffect,
  type PrSnapshot,
  type StateMutation,
  type WorkflowDef,
} from "./graph.ts";

const MAX_SYNC_HOPS = 24;

function cloneState(s: FactoryRunState): FactoryRunState {
  return {
    ...s,
    active: Object.fromEntries(Object.entries(s.active).map(([k, v]) => [k, { ...v, params: { ...v.params } }])),
    forks: Object.fromEntries(
      Object.entries(s.forks).map(([k, v]) => [k, { ...v, expected: [...v.expected], results: { ...v.results } }]),
    ),
    counters: { ...s.counters },
    flags: { ...s.flags },
    factoryHeads: [...s.factoryHeads],
    taken: s.taken === null ? null : { ...s.taken, interrupted: s.taken.interrupted ? { ...s.taken.interrupted, params: { ...s.taken.interrupted.params } } : null },
    ci: { ...s.ci, fixedBy: [...s.ci.fixedBy], pinged: [...s.ci.pinged], expectedNames: [...s.ci.expectedNames] },
  };
}

function nextId(state: FactoryRunState, prefix: string): string {
  state.seq += 1;
  return `${prefix}_${state.seq}`;
}

function applyMutations(state: FactoryRunState, mutations: StateMutation[] | undefined): void {
  if (mutations === undefined) return;
  for (const mut of mutations) {
    switch (mut.op) {
      case "set_reviewed_head":
        state.reviewedHead = mut.sha;
        break;
      case "set_head_seen":
        state.headSeenAt = mut.at;
        break;
      case "set_needs_you":
        state.needsYou = mut.reason;
        break;
      case "set_counter":
        state.counters[mut.name] = mut.value;
        break;
      case "inc_counter":
        state.counters[mut.name] = (state.counters[mut.name] ?? 0) + (mut.by ?? 1);
        break;
      case "set_flag":
        state.flags[mut.name] = mut.value;
        break;
      case "record_factory_head":
        if (mut.sha !== "" && !state.factoryHeads.includes(mut.sha)) {
          state.factoryHeads.push(mut.sha);
          if (state.factoryHeads.length > 40) state.factoryHeads.shift();
        }
        break;
      case "patch_ci":
        state.ci = { ...state.ci, ...mut.patch };
        break;
    }
  }
}

function pushSideEffects(effects: FactoryEffect[], list: NodeSideEffect[] | undefined): void {
  if (list === undefined) return;
  for (const eff of list) effects.push(eff);
}

/** True when `headSha` matches a SHA the factory itself recorded or pushed. */
export function isFactoryHead(state: FactoryRunState, pr: PrSnapshot): boolean {
  const same = (a: string, b: string) => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
  if (state.factoryHeads.some((h) => same(h, pr.headSha))) return true;
  return pr.headAppearedDuringFactoryRun;
}

/** True when the current head on your own PR was pushed by a person rather than the factory. */
export function isPersonPush(state: FactoryRunState, pr: PrSnapshot): boolean {
  return pr.mine && !isFactoryHead(state, pr);
}

function resolveNode(workflows: Record<string, WorkflowDef>, state: FactoryRunState, nodeId: string): NodeDef {
  const wf = workflows[state.workflowId];
  if (wf === undefined) throw new Error(`unknown workflow "${state.workflowId}"`);
  const node = wf.nodes[nodeId];
  if (node === undefined) throw new Error(`unknown node "${nodeId}" in workflow "${wf.id}"`);
  return node;
}

function stopActiveWhere(
  state: FactoryRunState,
  effects: FactoryEffect[],
  pred: (run: ActiveNodeRun) => boolean,
  reason: string,
): ActiveNodeRun[] {
  const stopped: ActiveNodeRun[] = [];
  for (const run of Object.values(state.active)) {
    if (!pred(run)) continue;
    stopped.push(run);
    delete state.active[run.id];
    if (run.status === "waiting") effects.push({ type: "cancel_timer", nodeRunId: run.id });
    else effects.push({ type: "stop_node", nodeRunId: run.id, slot: run.slot, reason });
    if (run.forkId !== undefined) delete state.forks[run.forkId];
  }
  return stopped;
}

function enterNode(
  workflows: Record<string, WorkflowDef>,
  state: FactoryRunState,
  pr: PrSnapshot,
  config: FactoryConfig,
  now: number,
  nodeId: string,
  params: Record<string, unknown>,
  effects: FactoryEffect[],
  opts: { forkId?: string; branchId?: string; background?: boolean; force?: boolean; hops?: number } = {},
): void {
  const hops = (opts.hops ?? 0) + 1;
  if (hops > MAX_SYNC_HOPS) throw new Error(`review graph exceeded ${MAX_SYNC_HOPS} synchronous transitions at "${nodeId}"`);
  const node = resolveNode(workflows, state, nodeId);
  const background = opts.background === true || ("background" in node && node.background === true);
  const evalParams = opts.force ? { ...params, force: true } : params;
  const ctx: EvalContext = { now, pr, config, state, params: evalParams };

  if (!background && opts.forkId === undefined && node.kind !== "decision") {
    if (state.currentNode !== node.id) {
      state.currentNode = node.id;
      state.enteredAt = now;
    }
  }

  switch (node.kind) {
    case "decision": {
      const result = node.decide(ctx);
      applyEdge(workflows, state, pr, config, now, result, effects, { ...opts, hops });
      return;
    }

    case "idle": {
      if (!background) {
        stopActiveWhere(state, effects, (r) => !r.background, `entered idle node ${node.id}`);
        state.currentNode = node.id;
        state.enteredAt = now;
        if (node.onEnter && state.taken === null) {
          const enterEdge = node.onEnter({ now, pr, config, state, params: evalParams });
          if (enterEdge !== null) applyEdge(workflows, state, pr, config, now, enterEdge, effects, { hops });
        }
      }
      return;
    }

    case "wait": {
      const wakeAt = opts.force ? null : node.until(ctx);
      if (wakeAt === null || wakeAt <= now) {
        const result = node.onReady(ctx);
        applyEdge(workflows, state, pr, config, now, result, effects, { ...opts, hops });
        return;
      }
      const runId = nextId(state, "wait");
      const run: ActiveNodeRun = {
        id: runId,
        nodeId: node.id,
        status: "waiting",
        headSha: pr.headSha,
        baseSha: pr.baseSha,
        params: { ...evalParams, waitKind: node.waitKind },
        startedAt: now,
        wakeAt,
        ...(opts.forkId !== undefined ? { forkId: opts.forkId, branchId: opts.branchId } : {}),
        ...(background ? { background: true } : {}),
      };
      state.active[runId] = run;
      // A foreground wait is the factory carrying on, as a foreground job is.
      if (!background) state.needsYou = null;
      effects.push({ type: "schedule_timer", nodeRunId: runId, wakeAt });
      return;
    }

    case "agent": {
      if (node.writes && state.taken !== null) {
        // Record interrupted writable work so release can resume it cleanly.
        state.taken.interrupted = { nodeId: node.id, params: evalParams, headSha: pr.headSha, background };
        return;
      }
      // Every agent node is entered here: the workflow can refuse the start (a PR with no bb project), and the card takes its edge.
      const refused = workflows[state.workflowId]?.beforeStart?.(ctx) ?? null;
      if (refused !== null) {
        if (opts.forkId !== undefined) delete state.forks[opts.forkId];
        applyEdge(workflows, state, pr, config, now, refused, effects, { hops });
        return;
      }
      const slot = typeof node.slot === "function" ? node.slot(ctx) : node.slot;
      const nodeParams = node.params ? { ...evalParams, ...node.params(ctx) } : { ...evalParams };
      const runId = nextId(state, "nr");
      const run: ActiveNodeRun = {
        id: runId,
        nodeId: node.id,
        executor: node.executor,
        slot,
        status: node.concurrencyGroup ? "queued" : "running",
        headSha: pr.headSha,
        baseSha: pr.baseSha,
        params: nodeParams,
        startedAt: now,
        ...(opts.forkId !== undefined ? { forkId: opts.forkId, branchId: opts.branchId } : {}),
        ...(background ? { background: true } : {}),
        ...(node.writes ? { writes: true } : {}),
        ...(node.concurrencyGroup ? { concurrencyGroup: node.concurrencyGroup } : {}),
      };
      state.active[runId] = run;
      // A foreground job is the factory carrying on: the reason it stopped for is over. Background CI work leaves it.
      if (!background) state.needsYou = null;
      effects.push({ type: "start_node", nodeRun: { ...run, params: { ...run.params } } });
      return;
    }

    case "fork": {
      const branches = node.branches(ctx);
      if (branches.length === 0) {
        const joinNode = resolveNode(workflows, state, node.join);
        if (joinNode.kind !== "join") throw new Error(`fork "${node.id}" targets non-join node "${node.join}"`);
        const result = joinNode.next({}, ctx);
        applyEdge(workflows, state, pr, config, now, result, effects, { ...opts, hops });
        return;
      }
      const forkId = nextId(state, "fork");
      state.forks[forkId] = {
        id: forkId,
        forkNodeId: node.id,
        joinNodeId: node.join,
        mode: node.mode ?? "all",
        expected: branches.map((b) => b.id),
        results: {},
        ...(background ? { background: true } : {}),
        startedAt: now,
      };
      for (const b of branches) {
        enterNode(workflows, state, pr, config, now, b.node, { ...evalParams, ...(b.params ?? {}) }, effects, {
          forkId,
          branchId: b.id,
          background,
          force: opts.force,
          hops,
        });
      }
      return;
    }

    case "join": {
      // Direct entry into a join (only happens if called without a fork barrier).
      const result = node.next({}, ctx);
      applyEdge(workflows, state, pr, config, now, result, effects, { ...opts, hops });
      return;
    }
  }
}

function applyEdge(
  workflows: Record<string, WorkflowDef>,
  state: FactoryRunState,
  pr: PrSnapshot,
  config: FactoryConfig,
  now: number,
  edge: EdgeResult,
  effects: FactoryEffect[],
  opts: { forkId?: string; branchId?: string; background?: boolean; hops?: number } = {},
): void {
  applyMutations(state, edge.mutations);
  pushSideEffects(effects, edge.effects);

  if ("stop" in edge) {
    return;
  }

  if ("switchWorkflow" in edge) {
    const nextWf = workflows[edge.switchWorkflow];
    if (nextWf === undefined) throw new Error(`unknown workflow "${edge.switchWorkflow}"`);
    stopActiveWhere(state, effects, (r) => !r.background, `switched workflow to ${nextWf.id}`);
    state.workflowId = nextWf.id;
    const entry = edge.entry ?? nextWf.entry;
    enterNode(workflows, state, pr, config, now, entry, edge.params ?? {}, effects, { hops: opts.hops });
    return;
  }

  const target = resolveNode(workflows, state, edge.to);
  const bg = edge.background === true || opts.background === true || ("background" in target && target.background === true);
  // If a branch inside a fork transitions to another node (e.g. review -> perf inside a fork), keep its forkId/branchId
  // until it reaches a join or finishes!
  if (!bg && opts.forkId === undefined && target.kind !== "decision") {
    // Entering a primary node replaces any other active foreground wait/node.
    stopActiveWhere(state, effects, (r) => !r.background, `transitioned to ${target.id}`);
  }
  enterNode(workflows, state, pr, config, now, edge.to, edge.params ?? {}, effects, {
    forkId: opts.forkId,
    branchId: opts.branchId,
    background: bg,
    force: edge.force,
    hops: opts.hops,
  });
}

function settleBranch(
  workflows: Record<string, WorkflowDef>,
  state: FactoryRunState,
  pr: PrSnapshot,
  config: FactoryConfig,
  now: number,
  forkId: string,
  branchId: string,
  outcome: BranchOutcome,
  effects: FactoryEffect[],
): void {
  const barrier = state.forks[forkId];
  if (barrier === undefined) return;
  barrier.results[branchId] = outcome;

  const doneCount = Object.keys(barrier.results).length;
  const satisfied = barrier.mode === "any" ? doneCount >= 1 : barrier.expected.every((id) => id in barrier.results);
  if (!satisfied) return;

  delete state.forks[forkId];
  if (barrier.mode === "any") {
    stopActiveWhere(state, effects, (r) => r.forkId === forkId, `fork ${forkId} satisfied by ${branchId}`);
  }
  const joinNode = resolveNode(workflows, state, barrier.joinNodeId);
  if (joinNode.kind !== "join") throw new Error(`barrier "${forkId}" targets non-join node "${barrier.joinNodeId}"`);
  const ctx: EvalContext = { now, pr, config, state, params: {} };
  const edge = joinNode.next(barrier.results, ctx);
  applyEdge(workflows, state, pr, config, now, edge, effects, { background: barrier.background });
}

export function createRunState(
  workflows: Record<string, WorkflowDef>,
  workflowId: string,
  pr: PrSnapshot,
  config: FactoryConfig,
  now: number,
  opts: { entry?: string; params?: Record<string, unknown>; force?: boolean } = {},
): { state: FactoryRunState; effects: FactoryEffect[] } {
  const wf = workflows[workflowId];
  if (wf === undefined) throw new Error(`unknown workflow "${workflowId}"`);
  const entry = opts.entry ?? wf.entry;
  const state: FactoryRunState = {
    reviewId: pr.reviewId,
    workflowId,
    currentNode: entry,
    enteredAt: now,
    active: {},
    forks: {},
    reviewedHead: null,
    headSeenAt: now,
    needsYou: null,
    counters: {},
    flags: {},
    factoryHeads: [],
    taken: null,
    ci: { ...EMPTY_CI_STATE, fixedBy: [], pinged: [], expectedNames: [] },
    seq: 0,
    updatedAt: now,
  };
  const effects: FactoryEffect[] = [];
  enterNode(workflows, state, pr, config, now, entry, opts.params ?? {}, effects, { force: opts.force });
  effects.push({ type: "publish_board" });
  return { state, effects };
}

export function dispatch(
  workflows: Record<string, WorkflowDef>,
  prev: FactoryRunState,
  event: FactoryEvent,
  pr: PrSnapshot,
  config: FactoryConfig,
  now: number,
): { state: FactoryRunState; effects: FactoryEffect[] } {
  const state = cloneState(prev);
  state.updatedAt = now;
  const effects: FactoryEffect[] = [];
  const wf = workflows[state.workflowId];
  if (wf === undefined) throw new Error(`unknown workflow "${state.workflowId}"`);

  switch (event.type) {
    case "head_moved": {
      state.headSeenAt = now;
      // Moving the head invalidates pending bot-settle waits on the old head.
      const botWaits = Object.values(state.active).filter((r) => r.status === "waiting" && r.params.waitKind === "bot_settle" && r.headSha !== event.headSha);
      for (const w of botWaits) {
        delete state.active[w.id];
        effects.push({ type: "cancel_timer", nodeRunId: w.id });
      }
      if (state.taken === null && wf.onTick) {
        const edge = wf.onTick({ now, pr, config, state, params: {} });
        if (edge !== null) applyEdge(workflows, state, pr, config, now, edge, effects);
      }
      effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "node_started": {
      const run = state.active[event.nodeRunId];
      if (run !== undefined && run.status === "queued") {
        run.status = "running";
        run.startedAt = now;
        effects.push({ type: "publish_board" });
      }
      return { state, effects };
    }

    case "node_completed": {
      const run = state.active[event.nodeRunId];
      if (run === undefined) return { state, effects };
      delete state.active[event.nodeRunId];
      const node = resolveNode(workflows, state, run.nodeId);
      if (node.kind !== "agent") return { state, effects };
      if (run.forkId !== undefined && run.branchId !== undefined) {
        // Inside a fork: if onDone returns { stop: true }, the branch completes into the join barrier;
        // otherwise it continues along a multi-step branch chain inside the same fork!
        const edge = node.onDone(event.output, { now, pr, config, state, params: run.params });
        if ("stop" in edge) {
          applyMutations(state, edge.mutations);
          pushSideEffects(effects, edge.effects);
          settleBranch(workflows, state, pr, config, now, run.forkId, run.branchId, { ok: true, nodeId: node.id, output: event.output }, effects);
        } else {
          applyEdge(workflows, state, pr, config, now, edge, effects, { forkId: run.forkId, branchId: run.branchId, background: run.background });
        }
      } else {
        // While held (taken), a read-only job finishes and posts, but its next step waits for release.
        if (state.taken !== null && !run.writes) {
          effects.push({ type: "publish_board" });
          return { state, effects };
        }
        const edge = node.onDone(event.output, { now, pr, config, state, params: run.params });
        applyEdge(workflows, state, pr, config, now, edge, effects, { background: run.background });
      }
      effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "node_failed": {
      const run = state.active[event.nodeRunId];
      if (run === undefined) return { state, effects };
      delete state.active[event.nodeRunId];
      const node = resolveNode(workflows, state, run.nodeId);
      if (node.kind !== "agent") return { state, effects };
      // A node that never started is aborted like a stopped one: its executor closes its own record (the round, the fix run) and its slot is freed.
      if (event.atStart) effects.push({ type: "stop_node", nodeRunId: run.id, slot: run.slot, reason: event.error });
      if (run.forkId !== undefined && run.branchId !== undefined) {
        settleBranch(workflows, state, pr, config, now, run.forkId, run.branchId, { ok: false, nodeId: node.id, error: event.error }, effects);
      } else {
        const ctx: EvalContext = { now, pr, config, state, params: run.params };
        const edge = event.atStart && wf.onStartFailed ? wf.onStartFailed(node, event.error, ctx) : node.onFail(event.error, ctx);
        applyEdge(workflows, state, pr, config, now, edge, effects, { background: run.background });
      }
      effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "timer_fired": {
      const run = state.active[event.nodeRunId];
      if (run === undefined || run.status !== "waiting") return { state, effects };
      delete state.active[event.nodeRunId];
      if (state.taken !== null) return { state, effects };
      const node = resolveNode(workflows, state, run.nodeId);
      if (node.kind !== "wait") return { state, effects };
      const edge = node.onReady({ now, pr, config, state, params: run.params });
      applyEdge(workflows, state, pr, config, now, edge, effects, { forkId: run.forkId, branchId: run.branchId, background: run.background });
      effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "tick": {
      if (pr.state !== "OPEN" || state.taken !== null) return { state, effects };
      // Expire any due wait timers first.
      for (const run of Object.values(state.active)) {
        if (run.status === "waiting" && (event.force || (run.wakeAt != null && now >= run.wakeAt))) {
          delete state.active[run.id];
          const node = resolveNode(workflows, state, run.nodeId);
          if (node.kind === "wait") {
            const edge = node.onReady({ now, pr, config, state, params: event.force ? { ...run.params, force: true } : run.params });
            applyEdge(workflows, state, pr, config, now, edge, effects, { forkId: run.forkId, branchId: run.branchId, background: run.background });
          }
        }
      }
      if (wf.onTick) {
        const edge = wf.onTick({ now, pr, config, state, params: event.force ? { force: true } : {} });
        if (edge !== null) applyEdge(workflows, state, pr, config, now, edge, effects);
      }
      if (effects.length > 0) effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "card_moved": {
      if (wf.onMove === undefined) return { state, effects };
      const decision = wf.onMove(event.to, { now, pr, config, state, params: {} });
      if (decision === null) return { state, effects };
      if ("action" in decision) {
        stopActiveWhere(state, effects, () => true, `moved card to ${event.to}`);
        effects.push({ type: "remove_pipeline" });
        effects.push({ type: "publish_board" });
        return { state, effects };
      }
      // Stop foreground work not compatible with the destination; background sync/ci_fix keeps running unless removed.
      stopActiveWhere(state, effects, (r) => !r.background, `moved card to ${event.to}`);
      applyEdge(workflows, state, pr, config, now, decision, effects);
      effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "manual_node": {
      if (event.resetLoop) state.counters.review_loop = 0;
      // A job asked for by hand replaces whatever the card was waiting on you for.
      state.needsYou = null;
      const target = resolveNode(workflows, state, event.nodeId);
      const bg = "background" in target && target.background === true;
      if (!bg) stopActiveWhere(state, effects, (r) => !r.background, `manual jump to ${event.nodeId}`);
      enterNode(workflows, state, pr, config, now, event.nodeId, event.params ?? {}, effects, { force: true, background: bg });
      effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "hold": {
      if (state.taken !== null) {
        if (event.by === "you" && state.taken.by !== "you") {
          state.taken = { ...state.taken, by: "you", note: event.note };
          effects.push({ type: "publish_board" });
        }
        return { state, effects };
      }
      // Stop writable agents and pending waits; read-only reviewers/babysitter can finish and post.
      const stoppedWrites = stopActiveWhere(state, effects, (r) => r.writes === true, "stopped: you picked the PR up");
      stopActiveWhere(state, effects, (r) => r.status === "waiting", "paused: you picked the PR up");
      const firstStopped = stoppedWrites[0];
      state.taken = {
        at: now,
        by: event.by,
        note: event.note,
        interrupted: firstStopped
          ? { nodeId: firstStopped.nodeId, params: { ...firstStopped.params }, headSha: firstStopped.headSha, background: firstStopped.background }
          : null,
      };
      effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "release": {
      if (state.taken === null) return { state, effects };
      const interrupted = state.taken.interrupted;
      state.taken = null;
      const edge = wf.onRelease ? wf.onRelease(event.headMoved, interrupted, { now, pr, config, state, params: {} }) : null;
      if (edge !== null) {
        applyEdge(workflows, state, pr, config, now, edge, effects);
      } else if (wf.onTick) {
        const tickEdge = wf.onTick({ now, pr, config, state, params: {} });
        if (tickEdge !== null) applyEdge(workflows, state, pr, config, now, tickEdge, effects);
      }
      effects.push({ type: "publish_board" });
      return { state, effects };
    }

    case "reload_lost": {
      const run = state.active[event.nodeRunId];
      if (run === undefined) return { state, effects };
      const node = resolveNode(workflows, state, run.nodeId);
      if (node.kind !== "agent") {
        delete state.active[event.nodeRunId];
        return { state, effects };
      }
      const policy = node.onReload ?? "fail";
      if (policy === "requeue") {
        run.status = node.concurrencyGroup ? "queued" : "running";
        run.startedAt = now;
        effects.push({ type: "start_node", nodeRun: { ...run, params: { ...run.params } } });
      } else if (policy === "drop") {
        delete state.active[event.nodeRunId];
        if (run.forkId !== undefined && run.branchId !== undefined) {
          settleBranch(workflows, state, pr, config, now, run.forkId, run.branchId, { ok: false, nodeId: node.id, error: event.reason }, effects);
        }
      } else {
        delete state.active[event.nodeRunId];
        if (run.forkId !== undefined && run.branchId !== undefined) {
          settleBranch(workflows, state, pr, config, now, run.forkId, run.branchId, { ok: false, nodeId: node.id, error: event.reason }, effects);
        } else {
          const edge = node.onFail(event.reason, { now, pr, config, state, params: run.params });
          applyEdge(workflows, state, pr, config, now, edge, effects, { background: run.background });
        }
      }
      effects.push({ type: "publish_board" });
      return { state, effects };
    }
  }
}

/** True when the factory's review of the current head is posted and it is waiting: nothing runs or counts down in the foreground. */
export function reviewedAtHead(state: FactoryRunState, pr: Pick<PrSnapshot, "headSha">): boolean {
  return state.reviewedHead === pr.headSha && !Object.values(state.active).some((r) => !r.background);
}

/** Pure board-column projection from graph state + PR GitHub state. */
export function projectColumn(
  workflows: Record<string, WorkflowDef>,
  state: FactoryRunState | null,
  pr: Pick<PrSnapshot, "state" | "mine" | "githubStage" | "headSha">,
): BoardStage | null {
  if (pr.state !== "OPEN" || pr.githubStage === null) return null;
  if (state === null) return pr.githubStage;
  const wf = workflows[state.workflowId];
  if (wf?.projectColumn) return wf.projectColumn(state, pr as PrSnapshot);

  // Determine the factory's own stage from foreground active node or resting currentNode.
  let stage: BoardStage | null = null;
  if (wf !== undefined) {
    const fg = Object.values(state.active).find((r) => !r.background);
    const activeNode = fg !== undefined ? wf.nodes[fg.nodeId] : undefined;
    if (activeNode !== undefined && "column" in activeNode && activeNode.column !== undefined && activeNode.column !== "keep") {
      stage = activeNode.column;
    } else {
      const cur = wf.nodes[state.currentNode];
      if (cur !== undefined && "column" in cur && cur.column !== undefined && cur.column !== "keep") {
        stage = cur.column;
      }
    }
  }
  if (stage !== null && pr.mine) return stage;
  // Someone else's PR: a person's approval shows as Babysit only once the factory has reviewed the current head.
  if (pr.githubStage === "babysit" && reviewedAtHead(state, pr)) return "babysit";
  return stage ?? pr.githubStage;
}

const FIX_STEPS: Record<string, CardJob["phase"]> = { fix_work: "work", fix_check: "check", fix_revise: "revise", fix_publish: "publish" };

/** A queued or running node as the job the card names, by its executor. */
function cardJob(run: ActiveNodeRun): CardJob {
  const job: CardJob = { kind: "other", node: run.nodeId, phase: null, queued: run.status === "queued", background: run.background === true, round: 0, whole: false, rejected: 0 };
  const step = run.executor === undefined ? undefined : FIX_STEPS[run.executor];
  if (step !== undefined) {
    const kind = run.params.kind;
    return { ...job, kind: kind === "deslop" || kind === "ci_fix" ? kind : "fix", phase: step, rejected: Array.isArray(run.params.rejections) ? run.params.rejections.length : 0 };
  }
  if (run.executor === "review" || run.executor === "perf") {
    return { ...job, kind: run.executor === "review" ? "round" : "perf", round: Number(run.params.round ?? 0), whole: run.params.kind === "full" };
  }
  if (run.executor === "ci_sync") return { ...job, kind: "sync" };
  if (run.executor === "ci_babysit") return { ...job, kind: "babysit" };
  return job;
}

export const NO_PROJECT_WHY = "no bb project has a checkout of";
export const NO_START_WHY = "could not start";

/** A reason about this machine's bb setup, not about the PR: for the card and the pings, never for the PR's public description. */
export function isLocalReason(why: string): boolean {
  return why.startsWith(NO_PROJECT_WHY) || why.startsWith(NO_START_WHY);
}

/**
 * Why the factory cannot go on without you, or null. A stored reason counts only while no foreground job runs or waits
 * and the card rests where the reason was written for:
 * - in the column of its workflow's needs-you node (Needs you, Your review): the reason of the stop;
 * - in its Babysit node: only CI care writes a reason there, when it hands CI to you;
 * - shown in Babysit because a person approved someone else's PR: the stored reason may be the hand-off to Your review,
 *   so only what CI care said when it handed CI to you at this head counts, or a stop on this machine.
 * Anywhere else a reason is left over from an earlier stop.
 */
function stopReason(workflows: Record<string, WorkflowDef>, state: FactoryRunState, pr: Pick<PrSnapshot, "state" | "mine" | "githubStage" | "headSha">): string | null {
  if (activeForeground(state).length > 0) return null;
  const column = projectColumn(workflows, state, pr);
  if (column === "human_review") return state.needsYou || null;
  if (column !== "babysit") return null;
  const node = workflows[state.workflowId]?.nodes[state.currentNode];
  if (node !== undefined && "column" in node && node.column === "babysit") return state.needsYou || null;
  if (state.ci.head === pr.headSha && state.ci.outcome === "needs_human" && state.ci.note) return state.ci.note;
  // A stop on this machine (no bb project, a job that could not start) is a stop wherever the card shows.
  return state.needsYou !== null && isLocalReason(state.needsYou) ? state.needsYou : null;
}

/**
 * Pure projection of what a card says, next to its column: three facts that do not exclude each other.
 * - needsYou: the factory cannot go on without you (stopReason).
 * - working: every queued or running job, the foreground job first. Background CI work shows next to a stop.
 * - questions: on your own open PR, the question items of the Waiting-on-the-author list (`waiting`, the list the PR
 *   description's section is written from), whether or not a job runs. A merged or closed PR has no section and no questions.
 */
export function projectCard(
  workflows: Record<string, WorkflowDef>,
  state: FactoryRunState,
  pr: Pick<PrSnapshot, "state" | "mine" | "githubStage" | "headSha">,
  waiting: readonly NeedsYouItem[],
): CardFacts {
  const jobs = Object.values(state.active).filter((r) => r.status !== "waiting");
  return {
    needsYou: stopReason(workflows, state, pr),
    working: [...jobs.filter((r) => !r.background), ...jobs.filter((r) => r.background)].map(cardJob),
    questions: pr.mine && pr.state === "OPEN" ? waiting.filter((i) => i.kind === "question").map((i) => ({ title: i.title, url: i.url, note: i.note })) : [],
  };
}

/**
 * The column to pin a dragged card to once the factory has taken the move: the column it was dropped on, when the
 * projection still shows another (an approved and reviewed PR shows Babysit whatever node it rests in). Null when the
 * projection already shows the drop column.
 */
export function pinForDrop(droppedOn: BoardStage, projected: BoardStage | null): BoardStage | null {
  return projected !== null && projected !== droppedOn ? droppedOn : null;
}

/** Helpers for inspecting active runs cleanly from UI/summary/runner code. */
export function activeForeground(state: FactoryRunState): ActiveNodeRun[] {
  return Object.values(state.active).filter((r) => !r.background);
}

export function activeBackground(state: FactoryRunState): ActiveNodeRun[] {
  return Object.values(state.active).filter((r) => r.background === true);
}

export function hasRunningBackground(state: FactoryRunState, nodeIds?: readonly string[]): boolean {
  return Object.values(state.active).some(
    (r) => r.background === true && (nodeIds === undefined || nodeIds.includes(r.nodeId)),
  );
}
