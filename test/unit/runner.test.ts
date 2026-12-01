// Pure rules for the container runner: examples (the invariants live in properties.test.ts).
import { describe, expect, test } from "bun:test";
import { resolveFactory } from "../../src/flow/config.ts";
import { fingerprint } from "../../src/flow/run.ts";
import { containerMounts, containerName, dockerArgs, runnerFor, wrapLaunch } from "../../src/flow/runner.ts";

const paths = {
  worktree: "/r/implement/wt",
  stageDir: "/r/implement",
  gitCommonDir: "/repo/.git",
  gitDir: "/repo/.git/worktrees/implement",
  jigRoot: "/jig",
  jigModules: "/jig-modules",
  logs: ["/r/live.ndjson", "/jig-home/telemetry.jsonl"],
  linked: ["/project/node_modules", "/home/me/.codex/auth.json"],
  extra: [
    { src: "~/.config/tool" }, // "~" expands to home, read-only by default
    { src: "/extra", readonly: false },
    { src: "/", readonly: false }, // never the root
  ],
  home: "/home/me",
};

describe("containerMounts", () => {
  test("the stage's world is a sorted list of same-path binds", () => {
    expect(containerMounts(paths)).toEqual([
      { src: "/extra", dst: "/extra", mode: "rw" },
      { src: "/home/me/.codex/auth.json", dst: "/home/me/.codex/auth.json", mode: "ro" },
      { src: "/home/me/.config/tool", dst: "/home/me/.config/tool", mode: "ro" },
      { src: "/jig", dst: "/jig", mode: "ro" },
      { src: "/jig-home/telemetry.jsonl", dst: "/jig-home/telemetry.jsonl", mode: "rw" },
      { src: "/jig-modules", dst: "/jig-modules", mode: "ro" },
      { src: "/project/node_modules", dst: "/project/node_modules", mode: "ro" },
      { src: "/r/implement", dst: "/r/implement", mode: "rw" },
      { src: "/r/implement/wt", dst: "/r/implement/wt", mode: "rw" },
      { src: "/r/live.ndjson", dst: "/r/live.ndjson", mode: "rw" },
      { src: "/repo/.git", dst: "/repo/.git", mode: "ro" },
      { src: "/repo/.git/worktrees/implement", dst: "/repo/.git/worktrees/implement", mode: "rw" },
    ]);
  });

  test("a duplicate keeps the most permissive mode", () => {
    const mounts = containerMounts({ ...paths, linked: [paths.worktree], extra: [{ src: paths.logs[0] }, { src: paths.jigRoot, readonly: false }] });
    expect(mounts.find((m) => m.src === paths.worktree)?.mode).toBe("rw");
    expect(mounts.find((m) => m.src === paths.logs[0])?.mode).toBe("rw");
    expect(mounts.find((m) => m.src === paths.jigRoot)?.mode).toBe("rw");
    expect(mounts.filter((m) => m.src === paths.jigRoot)).toHaveLength(1);
  });

  test("the user's home itself is never mounted, only explicit credentials under it", () => {
    const mounts = containerMounts({ ...paths, extra: [{ src: "/home/me", readonly: false }, { src: "~/", readonly: false }] });
    expect(mounts.some((m) => m.src === paths.home)).toBe(false);
  });
});

describe("dockerArgs", () => {
  test("a full docker run: identity, network, workdir, env, mounts, image, command", () => {
    expect(
      dockerArgs({
        name: "jig-r1-implement",
        image: "oven/bun:1.4.4-debian",
        network: "none",
        uid: 501,
        gid: 20,
        cwd: "/r/implement/wt",
        home: "/r/implement/home",
        env: ["OPENAI_API_KEY", "HOME"], // HOME is deduplicated against the fixed HOME flag
        launchEnv: { XDG_CONFIG_HOME: "/r/implement/home/config" },
        mounts: [
          { src: "/r/implement/wt", dst: "/r/implement/wt", mode: "rw" },
          { src: "/jig", dst: "/jig", mode: "ro" },
        ],
        command: ["bun", "src/proxy.ts", "--x"],
      }),
    ).toEqual([
      "run", "-i", "--rm", "--init",
      "--name", "jig-r1-implement",
      "--user", "501:20",
      "--network", "none",
      "-w", "/r/implement/wt",
      "-e", "HOME=/r/implement/home",
      "-e", "OPENAI_API_KEY",
      "-e", "XDG_CONFIG_HOME=/r/implement/home/config",
      "--mount", "type=bind,src=/r/implement/wt,dst=/r/implement/wt",
      "--mount", "type=bind,src=/jig,dst=/jig,readonly",
      "oven/bun:1.4.4-debian", "bun", "src/proxy.ts", "--x",
    ]);
  });
});

describe("wrapLaunch", () => {
  test("the harness binary is the image's basename and the MCP server runs with bun", () => {
    const wrapped = wrapLaunch(
      { cmd: "/host/node_modules/.bin/opencode2", args: ["acp"], env: { XDG_CONFIG_HOME: "/r/home/config" } },
      [{ name: "jig", command: "/host/.bun/bin/bun", args: ["/jig/src/proxy.ts"], env: [{ name: "JIG_PROXY_CONFIG", value: "/r/proxy.json" }] }],
      {
        name: "jig-r1-implement", image: "img", network: "bridge", uid: 1, gid: 2, cwd: "/r/wt", home: "/r/home",
        env: [], launchEnv: {}, mounts: [{ src: "/r/wt", dst: "/r/wt", mode: "rw" }],
      },
    );
    expect(wrapped.launch.cmd).toBe("docker");
    expect(wrapped.launch.args).toContain("img");
    expect(wrapped.launch.args.slice(-2)).toEqual(["opencode2", "acp"]);
    expect(wrapped.mcpServers).toEqual([{ name: "jig", command: "bun", args: ["/jig/src/proxy.ts"], env: [{ name: "JIG_PROXY_CONFIG", value: "/r/proxy.json" }] }]);
  });
});

describe("runner bindings", () => {
  test("container names are unique per run, stage and subtask", () => {
    expect(containerName("r1", "implement")).toBe("jig-r1-implement");
    expect(containerName("r1", "swarm/a")).toBe("jig-r1-swarm-a");
  });

  test("a stage overrides the factory; otherwise the factory's runner applies", () => {
    const docker = { docker: { image: "img", network: "none" as const, env: [], mounts: [] } };
    expect(runnerFor({}, {})).toBe("host");
    expect(runnerFor({ runner: docker }, {})).toEqual(docker);
    expect(runnerFor({ runner: docker }, { runner: "host" })).toBe("host");
  });

  test("binding a runner changes fp", () => {
    const raw = { version: 1, workflow: { implement: { harness: "fake", prompt: "x" } } };
    const cfg = (r: Record<string, unknown>) => resolveFactory({ ...raw, ...r }).cfg!;
    const fp = (c: ReturnType<typeof cfg>) => fingerprint({ cfg: c, dir: "", path: "", variant: "base" }, new Map());
    expect(fp(cfg({}))).not.toBe(fp(cfg({ runner: { docker: { image: "img" } } })));
  });
});
