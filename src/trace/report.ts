// `jig trace runs` (`jig report`): numbers from telemetry, per run and stage.
import type { TelemetryEvent } from "@jig/contracts/telemetry.ts";
import { type RunModel, mergeModels, modelsLabel, telemetryModels } from "@jig/contracts/models.ts";
import { short } from "@jig/contracts/util.ts";

type E<S extends TelemetryEvent["span"]> = Extract<TelemetryEvent, { span: S }>;
const of = <S extends TelemetryEvent["span"]>(ev: TelemetryEvent[], s: S) => ev.filter((e): e is E<S> => e.span === s);
const sum = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(" ");
const add = (a: Record<string, number>, b: Record<string, number>): Record<string, number> =>
  Object.entries(b).reduce((o, [k, v]) => ({ ...o, [k]: (o[k] ?? 0) + v }), a);

/** Pure: the models of a stage visit from telemetry: what its `stage.end` says the harness reported, else the configured one of its `stage.start`. */
export const modelsOfStage = (r: TelemetryEvent[], st: { stage?: string; visit?: number; models?: string[] }): RunModel[] =>
  telemetryModels(st, of(r, "stage.start").find((s) => s.stage === st.stage && (s.visit ?? 1) === (st.visit ?? 1)));

export function reportRuns(ev: TelemetryEvent[], runs: string[]) {
  runs.forEach((run) => {
    // an outcome is recorded long after the run, and is not a stage's (`jig outcomes` shows it)
    const r = ev.filter((e): e is Exclude<TelemetryEvent, { span: "outcome" }> => e.run === run && e.span !== "outcome");
    const end = of(r, "run.end")[0];
    const head = r[0];
    const stageModels = of(r, "stage.end").map((st) => modelsOfStage(r, st));
    console.log(`\nrun ${run}  variant=${head.variant} topo=${head.topo ?? "-"} fp=${head.fp} task=${head.task} models=${modelsLabel(mergeModels(stageModels))}  ${end ? `${end.status} ${(end.ms / 1000).toFixed(1)}s tokens=${short(end.tokens_total)}` : "(no end)"}`);
    for (const st of of(r, "stage.end")) {
      const s = r.filter((e) => e.stage === st.stage && (e.visit ?? 1) === (st.visit ?? 1));
      const turns = of(s, "turn");
      const kinds = turns.reduce((a, t) => add(a, t.tool_calls_by_kind), {} as Record<string, number>);
      const perms = turns.reduce((a, t) => add(a, t.permissions), {} as Record<string, number>);
      const tools = of(s, "tool").reduce((a, t) => add(a, { [`${t.server}__${t.tool}:${t.status}`]: 1 }), {} as Record<string, number>);
      const ctx = turns.find((t) => t.round === 1)?.context_start;
      const name = (st.visit ?? 1) > 1 ? `${st.stage}.${st.visit}` : st.stage;
      console.log(
        `  ${name} [${st.harness}] ${st.status}  models=${modelsLabel(modelsOfStage(r, st))} rounds=${st.rounds} tokens=${short(st.tokens_total)} ${(st.ms / 1000).toFixed(1)}s  diff=${st.files_changed}f +${st.lines_added}/-${st.lines_deleted}` +
          `${ctx ? ` context@start=${short(ctx)}` : ""}${st.context && st.context !== "unknown" ? ` (${st.context})` : ""}${st.next && st.next !== "end" ? ` → ${st.next}` : ""}${st.interventions ? `  steered×${st.interventions}` : ""}`,
      );
      if (Object.keys(kinds).length) console.log(`    agent tools  ${sum(kinds)}`);
      if (Object.keys(perms).length) console.log(`    permissions  ${sum(perms)}`);
      if (Object.keys(tools).length) console.log(`    proxy tools  ${sum(tools)}`);
      of(s, "gate").forEach((g) => console.log(`    gate r${g.round} ${g.slot} (${g.plugin}, ${g.role}/${g.visibility}): ${g.status} findings=${g.findings}`));
    }
  });
}
