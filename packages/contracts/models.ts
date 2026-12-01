// The models a run used (docs/specs/models-shown.md). A pure reduction over a run's live events:
// per agent (a stage visit; a swarm's agents are stage visits too) the model it was configured with
// and the ids the harness reported while it ran, and the model of each judge sample.
import type { LiveEvent } from "./live.ts";

/** A model id the harness reported, and how many of the agent's updates named it. */
export type ReportedModel = { id: string; updates: number };
export type Configured = { model: string; model_name?: string };
export type AgentModels = { key: string; stage: string; visit: number; harness: string; configured?: Configured; reported: ReportedModel[] };
/** A judge sample's model: the one it reported, else the configured one (`configured`). */
export type JudgeModel = { key: string; stage: string; visit: number; slot: string; sample: number; model: string; configured?: true };
export type ModelsState = { agents: AgentModels[]; judges: JudgeModel[] };
/** A model of the run; `configured` when no harness reported it. */
export type RunModel = { id: string; configured?: true };

export const emptyModels = (): ModelsState => ({ agents: [], judges: [] });

/** Stages with no agent of their own. */
const NO_AGENT = new Set(["human", "identity", "swarm"]);

const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined);
const IDENTIFIER = /^[A-Za-z0-9_.:@+\-[\]]{1,96}$/;

/** Pure: the model id a `usage_update` reports (Claude Code: `_meta["_claude/model"]`); nothing for any other update. */
export const modelOfUpdate = (update: unknown): string | undefined => {
  const u = record(update);
  if (u?.sessionUpdate !== "usage_update") return undefined;
  const id = record(u._meta)?.["_claude/model"];
  return typeof id === "string" && IDENTIFIER.test(id) ? id : undefined;
};

/** Pure: count one more update for `id`, keeping the order of first use. */
export const tally = (list: ReportedModel[], id: string): ReportedModel[] =>
  list.some((m) => m.id === id) ? list.map((m) => (m.id === id ? { ...m, updates: m.updates + 1 } : m)) : [...list, { id, updates: 1 }];

const onAgent = (s: ModelsState, key: string, f: (a: AgentModels) => AgentModels): ModelsState =>
  s.agents.some((a) => a.key === key) ? { ...s, agents: s.agents.map((a) => (a.key === key ? f(a) : a)) } : s;

/** Pure: apply one live event. */
export function reduceModels(s: ModelsState, e: LiveEvent): ModelsState {
  switch (e.e) {
    case "stage.start": {
      const key = `${e.stage}.${e.visit}`;
      if (NO_AGENT.has(e.harness)) return s;
      const agent: AgentModels = { key, stage: e.stage, visit: e.visit, harness: e.harness, ...(e.model ? { configured: { model: e.model, ...(e.model_name ? { model_name: e.model_name } : {}) } } : {}), reported: [] };
      return { ...s, agents: [...s.agents.filter((a) => a.key !== key), agent] };
    }
    case "agent": {
      const id = modelOfUpdate(e.update);
      return id === undefined ? s : onAgent(s, `${e.stage}.${e.visit}`, (a) => ({ ...a, reported: tally(a.reported, id) }));
    }
    case "judge":
      return e.model === undefined ? s : { ...s, judges: [...s.judges, { key: `${e.stage}.${e.visit}`, stage: e.stage, visit: e.visit, slot: e.slot, sample: e.sample, model: e.model, ...(e.model_configured ? { configured: true as const } : {}) }] };
    default:
      return s;
  }
};

export const modelsOf = (events: LiveEvent[]): ModelsState => events.reduce(reduceModels, emptyModels());

/** Pure: the ids a visit reported, in order of first use. */
export const reportedIds = (a: Pick<AgentModels, "reported">) => a.reported.map((m) => m.id);

/** Pure: the run's models: the distinct reported ids over its agents and judges; an agent that reported none counts with its configured model, marked. */
export function runModels(s: ModelsState): RunModel[] {
  const reported = s.agents.flatMap(reportedIds);
  const fallback = s.agents.flatMap((a) => (a.reported.length || !a.configured ? [] : [a.configured.model]));
  const judges = s.judges.filter((j) => !j.configured).map((j) => j.model);
  const judgeFallback = s.judges.filter((j) => j.configured).map((j) => j.model);
  const seen = new Set<string>();
  const once = (id: string) => !seen.has(id) && !!seen.add(id);
  const real = [...reported, ...judges].filter(once).map((id): RunModel => ({ id }));
  const marked = [...fallback, ...judgeFallback].filter(once).map((id): RunModel => ({ id, configured: true }));
  return [...real, ...marked];
}

/** Pure: the ids of the run's models, as `run.end` records them (a configured one too, when nothing was reported for it). */
export const runModelIds = (s: ModelsState): string[] => runModels(s).map((m) => m.id);

/** Pure: models as one label: `claude-sonnet-5-5,configured:haiku`; `-` for none. */
export const modelsLabel = (list: RunModel[]) => (list.length ? list.map((m) => (m.configured ? `configured:${m.id}` : m.id)).join(",") : "-");

/** Pure: a visit's model for a person: the reported ids, with the configured alias when it differs (`claude-sonnet-5-5 (sonnet)`); the configured model alone when nothing was reported. */
export function modelCell(x: { model?: string; reported?: ReportedModel[] }): string {
  const ids = (x.reported ?? []).map((m) => m.id);
  if (!ids.length) return x.model ?? "-";
  return x.model && !ids.includes(x.model) ? `${ids.join(", ")} (${x.model})` : ids.join(", ");
}

/** Pure: the models of one agent for a person: `claude-sonnet-5-5×12 (sonnet)`, or `sonnet (configured)` when none was reported. */
export function agentModelsLine(a: AgentModels): string {
  if (!a.reported.length) return a.configured ? `${a.configured.model_name ?? a.configured.model} (configured)` : "-";
  const ids = a.reported.map((m) => (a.reported.length > 1 ? `${m.id}×${m.updates}` : m.id)).join(", ");
  return a.configured && !a.reported.some((m) => m.id === a.configured!.model) ? `${ids} (${a.configured.model})` : ids;
}

/** Pure: the line `jig watch` prints when an update names a model the visit has not reported yet (`model claude-sonnet-5-5 (sonnet)`); nothing otherwise. */
export function modelNote(agent: { model?: string; reported: ReportedModel[] } | undefined, update: unknown): string | undefined {
  const id = modelOfUpdate(update);
  if (id === undefined || !agent || agent.reported.some((m) => m.id === id)) return undefined;
  return `model ${id}${agent.model && agent.model !== id ? ` (${agent.model})` : ""}`;
}

/** Pure: the models in a run's telemetry, per stage: the reported ones, else the configured one (marked). */
export const telemetryModels = (end: { models?: string[] } | undefined, start: { model?: string } | undefined): RunModel[] =>
  end?.models?.length ? end.models.map((id) => ({ id })) : start?.model ? [{ id: start.model, configured: true }] : [];

/** Pure: the distinct models of several lists, a real one winning over a configured one of the same id. */
export const mergeModels = (lists: RunModel[][]): RunModel[] => {
  const all = lists.flat();
  return [...new Set(all.map((m) => m.id))].map((id) => (all.some((m) => m.id === id && !m.configured) ? { id } : { id, configured: true as const }));
};
