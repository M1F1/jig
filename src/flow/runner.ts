// Container runner: pure rules for mounting a stage's world and wrapping its launch.
// No process is started here; the kernel (src/flow/session.ts) does that at the edge.
import { basename, join } from "node:path";
import type { Runner } from "./config.ts";
import type { Launch } from "./harness.ts";

export type MountMode = "ro" | "rw";
export type Bind = { src: string; dst: string; mode: MountMode };
export type ExtraMount = { src: string; readonly?: boolean };

/** The paths a stage's agent needs, as seen from the host. All binds are at the same path. */
export type ContainerPaths = {
  worktree: string;
  stageDir: string;
  gitCommonDir?: string;
  gitDir?: string;
  jigRoot: string;
  /** Real path of jig's node_modules when it is a link to somewhere else. */
  jigModules?: string;
  /** Files the proxy and the kernel append to (live.ndjson, telemetry.jsonl). */
  logs?: string[];
  /** Link targets (workspace.link, harness home credentials): read-only. */
  linked?: string[];
  extra?: ExtraMount[];
  home?: string; // expands "~" in extra mounts
};

/** Pure: the same-path bind list. Duplicates keep the most permissive mode; the result is sorted. */
export function containerMounts(p: ContainerPaths): Bind[] {
  const home = (p.home ?? "").replace(/\/+$/, "");
  const expand = (s: string) => {
    const path = s === "~" ? home : s.startsWith("~/") ? join(home, s.slice(2)) : s;
    return path.replace(/\/+$/, "") || "/";
  };
  const byPath = new Map<string, MountMode>();
  const add = (path: string | undefined, mode: MountMode) => {
    if (!path || path === "/" || path === home) return; // never the root or the user's home itself
    const src = expand(path);
    if (!src || src === "/" || src === home) return;
    if (!byPath.has(src) || mode === "rw") byPath.set(src, mode);
  };
  add(p.worktree, "rw");
  add(p.stageDir, "rw");
  add(p.gitDir, "rw");
  (p.logs ?? []).forEach((f) => add(f, "rw"));
  [p.gitCommonDir, p.jigRoot, p.jigModules, ...(p.linked ?? [])].forEach((d) => add(d, "ro"));
  (p.extra ?? []).forEach((m) => add(m.src, m.readonly === false ? "rw" : "ro"));
  return [...byPath]
    .map(([path, mode]) => ({ src: path, dst: path, mode }))
    .sort((a, b) => (a.src < b.src ? -1 : a.src > b.src ? 1 : 0));
}

export type DockerSpec = {
  name: string;
  image: string;
  network: string;
  uid: number;
  gid: number;
  cwd: string;
  home: string;
  /** Host env names copied in with `-e NAME` (values never reach config or telemetry). */
  env: string[];
  /** Values set explicitly with `-e NAME=value`. */
  launchEnv: Record<string, string>;
  mounts: Bind[];
  command: string[];
};

/** Pure: the full `docker run` argument list for one agent session. */
export function dockerArgs(s: DockerSpec): string[] {
  const flags = [
    "run", "-i", "--rm", "--init",
    "--name", s.name,
    "--user", `${s.uid}:${s.gid}`,
    "--network", s.network,
    "-w", s.cwd,
  ];
  const envs = [...new Set(["HOME", ...Object.keys(s.launchEnv), ...s.env])].sort().flatMap((name) =>
    name === "HOME" ? ["-e", `HOME=${s.home}`] : name in s.launchEnv ? ["-e", `${name}=${s.launchEnv[name]}`] : ["-e", name],
  );
  const mounts = s.mounts.flatMap((m) => ["--mount", `type=bind,src=${m.src},dst=${m.dst}${m.mode === "ro" ? ",readonly" : ""}`]);
  return [...flags, ...envs, ...mounts, s.image, ...s.command];
}

export type McpServerSpec = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };

/** Pure: the launch and MCP servers as they run inside the container. */
export function wrapLaunch(
  launch: Launch,
  mcpServers: McpServerSpec[],
  spec: Omit<DockerSpec, "command">,
): { launch: Launch; mcpServers: McpServerSpec[] } {
  return {
    launch: {
      ...launch,
      cmd: "docker",
      args: dockerArgs({ ...spec, command: [basename(launch.cmd), ...launch.args] }),
    },
    // the harness binary and the MCP runtime come from the image, never from this host
    mcpServers: mcpServers.map((m) => ({ ...m, command: "bun", args: [...m.args], env: m.env.map((e) => ({ ...e })) })),
  };
}

/** Pure: a unique, DNS-safe container name for a stage (and subtask). */
export const containerName = (run: string, stage: string, subtask?: string): string =>
  `jig-${[run, stage, subtask].filter(Boolean).map((s) => s!.replace(/[^a-zA-Z0-9_-]/g, "-")).join("-")}`;

/** Pure: a stage inherits the factory's runner unless it binds its own. */
export const runnerFor = (cfg: Pick<{ runner?: Runner }, "runner">, stage: Pick<{ runner?: Runner }, "runner">): NonNullable<Runner> => stage.runner ?? cfg.runner ?? "host";
