// What a run records about its company policy. The lab computes it (src/lab/policy.ts) and the caller
// passes it into the run: the flow only records it, and does not start a refused run.
import type { TaskKind } from "./metrics.ts";

export type PolicyFields = { policy: string; zone?: string; kind: TaskKind; followed?: boolean };
export type RunPolicy = {
  lacks: string[]; // per zone, what the setup lacks of what it requires: a warning
  refusal?: string; // why the run must not start
  telemetry: PolicyFields & { overridden?: true };
  live: PolicyFields & { recommended?: { factory: string; variant: string }; override?: string }; // the reason is content: local only
};
