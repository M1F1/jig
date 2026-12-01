// The environment a run ran in: system, runtime, tools, harness and check binaries, container.
// The full record stays next to the run (env.json). Telemetry gets identifiers only (os, arch,
// jig version) and a hash of the record, so runs from different environments can be told apart.
// Never recorded: host name, user name, paths, environment variables.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { type Factory, isHumanStage, isIdentityStage, parseHarness } from "./config.ts";
import { HARNESSES } from "./harness.ts";
import type { Plugin } from "./plugins.ts";
import { runnerFor } from "./runner.ts";
import { canonical, sha, which } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "./root.ts";

export type Env = {
  os: string; os_release: string; arch: string; cpus: number; memory_gb: number;
  container: string; // none | docker | podman | <JIG_CONTAINER>, or docker when a stage uses one
  image?: string; // id of a docker runner's local image; a different image is a different env
  jig: string; bun: string;
  tools: Record<string, string>; // binary → version (first version-looking token), "missing" when not found
  harnesses: Record<string, string>; // harness id → version
};

export const versionOf = (bin: string, args = ["--version"], dirs: string[] = []): string => {
  const exe = which(bin, dirs);
  if (!exe) return "missing";
  const r = spawnSync(exe, args, { encoding: "utf8", timeout: 10_000 });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`.match(/\d+\.\d+(\.\d+)?(-[\w.]+)?/)?.[0] ?? "unknown";
};

const container = () =>
  process.env.JIG_CONTAINER ?? (existsSync("/.dockerenv") ? "docker" : existsSync("/run/.containerenv") ? "podman" : "none");

/** Edge: the local image id, an identifier only (never a tag with content or a path). */
const imageId = (image: string): string => {
  const r = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim().split("\n")[0] || "unknown" : "missing";
};

/** Edge: look at the machine (versions of what this config uses). */
export function captureEnv(cfg: Factory, plugins: Map<string, Plugin>, dirs: string[]): Env {
  const stages = Object.values(cfg.workflow).flatMap((st) => [st, ...Object.values(st.swarm?.roles ?? {}).map((r) => ({ ...st, harness: r.harness ?? st.harness }))]);
  const harnessIds = [...new Set(stages.filter((st) => !isHumanStage(st) && !isIdentityStage(st)).map((st) => parseHarness(st.harness).id))];
  const used = new Set(Object.values(cfg.slots).flatMap((g) => Object.values(g).map((s) => s.plugin)));
  const bins = [...new Set(["git", ...[...plugins.values()].filter((p) => used.has(p.manifest.id)).flatMap((p) => p.manifest.requires.map((r) => r.bin))])].sort();
  const dockerStage = Object.values(cfg.workflow).find((st) => runnerFor(cfg, st) !== "host");
  const image = dockerStage ? runnerFor(cfg, dockerStage) : "host";
  const imageName = image === "host" ? undefined : image.docker.image;
  return {
    os: platform(), os_release: release(), arch: arch(), cpus: cpus().length, memory_gb: Math.round(totalmem() / 2 ** 30),
    container: imageName ? "docker" : container(),
    ...(imageName ? { image: imageId(imageName) } : {}),
    jig: JSON.parse(readFileSync(join(JIG_ROOT, "package.json"), "utf8")).version,
    bun: Bun.version,
    tools: Object.fromEntries(bins.map((b) => [b, versionOf(b, ["--version"], dirs)])),
    harnesses: Object.fromEntries(harnessIds.map((h) => [h, HARNESSES[h] ? versionOf(HARNESSES[h].bin, ["--version"], dirs) : "unknown"])),
  };
}

/** Pure: the environment's id: same tools, versions and system → same id (hardware size excluded). */
export const envId = ({ cpus: _c, memory_gb: _m, ...e }: Env) => `e${sha(canonical(e)).slice(0, 11)}`;
