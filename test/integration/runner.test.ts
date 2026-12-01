// The container runner, exercised through a real docker daemon (no mocked processes).
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { resolveFactory } from "../../src/flow/config.ts";
import { type Live, type LiveEvent, readLive } from "@jig/contracts/live.ts";
import { runWorkflow } from "../../src/flow/run.ts";
import { statsOf } from "@jig/contracts/stats.ts";
import { git } from "@jig/contracts/util.ts";

const IMAGE = process.env.JIG_TEST_IMAGE ?? "oven/bun:1.4.4-debian";

/** Skip only when docker or the image is unavailable; here both are present, so these really run. */
const ready = () => {
  const info = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 20_000 });
  if (info.status !== 0) return false;
  const image = spawnSync("docker", ["image", "inspect", IMAGE], { encoding: "utf8", timeout: 20_000 });
  return image.status === 0;
};
const docker = ready() ? describe : describe.skip;

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-docker-repo-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

const workflow = (prompt: string, gate = false) => ({
  version: 1,
  slots: gate ? { policy: { notes: { plugin: "command", visibility: "agent", params: { cmd: ["test", "-s", "{cwd}/NOTES.md"] } } } } : {},
  runner: { docker: { image: IMAGE, network: "none" } },
  workflow: {
    implement: {
      harness: "fake",
      prompt,
      allow_kinds: ["read", "edit", "other"],
      ...(gate ? { gate: ["policy.notes"] } : {}),
    },
  },
});

const launch = async (raw: ReturnType<typeof workflow>, project: string, events: LiveEvent[]) => {
  const fdir = mkdtempSync(join(tmpdir(), "jig-docker-factory-"));
  const factory = join(fdir, "factory.yaml");
  writeFileSync(factory, stringify(raw));
  const cfg = resolveFactory(raw).cfg!;
  return runWorkflow({
    l: { cfg, dir: fdir, path: factory, variant: "base" },
    project,
    task: raw.workflow.implement.prompt,
    quiet: true,
    attach: (live: Live) => live.subscribe((e) => events.push(e)),
  });
};

docker("running a stage in a container", () => {
  test("the agent's work reaches the worktree and its proxy call reaches the live log", async () => {
    const project = repo();
    const events: LiveEvent[] = [];
    const r = await launch(workflow("MCP container task", true), project, events);
    expect(r.status).toBe("pass");
    // the fake agent wrote inside the container; the host sees the commit on the stage branch
    const notes = git(project, ["show", `jig/${r.run}/implement:NOTES.md`]);
    expect(notes).toContain("PROMPT:");
    expect(notes).toContain("MCP container task");
    // the proxy ran inside the container and appended its tool call to the mounted live log
    // read from the finished run's log, not the subscription (which polls the file and can lag under load)
    expect(statsOf(readLive(join(process.env.JIG_HOME!, "runs", r.run))).stages[0].jig.check__policy_notes).toMatchObject({ calls: 1 });
    const env = JSON.parse(readFileSync(join(process.env.JIG_HOME!, "runs", r.run, "env.json"), "utf8"));
    expect(env).toMatchObject({ container: "docker", image: expect.any(String) });
  }, 90_000);

  test("the runner's env names reach the agent; under subscription an API key never does", async () => {
    process.env.JIG_TEST_TOKEN = "tok-1";
    process.env.ANTHROPIC_API_KEY = "sk-test";
    try {
      const project = repo();
      const raw = workflow("ENV=JIG_TEST_TOKEN ENV=ANTHROPIC_API_KEY");
      (raw.runner.docker as Record<string, unknown>).env = ["JIG_TEST_TOKEN", "ANTHROPIC_API_KEY"];
      const r = await launch(raw, project, []);
      expect(r.status).toBe("pass");
      const notes = git(project, ["show", `jig/${r.run}/implement:NOTES.md`]);
      expect(notes).toContain("ENV JIG_TEST_TOKEN=tok-1");
      expect(notes).toContain("ENV ANTHROPIC_API_KEY=<unset>");
    } finally {
      delete process.env.JIG_TEST_TOKEN;
      delete process.env.ANTHROPIC_API_KEY;
    }
  }, 90_000);

  test("a direct write outside the worktree does not reach the host, and the run still ends", async () => {
    const project = repo();
    const outside = mkdtempSync(join(tmpdir(), "jig-docker-escape-"));
    const leak = join(outside, "leaked.txt");
    const events: LiveEvent[] = [];
    const r = await launch(workflow(`ESCAPE=${leak}`), project, events);
    expect(r.status).toBe("pass");
    expect(existsSync(leak)).toBe(false);
    expect(events.at(-1)?.e).toBe("run.end");
  }, 90_000);
});
