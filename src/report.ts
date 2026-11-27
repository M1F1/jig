// `jig report`: numbers from telemetry, per run/stage or aggregated per variant.
import type { TelemetryEvent } from "./telemetry.ts";
import { isHarnessFailure } from "./run.ts";
import { short } from "./util.ts";

type E<S extends TelemetryEvent["span"]> = Extract<TelemetryEvent, { span: S }>;
const of = <S extends TelemetryEvent["span"]>(ev: TelemetryEvent[], s: S) => ev.filter((e): e is E<S> => e.span === s);
const sum = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(" ");
const add = (a: Record<string, number>, b: Record<string, number>): Record<string, number> =>
  Object.entries(b).reduce((o, [k, v]) => ({ ...o, [k]: (o[k] ?? 0) + v }), a);

export function reportRuns(ev: TelemetryEvent[], runs: string[]) {
  runs.forEach((run) => {
    const r = ev.filter((e) => e.run === run);
    const end = of(r, "run.end")[0];
    const head = r[0];
    console.log(`\nrun ${run}  variant=${head.variant} fp=${head.fp} task=${head.task}  ${end ? `${end.status} ${(end.ms / 1000).toFixed(1)}s tokens=${short(end.tokens_total)}` : "(no end)"}`);
    for (const st of of(r, "stage.end")) {
      const s = r.filter((e) => e.stage === st.stage);
      const turns = of(s, "turn");
      const kinds = turns.reduce((a, t) => add(a, t.tool_calls_by_kind), {} as Record<string, number>);
      const perms = turns.reduce((a, t) => add(a, t.permissions), {} as Record<string, number>);
      const tools = of(s, "tool").reduce((a, t) => add(a, { [`${t.server}__${t.tool}:${t.status}`]: 1 }), {} as Record<string, number>);
      const ctx = turns.find((t) => t.context_used)?.context_used;
      console.log(`  ${st.stage} [${st.harness}] ${st.status}  rounds=${st.rounds} tokens=${short(st.tokens_total)} ${(st.ms / 1000).toFixed(1)}s  diff=${st.files_changed}f +${st.lines_added}/-${st.lines_deleted}${ctx ? ` context@turn1=${short(ctx)}` : ""}`);
      if (Object.keys(kinds).length) console.log(`    agent tools  ${sum(kinds)}`);
      if (Object.keys(perms).length) console.log(`    permissions  ${sum(perms)}`);
      if (Object.keys(tools).length) console.log(`    proxy tools  ${sum(tools)}`);
      of(s, "gate").forEach((g) => console.log(`    gate r${g.round} ${g.slot} (${g.plugin}, ${g.role}/${g.visibility}): ${g.status} findings=${g.findings}`));
    }
  });
}

export function reportVariants(ev: TelemetryEvent[]) {
  const ends = of(ev, "run.end");
  const by = ends.reduce((m, e) => new Map(m).set(e.variant, [...(m.get(e.variant) ?? []), e]), new Map<string, E<"run.end">[]>());
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  console.log("variant                    runs  pass   tokens(mean)  time(mean)  rounds(mean)  hidden-fail  harness-fail");
  for (const [v, all] of by) {
    // runs where the harness failed (quota, timeout, crash) say nothing about the config
    const rs = all.filter((r) => !isHarnessFailure(r.status));
    const ids = new Set(rs.map((r) => r.run));
    const stages = of(ev, "stage.end").filter((s) => ids.has(s.run));
    const hidden = of(ev, "gate").filter((g) => ids.has(g.run) && g.visibility === "hidden" && g.status === "fail").length;
    console.log(
      `${v.padEnd(26)} ${String(rs.length).padStart(4)}  ${(mean(rs.map((r) => (r.status === "pass" ? 1 : 0))) * 100).toFixed(0).padStart(3)}%  ${short(Math.round(mean(rs.map((r) => r.tokens_total)))).padStart(12)}  ${(mean(rs.map((r) => r.ms)) / 1000).toFixed(1).padStart(9)}s  ${mean(stages.map((s) => s.rounds)).toFixed(2).padStart(12)}  ${String(hidden).padStart(11)}  ${String(all.length - rs.length).padStart(12)}`,
    );
  }
  console.log("\n(PoC: means only. Confidence intervals and paired comparison are planned for M4.)");
}
