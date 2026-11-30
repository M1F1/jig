// A config's fingerprint: what `fp` in telemetry and benchmark states stands for. It reads the prose
// and rubric files the config names.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Loaded } from "./config.ts";
import { JUDGE } from "./judge.ts";
import { type Plugin, resolveCheck } from "./plugins.ts";
import { JIG_ROOT, canonical, sha } from "./util.ts";

const VERSION = JSON.parse(readFileSync(join(JIG_ROOT, "package.json"), "utf8")).version as string;

/** Edge: the hash of the full config (experiments left out), its plugins, prose and rubrics. */
export function fingerprint(l: Loaded, plugins: Map<string, Plugin>): string {
  const { experiments: _e, ...cfg } = l.cfg;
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
