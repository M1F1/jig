// The lock (docs/specs/compose.md): what a factory does not pin, as found on a machine. Pure:
// the lock's format and its comparison with another reading of the machine. `lock-run.ts` reads the machine.
import { z } from "zod";
import { canonical } from "@jig/contracts/util.ts";

/** What `jig flow lock` writes. A value jig could not find is "missing". */
export const Lock = z
  .object({
    lock: z.literal(1),
    jig: z.string(),
    /** per harness a host stage uses: the adapter's binary version and the agent's version */
    harnesses: z.record(z.string(), z.object({ adapter: z.string(), agent: z.string() }).strict()).default({}),
    /** per stage with a `model` option: what the config asks for, and the id the harness reports (live sessions only) */
    models: z.record(z.string(), z.object({ configured: z.string(), reported: z.string() }).strict()).default({}),
    plugins: z.record(z.string(), z.object({ version: z.string(), hash: z.string() }).strict()).default({}),
    /** the imported files (not the root), by their path from the root's directory */
    modules: z.record(z.string(), z.string()).default({}),
    /** docker runner images, by name: their digest */
    images: z.record(z.string(), z.string()).default({}),
  })
  .strict();
export type Lock = z.infer<typeof Lock>;

export const MISSING = "missing";

/** Pure: the lock as the file holds it: keys in a fixed order, one entry per line. */
export const lockText = (lock: Lock): string => `${JSON.stringify(JSON.parse(canonical(lock)), null, 2)}\n`;

/** Pure: a lock file's text → the lock, or what is wrong with it. */
export function parseLock(text: string): { lock: Lock; problem?: undefined } | { lock?: undefined; problem: string } {
  try {
    const r = Lock.safeParse(JSON.parse(text));
    return r.success ? { lock: r.data } : { problem: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
  } catch (e) {
    return { problem: (e as Error).message };
  }
}

const flatten = (v: unknown, at: string[] = []): [string, string][] =>
  v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => flatten(x, [...at, k])) : [[at.join("."), String(v)]];

/** Pure: a lock as a flat map: `plugins.ruff.version` → `1.2.0`. */
export const flat = (lock: Lock): Record<string, string> => Object.fromEntries(flatten({ ...lock, lock: undefined }).filter(([k]) => k !== "lock"));

export type Difference = { key: string; locked?: string; now?: string };

// What the locked machine had and this one has not, matters only for these: a variant may use
// other harnesses, plugins, models and images, but the jig version and the imported files are the factory's own.
const OWN = ["jig", "modules."];

/**
 * Pure: how the machine (`now`, read for the config at hand) differs from the lock. A value that
 * changed, one the lock lacks, and (for the jig version and the modules) one the machine lacks.
 */
export function compareLock(lock: Lock, now: Lock): Difference[] {
  const [a, b] = [flat(lock), flat(now)];
  const own = (k: string) => OWN.some((p) => k === p || k.startsWith(p));
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap((key) => {
    const [locked, current] = [a[key], b[key]];
    if (locked === current) return [];
    if (current === undefined && !own(key)) return [];
    return [{ key, ...(locked === undefined ? {} : { locked }), ...(current === undefined ? {} : { now: current }) }];
  });
}

/** Pure: one line per difference. */
export const renderDifferences = (ds: Difference[]): string[] =>
  ds.map((d) => (d.locked === undefined ? `${d.key}: not in the lock (now ${d.now})` : d.now === undefined ? `${d.key}: locked as ${d.locked}, now gone` : `${d.key}: locked ${d.locked}, now ${d.now}`));

/** Pure: what a person can do about a value that is missing. */
export function hints(lock: Lock): string[] {
  const miss = (k: string) => flat(lock)[k] === MISSING;
  return [
    ...Object.keys(lock.harnesses).flatMap((h) => [
      ...(miss(`harnesses.${h}.adapter`) ? [`harnesses.${h}.adapter is missing: install the harness (jig flow check shows how)`] : []),
      ...(miss(`harnesses.${h}.agent`) ? [`harnesses.${h}.agent is missing: this harness reports its version over ACP only (the live part of jig flow check shows it)`] : []),
    ]),
    ...(Object.keys(lock.models).length ? ["models.*.reported is missing: the harness reports the model id only in a live session; jig flow lock does not open one"] : []),
    ...Object.keys(lock.plugins).filter((p) => miss(`plugins.${p}.version`)).map((p) => `plugins.${p} is missing: no plugin has this id (plugin_dirs)`),
    ...Object.keys(lock.images).filter((i) => lock.images[i] === MISSING).map((i) => `images.${i} is missing: not local; docker pull ${i} (jig never pulls or builds)`),
  ];
}
