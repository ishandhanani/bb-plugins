// Registry of pluggable Review Graph node executors.
// To add a new node kind to the graph, add an entry here and reference its key from a workflow node.
import type { FactoryStore } from "../store.ts";
import type { FactoryTelemetry } from "../telemetry.ts";
import type { FactoryHostDeps, NodeExecutor } from "../types.ts";
import { createBabysitExecutor } from "./babysit.ts";
import { createCheckExecutor } from "./check.ts";
import { createFixExecutors } from "./fix.ts";
import { createReviewExecutors } from "./review.ts";

export function createNodeExecutors(deps: FactoryHostDeps, store: FactoryStore, telemetry: FactoryTelemetry): Record<string, NodeExecutor> {
  return {
    ...createReviewExecutors(deps, store, telemetry),
    ...createFixExecutors(deps, store, telemetry),
    fix_check: createCheckExecutor(deps, store, telemetry),
    ci_babysit: createBabysitExecutor(deps, store, telemetry),
  };
}
