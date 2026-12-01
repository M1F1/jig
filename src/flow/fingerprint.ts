// A config's fingerprints: `fp`, what telemetry and benchmark states identify a config by, and `bfp`,
// its behaviour without the shadow checks (docs/specs/evidence-fp.md). Both read the prose and rubric
// files the config names.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Factory, Loaded, SlotRef, Stage } from "./config.ts";
import { JUDGE } from "./judge.ts";
import { type Plugin, resolveCheck } from "./plugins.ts";
import { canonical, sha } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "./root.ts";

const VERSION = JSON.parse(readFileSync(join(JIG_ROOT, "package.json"), "utf8")).version as string;

/** Edge: the hash of the full config (experiments and `trace` left out), its plugins, prose and rubrics. */
export function fingerprint(l: Loaded, plugins: Map<string, Plugin>): string {
  const { experiments: _e, trace: _t, ...cfg } = l.cfg;
  const used = [...new Set(Object.values(cfg.slots).flatMap((g) => Object.values(g).map((r) => r.plugin)))].sort();
  const pl = used.map((id) => (id === "identity" || id === JUDGE ? id : `${id}@${plugins.get(id)?.manifest.version}#${plugins.get(id)?.hash}`));
  // prose is part of the config: hash its content, not its path
  const prose = Object.fromEntries(
    Object.entries(cfg.workflow).map(([id, s]) => [id, s.prose ? sha(readFileSync(resolve(l.dir, s.prose), "utf8")).slice(0, 12) : null]),
  );
  // so is a judge's rubric (nothing is added without a judge: other fingerprints stay as they were)
  const rubrics = Object.entries(cfg.slots).flatMap(([g, slots]) =>
    Object.entries(slots).flatMap(([n, ref]): [string, string | null][] => {
      if (ref.plugin !== JUDGE) return [];
      const file = resolveCheck(l.cfg, plugins, `${g}.${n}`, l.dir).judge!.rubric;
      return [[`${g}.${n}`, existsSync(file) ? sha(readFileSync(file, "utf8")).slice(0, 12) : null]]; // `jig check` reports a missing one
    }),
  );
  return sha(canonical({ jig: VERSION, cfg, plugins: pl, prose, ...(rubrics.length ? { rubrics: Object.fromEntries(rubrics) } : {}) })).slice(0, 12);
}

/**
 * Pure: whether a slot only measures: its effective role (its own, else its plugin's default) is
 * shadow, and the agent cannot call it. An unknown plugin without a role is not shown to be shadow.
 */
function onlyMeasures(ref: SlotRef, plugins: Map<string, Plugin>): boolean {
  const defaults = plugins.get(ref.plugin)?.manifest.defaults;
  const role = ref.role ?? (ref.plugin === JUDGE ? "shadow" : defaults?.role);
  const visibility = ref.visibility ?? defaults?.visibility;
  // identity is never a tool of the agent
  return role === "shadow" && (visibility !== "agent" || ref.plugin === "identity");
}

/** Pure: the config without the slots that only measure: in `slots` and in every gate list. */
export function withoutShadow(cfg: Factory, plugins: Map<string, Plugin>): Factory {
  const groups = Object.entries(cfg.slots).map(([group, slots]) => {
    const all = Object.entries(slots);
    return { group, all, kept: all.filter(([, ref]) => !onlyMeasures(ref, plugins)) };
  });
  const removed = new Set(groups.flatMap((g) => g.all.filter((s) => !g.kept.includes(s)).map(([name]) => `${g.group}.${name}`)));
  if (!removed.size) return cfg;
  const gated = <T extends { gate: string[] }>(x: T): T => ({ ...x, gate: x.gate.filter((slot) => !removed.has(slot)) });
  const stage = (st: Stage): Stage => ({
    ...gated(st),
    ...(st.swarm ? { swarm: { ...st.swarm, roles: Object.fromEntries(Object.entries(st.swarm.roles).map(([id, role]) => [id, gated(role)])) } } : {}),
  });
  return {
    ...cfg,
    // a group that held only shadow slots goes with them
    slots: Object.fromEntries(groups.filter((g) => g.kept.length || !g.all.length).map((g) => [g.group, Object.fromEntries(g.kept)])),
    workflow: Object.fromEntries(Object.entries(cfg.workflow).map(([id, st]) => [id, stage(st)])),
  };
}

/** Edge: the behaviour fingerprint: `fingerprint` of the config without its shadow checks. */
export const behaviourFingerprint = (l: Loaded, plugins: Map<string, Plugin>) => fingerprint({ ...l, cfg: withoutShadow(l.cfg, plugins) }, plugins);
