// `jig report`: numbers from telemetry, per run/stage or aggregated per variant.
import { runNumbers } from "./bench.ts";
import { renderZones, zoneReport } from "./policy.ts";
import { benchStates } from "./policy-run.ts";
import type { TelemetryEvent } from "./telemetry.ts";
import { isHarnessFailure, isSteered } from "./run.ts";
import { short } from "./util.ts";

type E<S extends TelemetryEvent["span"]> = Extract<TelemetryEvent, { span: S }>;
const of = <S extends TelemetryEvent["span"]>(ev: TelemetryEvent[], s: S) => ev.filter((e): e is E<S> => e.span === s);
const sum = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(" ");
const add = (a: Record<string, number>, b: Record<string, number>): Record<string, number> =>
  Object.entries(b).reduce((o, [k, v]) => ({ ...o, [k]: (o[k] ?? 0) + v }), a);

/** `jig report --by-zone`: what operators ran under a policy. Benchmarks are experiments, not their choices. */
export function reportZones(ev: TelemetryEvent[]) {
  const bench = new Set(benchStates().flatMap((s) => s.cells.flatMap((c) => [...(c.run ? [c.run] : []), ...c.failed])));
  const starts = of(ev, "run.start").filter((s) => s.policy && !bench.has(s.run));
  const runs = runNumbers(ev, starts.map((s) => s.run));
  // as in `--by-variant`: harness failures, steered and polluted runs say nothing about the setup
  const counted = runs.filter((r) => !isHarnessFailure(r.status) && r.status !== "error" && !r.steered && !r.polluted);
  console.log(renderZones(zoneReport(starts, counted)));
  const left = runs.length - counted.length;
  if (left) console.log(`${left} run(s) with a harness failure, a person stepping in or a polluted context are not counted`);
}

export function reportRuns(ev: TelemetryEvent[], runs: string[]) {
  runs.forEach((run) => {
    // an outcome is recorded long after the run, and is not a stage's (`jig outcomes` shows it)
    const r = ev.filter((e): e is Exclude<TelemetryEvent, { span: "outcome" }> => e.run === run && e.span !== "outcome");
    const end = of(r, "run.end")[0];
    const head = r[0];
    console.log(`\nrun ${run}  variant=${head.variant} topo=${head.topo ?? "-"} fp=${head.fp} task=${head.task}  ${end ? `${end.status} ${(end.ms / 1000).toFixed(1)}s tokens=${short(end.tokens_total)}` : "(no end)"}`);
    for (const st of of(r, "stage.end")) {
      const s = r.filter((e) => e.stage === st.stage && (e.visit ?? 1) === (st.visit ?? 1));
      const turns = of(s, "turn");
      const kinds = turns.reduce((a, t) => add(a, t.tool_calls_by_kind), {} as Record<string, number>);
      const perms = turns.reduce((a, t) => add(a, t.permissions), {} as Record<string, number>);
      const tools = of(s, "tool").reduce((a, t) => add(a, { [`${t.server}__${t.tool}:${t.status}`]: 1 }), {} as Record<string, number>);
      const ctx = turns.find((t) => t.round === 1)?.context_start;
      const name = (st.visit ?? 1) > 1 ? `${st.stage}.${st.visit}` : st.stage;
      console.log(
        `  ${name} [${st.harness}] ${st.status}  rounds=${st.rounds} tokens=${short(st.tokens_total)} ${(st.ms / 1000).toFixed(1)}s  diff=${st.files_changed}f +${st.lines_added}/-${st.lines_deleted}` +
          `${ctx ? ` context@start=${short(ctx)}` : ""}${st.context && st.context !== "unknown" ? ` (${st.context})` : ""}${st.next && st.next !== "end" ? ` → ${st.next}` : ""}${st.interventions ? `  steered×${st.interventions}` : ""}`,
      );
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
  // a run whose context guard flagged any stage saw something outside the config
  const polluted = new Set(of(ev, "stage.end").flatMap((s) => (s.context === "polluted" ? [s.run] : [])));
  // a run a person stepped into says something about the person, not only about the config
  const steered = new Set(ends.filter(isSteered).map((e) => e.run));
  console.log("variant                    topo          runs  pass   tokens(mean)  time(mean)  rounds(mean)  hidden-fail  harness-fail  polluted  steered");
  for (const [v, all] of by) {
    // runs where the harness failed (quota, timeout, crash) say nothing about the config
    const rs = all.filter((r) => !isHarnessFailure(r.status) && !polluted.has(r.run) && !steered.has(r.run));
    const ids = new Set(rs.map((r) => r.run));
    const stages = of(ev, "stage.end").filter((s) => ids.has(s.run));
    const hidden = of(ev, "gate").filter((g) => ids.has(g.run) && g.visibility === "hidden" && g.status === "fail").length;
    console.log(
      `${v.padEnd(26)} ${[...new Set(all.map((r) => r.topo ?? "-"))].join(",").padEnd(12)}  ${String(rs.length).padStart(4)}  ${(mean(rs.map((r) => (r.status === "pass" ? 1 : 0))) * 100).toFixed(0).padStart(3)}%  ${short(Math.round(mean(rs.map((r) => r.tokens_total)))).padStart(12)}  ${(mean(rs.map((r) => r.ms)) / 1000).toFixed(1).padStart(9)}s  ${mean(stages.map((s) => s.rounds)).toFixed(2).padStart(12)}  ${String(hidden).padStart(11)}  ${String(all.filter((r) => isHarnessFailure(r.status)).length).padStart(12)}  ${String(all.filter((r) => polluted.has(r.run)).length).padStart(8)}  ${String(all.filter((r) => steered.has(r.run)).length).padStart(7)}`,
    );
  }
  const topos = new Set(ends.map((e) => e.topo ?? "-"));
  if (topos.size > 1) console.log(`\nwarning: ${topos.size} topologies in this table; only rows with the same topo are comparable.`);
  console.log("\n(PoC: means only. Confidence intervals and paired comparison are planned for M4.)");
}
