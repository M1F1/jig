import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const JIG_HOME = process.env.JIG_HOME ?? join(homedir(), ".jig");
export const JIG_ROOT = join(import.meta.dir, "..");

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** JSON with sorted keys, so equal configs always hash the same. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/** Find a binary: extra dirs first (e.g. the project's node_modules/.bin), then PATH. */
export const which = (bin: string, extraDirs: string[] = []): string | null =>
  bin.includes("/")
    ? existsSync(bin) ? bin : null
    : (extraDirs.map((d) => join(d, bin)).find(existsSync) ?? Bun.which(bin) ?? null);

/** Project-local tool dirs: node_modules/.bin (JS) and .venv/bin (Python, uv/venv). */
export const binDirs = (...roots: string[]) => roots.flatMap((r) => [join(r, "node_modules/.bin"), join(r, ".venv/bin")]);

/** Replace {name} and {a.b} placeholders. */
export function expand(s: string, vars: Record<string, unknown>): string {
  return s.replace(/\{([a-z_][\w.]*)\}/gi, (m, key: string) => {
    const v = lookup(key, vars);
    return v === undefined ? m : Array.isArray(v) ? v.join(" ") : String(v);
  });
}

/** Resolve a dotted key ("params.cmd") in a nested object. */
const lookup = (key: string, vars: Record<string, unknown>) =>
  key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], vars);

/** Expand a command template. A whole-argument "{params.x}" that is an array becomes several arguments. */
export const expandArgs = (args: string[], vars: Record<string, unknown>): string[] =>
  args.flatMap((a) => {
    const whole = /^\{([a-z_][\w.]*)\}$/i.exec(a);
    const v = whole ? lookup(whole[1], vars) : undefined;
    return Array.isArray(v) ? expandArgs(v.map(String), vars) : [expand(a, vars)];
  });

/** Edge: link project paths that exist there and not in the worktree (untracked: node_modules, .venv). */
export function linkWorkspace(project: string, wt: string, paths: string[]): string[] {
  const linked = paths.filter((p) => existsSync(join(project, p)) && !existsSync(join(wt, p)));
  linked.forEach((p) => {
    mkdirSync(dirname(join(wt, p)), { recursive: true });
    symlinkSync(join(project, p), join(wt, p));
  });
  return linked;
}

/** Pure: `git add` for a stage's handoff: everything except the linked paths. */
export const addArgs = (linked: string[]) => ["add", "-A", "--", ".", ...linked.map((p) => `:(exclude)${p}`)];

export function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=jig", "-c", "user.email=jig@localhost", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  return r.stdout.trim();
}

/** First x.y[.z] found in a version string. */
export function parseVersion(s: string): number[] | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

/** Minimal range check: space-separated comparators like ">=9 <10", "=2.4.2", "2.4.2". */
export function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  return range
    .split(/\s+/)
    .filter(Boolean)
    .every((c) => {
      const m = /^(>=|<=|>|<|=)?(.+)$/.exec(c)!;
      const want = parseVersion(m[2].includes(".") ? m[2] : `${m[2]}.0.0`);
      if (!want) return false;
      const d = cmp(v, want);
      return { ">=": d >= 0, "<=": d <= 0, ">": d > 0, "<": d < 0, "=": d === 0 }[m[1] ?? "="]!;
    });
}

export const short = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n));
