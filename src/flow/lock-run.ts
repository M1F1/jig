// The lock, at the edge (docs/specs/compose.md): read this machine, write `<factory>.lock`, compare.
// jig never installs or pulls anything to make a lock: what is not found is written as "missing".
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type Loaded, isHumanStage, isIdentityStage, parseHarness } from "./config.ts";
import { versionOf } from "./env.ts";
import { HARNESSES } from "./harness.ts";
import { type Difference, type Lock, MISSING, compareLock, parseLock, lockText } from "./lock.ts";
import { loadPlugins } from "./plugins.ts";
import { runnerFor } from "./runner.ts";
import { JIG_ROOT } from "./root.ts";
import { stackImages } from "./stack-run.ts";
import { JIG_HOME, binDirs, sha } from "@jig/contracts/util.ts";

/** Where a factory's lock is: next to it, with `.lock` added to its name. */
export const lockPath = (factory: string) => `${factory}.lock`;

/** Edge: the digest of a local docker image (its repo digest, else its id); "missing" when it is not local. */
function imageDigest(image: string): string {
  const r = spawnSync("docker", ["image", "inspect", "--format", "{{if .RepoDigests}}{{index .RepoDigests 0}}{{else}}{{.Id}}{{end}}", image], { encoding: "utf8", timeout: 20_000 });
  return r.status === 0 ? r.stdout.trim().split("\n")[0] || MISSING : MISSING;
}

/** Edge: look at this machine, for the config at hand: what the lock would say. */
export function readMachine(l: Loaded, project: string): Lock {
  const plugins = loadPlugins(l.cfg, l.dir);
  const dirs = binDirs(project, JIG_ROOT);
  const stages = Object.entries(l.cfg.workflow);
  const roles = stages.flatMap(([id, st]) => Object.entries(st.swarm?.roles ?? {}).map(([r, role]) => [`${id}/${r}`, { ...st, harness: role.harness ?? st.harness, options: role.options ?? st.options }] as const));
  const agents = [...stages, ...roles].filter(([, st]) => !isHumanStage(st) && !isIdentityStage(st));
  const onHost = agents.filter(([, st]) => runnerFor(l.cfg, st) === "host");
  const harnessIds = [...new Set(onHost.map(([, st]) => parseHarness(st.harness).id))].sort();
  const used = [...new Set(Object.values(l.cfg.slots).flatMap((g) => Object.values(g).map((r) => r.plugin)))].filter((id) => id !== "identity" && id !== "judge").sort();
  // the runners' images, and those the stacks take as they are
  const stacked = [...new Set(stages.flatMap(([, st]) => (st.stack ? [st.stack] : [])))].flatMap((ref) => {
    try {
      return stackImages(JIG_HOME, ref);
    } catch {
      return []; // `jig check` says what is wrong with the stack
    }
  });
  const runners = stages.flatMap(([, st]) => {
    const r = runnerFor(l.cfg, st);
    return r === "host" ? [] : [r.docker.image];
  });
  const images = [...new Set([...runners, ...stacked])].sort();
  const root = basename(l.path);
  return {
    lock: 1,
    jig: JSON.parse(readFileSync(join(JIG_ROOT, "package.json"), "utf8")).version,
    harnesses: Object.fromEntries(
      harnessIds.map((h) => {
        const a = HARNESSES[h];
        return [h, { adapter: a ? versionOf(a.bin, ["--version"], dirs) : MISSING, agent: a?.versionArgs ? versionOf(a.bin, a.versionArgs, dirs) : MISSING }];
      }),
    ),
    models: Object.fromEntries(agents.flatMap(([id, st]) => (st.options.model === undefined ? [] : [[id, { configured: st.options.model, reported: MISSING }]]))),
    plugins: Object.fromEntries(used.map((id) => [id, { version: plugins.get(id)?.manifest.version ?? MISSING, hash: plugins.get(id)?.hash ?? MISSING }])),
    modules: Object.fromEntries((l.sources ?? []).filter((s) => s.file !== root).map((s) => [s.file, s.hash])),
    images: Object.fromEntries(images.map((i) => [i, imageDigest(i)])),
  };
}

/** Edge: write the lock from this machine. */
export function writeLock(l: Loaded, project: string): { path: string; lock: Lock } {
  const lock = readMachine(l, project);
  const path = lockPath(l.path);
  writeFileSync(path, lockText(lock));
  return { path, lock };
}

export type LockStatus = { hash: string; ok: boolean; differences: Difference[]; problem?: string };

/** Edge: the machine against the factory's lock; nothing without a lock file. An unreadable lock counts as a difference. */
export function lockStatus(l: Loaded, project: string): LockStatus | undefined {
  const path = lockPath(l.path);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const hash = sha(text).slice(0, 12);
  const read = parseLock(text);
  if (!read.lock) return { hash, ok: false, differences: [], problem: `${path}: ${read.problem}` };
  const differences = compareLock(read.lock, readMachine(l, project));
  return { hash, ok: differences.length === 0, differences };
}
