// The run summary: one run as a row of a history table, computed from its live log and its
// factory.json. Pure.
import { createHash } from "node:crypto";
import { todoCount } from "./todos.ts";
import type { LiveEvent } from "./live.ts";
import type { FactoryJson } from "./run-files.ts";
import { modelsOf, runModels, type RunModel } from "./models.ts";
import { artifacts, isEstimate, sessionEnds, statsOf, tokensPending, totals } from "./stats.ts";

export type StageSummary = { key: string; stage: string; visit: number; harness: string; model?: string; reported?: string[]; billing?: string; status: string; todo?: { done: number; total: number } }; // model: configured; reported: the ids the harness reported
export type RunSummary = {
  id: string; start?: number; status: string; live: boolean; task: string; task_id: string; factory: string; topo: string; fp: string; variant: string;
  stages: StageSummary[];
  models: RunModel[]; // the run's models: reported ids of its agents and judges; a configured one only where nothing was reported
  tokens: { in: number; out: number; cached: number; total: number };
  cost?: number; // undefined when no stage reported one (never 0 for unknown)
  ms: number; rounds: number; files: number; added: number; deleted: number; // ms of a live run: the time so far, when the caller says what time it is
  pending?: boolean; // an agent runs and no turn has ended: the tokens are not known yet
  estimated?: boolean; // some of the tokens are a live estimate
  gates: { pass: number; fail: number }; tools: number; messages: number;
};

/** Pure: the id the kernel gives a task by default (a hash of its text); the live log carries the text, not the id. */
export const taskIdOf = (task: string) => `t-${createHash("sha256").update(task).digest("hex").slice(0, 8)}`;

/** Pure: a name for the factory: its directory for `factory.yaml`, else the file name without its extension. */
export const factoryName = (path: string | undefined) => {
  const parts = (path ?? "").split(/[\\/]/).filter(Boolean);
  const file = parts[parts.length - 1] ?? "";
  const base = file.replace(/\.(ya?ml|json)$/, "");
  return base === "factory" && parts.length > 1 ? parts[parts.length - 2] : base || "-";
};

/** Pure: one run in a row of the history table and a column of the comparison. */
export function runSummary(id: string, events: LiveEvent[], factory?: FactoryJson, now?: number): RunSummary {
  const stats = statsOf(events, now);
  const t = totals(stats);
  const start = events.find((e) => e.e === "run.start");
  const end = events.find((e) => e.e === "run.end");
  const begin = start?.e === "run.start" ? start : undefined;
  const billing = new Map<string, string>(events.flatMap((e): [string, string][] => (e.e === "stage.start" && e.billing ? [[`${e.stage}.${e.visit}`, e.billing]] : [])));
  const files = artifacts(stats);
  const sum = (f: (x: (typeof stats.stages)[number]) => number) => stats.stages.reduce((a, x) => a + f(x), 0);
  return {
    id,
    ...(events[0]?.ts !== undefined ? { start: events[0].ts } : {}),
    status: end?.e === "run.end" ? end.status : begin ? "running" : "empty",
    live: !!begin && !end,
    task: begin?.task ?? "",
    task_id: begin?.task_id ?? taskIdOf(begin?.task ?? ""), // derived only for runs from before run.start had task_id
    factory: factoryName(factory?.factory),
    topo: factory?.topo ?? begin?.topo ?? "-",
    fp: factory?.fp ?? "-",
    variant: begin?.variant ?? factory?.variant ?? "-",
    stages: stats.stages.map((x) => ({
      key: x.key, stage: x.stage, visit: x.visit, harness: x.harness, status: x.status,
      ...(x.model ? { model: x.model } : {}), ...(x.reported.length ? { reported: x.reported.map((m) => m.id) } : {}), ...(billing.get(x.key) ? { billing: billing.get(x.key) } : {}),
      ...(x.todos?.length ? { todo: todoCount(x.todos) } : {}),
    })),
    models: runModels(modelsOf(events)),
    tokens: t.tokens,
    cost: stats.stages.some((x) => x.cost !== undefined) ? sessionEnds(stats.stages).reduce((a, x) => a + (x.cost ?? 0), 0) : undefined,
    ms: stats.ms ?? stats.elapsed ?? t.ms,
    ...(!t.tokens.total && stats.stages.some(tokensPending) ? { pending: true } : {}),
    ...(stats.stages.some(isEstimate) ? { estimated: true } : {}),
    rounds: t.rounds,
    files: files.length,
    added: files.reduce((a, f) => a + f.added, 0),
    deleted: files.reduce((a, f) => a + f.deleted, 0),
    gates: { pass: sum((x) => x.gates.pass), fail: sum((x) => x.gates.fail) },
    tools: t.calls + t.jig,
    messages: sum((x) => x.team.sent),
  };
}
