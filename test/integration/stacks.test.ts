// Stacks (docs/specs/stacks.md) on a real docker daemon: the commands, two ups at once, a missing image,
// and runs of the scripted agent beside a running system. Only local images; nothing is ever pulled.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { initStack } from "../../src/context/stack-init.ts";
import { onboard } from "../../src/context/workspace-run.ts";
import { resolveFactory } from "../../src/flow/config.ts";
import { runWorkflow } from "../../src/flow/run.ts";
import { answerStack, downStack, listUps, readState, refreshStack, stateFile, upStack } from "../../src/flow/stack-run.ts";
import { type LiveEvent, readLive } from "@jig/contracts/live.ts";
import { readEvents, TELEMETRY } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "../../src/flow/root.ts";

const IMAGES = ["httpd:2", "postgres:16"];
const quiet = (args: string[]) => spawnSync("docker", args, { stdio: "ignore", timeout: 20_000 }).status === 0;
const ready = () => quiet(["info"]) && quiet(["compose", "version"]) && IMAGES.every((i) => quiet(["image", "inspect", i]));
const docker = ready() ? describe : describe.skip;

const write = (root: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([f, text]) => {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  });

/** A repo with a page httpd serves and a smoke script that asks for it, onboarded into a project with one stack. */
function project(name: string, o: { smoke?: string; image?: string } = {}) {
  const repo = mkdtempSync(join(tmpdir(), `jig-stack-${name}-`));
  git(repo, ["init", "-q", "-b", "main"]);
  write(repo, { "site/index.html": "hello from the stack\n", "smoke.sh": o.smoke ?? 'curl -fsS "$JIG_STACK_WEB_URL/index.html" | grep -q hello\n' });
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "init"]);
  const { dir } = onboard(JIG_HOME, name, [repo]);
  const id = (JSON.parse(readFileSync(join(dir, "map.json"), "utf8")) as { repos: { id: string }[] }).repos[0].id;
  write(join(dir, "stacks", "local"), {
    "compose.yaml": stringify({
      services: {
        web: { image: o.image ?? "httpd:2", volumes: [`{worktree:${id}}/site:/usr/local/apache2/htdocs`] },
        db: { image: "postgres:16", environment: { POSTGRES_HOST_AUTH_METHOD: "trust", POSTGRES_USER: "app", POSTGRES_DB: "app" } },
      },
    }),
    "stack.yaml": stringify({
      services: { web: { port: 80, kind: "http", health: "/index.html" }, db: { port: 5432, kind: "postgres", user: "app", database: "app" } },
      smoke: [{ repo: id, command: "sh smoke.sh" }],
      up_timeout: "90s",
    }),
  });
  return { repo, ref: `${name}/local`, dir };
}

const jig = (args: string[]) => {
  const r = spawnSync(process.execPath, [join(JIG_ROOT, "src/cli/cli.ts"), ...args], { encoding: "utf8", env: { ...process.env, JIG_HOME }, timeout: 180_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

const leftovers = (ref: string) => {
  const prefix = `jig-${ref.replace("/", "-")}-`;
  const names = (args: string[]) => spawnSync("docker", args, { encoding: "utf8" }).stdout.split("\n").filter((n) => n.startsWith(prefix));
  return [...names(["ps", "-a", "--format", "{{.Names}}"]), ...names(["network", "ls", "--format", "{{.Name}}"])];
};

async function launch(ref: string, repo: string, prompt: string) {
  const raw = {
    version: 1,
    slots: { stack: { smoke: { plugin: "stack-smoke" } } },
    workflow: { implement: { harness: "fake", prompt, allow_kinds: ["read", "edit", "other"], stack: ref, gate: ["stack.smoke"], max_rounds: 2 } },
  };
  const fdir = mkdtempSync(join(tmpdir(), "jig-stack-factory-"));
  const factory = join(fdir, "factory.yaml");
  writeFileSync(factory, stringify(raw));
  const r = await runWorkflow({ l: { cfg: resolveFactory(raw).cfg!, dir: fdir, path: factory, variant: "base" }, project: repo, task: prompt, quiet: true });
  const events: LiveEvent[] = readLive(join(JIG_HOME, "runs", r.run));
  return { r, events };
}

const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));

docker("stacks on docker", () => {
  test("up, status, logs and down; two ups of one stack do not collide", () => {
    const p = project("stackcli");
    try {
      const first = jig(["stack", "up", p.ref]);
      expect(first.out).toContain("is up");
      const second = jig(["flow", "stack", "up", p.ref]);
      expect(second.code).toBe(0);
      const ups = listUps(JIG_HOME, p.ref);
      expect(ups).toHaveLength(2);
      expect(ups[0].ports.web).not.toBe(ups[1].ports.web);
      const status = jig(["stack", "status", p.ref]);
      expect(status.out).toContain("web: running");
      expect(status.out).toContain("health: ok");
      const logs = jig(["stack", "logs", p.ref, "db", "--tail", "5"]);
      expect(logs.code).toBe(0);
      expect(logs.out).toContain("database system");
      expect(jig(["stack", "down", p.ref]).code).toBe(0);
      expect(listUps(JIG_HOME, p.ref)).toHaveLength(0);
      expect(leftovers(p.ref)).toEqual([]);
    } finally {
      jig(["stack", "down", p.ref]);
    }
  }, 240_000);

  test("a missing image stops up with the hint", () => {
    const p = project("stackmissing", { image: "jig-no-such-image:1" });
    const r = jig(["stack", "up", p.ref]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("docker pull jig-no-such-image:1");
    expect(listUps(JIG_HOME, p.ref)).toHaveLength(0);
  }, 60_000);

  test("a run with stack: the prompt section, stack__http and stack__sql, stack.smoke, and the stack down after", async () => {
    const p = project("stackrun");
    const http = enc({ service: "web", method: "GET", path: "/index.html" });
    const sql = enc({ service: "db", query: "select 41 + 1 as answer" });
    const { r, events } = await launch(p.ref, p.repo, `STACK=http:${http} STACK=sql:${sql} STACK=logs:${enc({ service: "web" })}`);
    expect(r.status).toBe("pass");
    const notes = git(p.repo, ["show", `jig/${r.run}/implement:NOTES.md`]);
    expect(notes).toContain("## Running system");
    expect(notes).toContain("hello from the stack");
    expect(notes).toContain("42");
    expect(events.find((e) => e.e === "stack.up")).toMatchObject({ ok: true, services: ["web", "db"] });
    expect(events.some((e) => e.e === "stack.down")).toBe(true);
    expect(events.filter((e) => e.e === "tool" && e.server === "stack" && e.status === "ok")).toHaveLength(3);
    expect(events.find((e) => e.e === "gate")).toMatchObject({ slot: "stack.smoke", status: "pass" });
    expect(readEvents(TELEMETRY).find((e) => e.span === "stage.end" && e.run === r.run)).toMatchObject({ stack_ok: true });
    expect(leftovers(p.ref)).toEqual([]);
  }, 180_000);

  test("a failing smoke command sends its output and the logs back", async () => {
    const p = project("stackfail", { smoke: "echo contract drifted; exit 3\n" });
    const { r, events } = await launch(p.ref, p.repo, "do it");
    expect(r.status).toBe("fail_gate");
    const feedback = events.find((e) => e.e === "prompt" && e.why === "gates");
    expect(feedback?.e === "prompt" && feedback.text).toContain("contract drifted");
    expect(feedback?.e === "prompt" && feedback.text).toContain("--- logs of web");
    expect(leftovers(p.ref)).toEqual([]);
  }, 180_000);

  test("builds are skipped for a tree already built, restart keeps the address, and an agent's network reaches the services", async () => {
    const p = project("stackbuild", { image: "jig-test-stack:jig" });
    const log = join(mkdtempSync(join(tmpdir(), "jig-stack-builds-")), "builds");
    const def = join(p.dir, "stacks", "local", "stack.yaml");
    const id = (JSON.parse(readFileSync(join(p.dir, "map.json"), "utf8")) as { repos: { id: string }[] }).repos[0].id;
    // the project's own build command: here it only names a local image, nothing is pulled
    writeFileSync(def, `${readFileSync(def, "utf8")}builds:\n  - {repo: ${id}, image: "jig-test-stack:jig", command: "docker tag httpd:2 jig-test-stack:jig && echo x >> ${log}"}\n`);
    const up = await upStack({ home: JIG_HOME, ref: p.ref, by: "hand", agentNetwork: "internal" });
    if (!up.ok) throw new Error(up.error);
    const file = stateFile(up.state);
    const attached = () => spawnSync("docker", ["network", "inspect", up.state.network!, "--format", "{{len .Containers}} {{.Internal}}"], { encoding: "utf8" }).stdout.trim();
    try {
      expect(attached()).toBe("2 true");
      const port = up.state.ports.web;
      expect(await answerStack(file, "restart", { service: "web", rebuild: true })).toMatchObject({ ok: true });
      expect(readState(file).ports.web).toBe(port);
      expect(attached()).toBe("2 true");
      expect(readFileSync(log, "utf8")).toBe("x\n"); // the same tree: not built again
      write(p.repo, { "site/new.html": "changed\n" });
      await refreshStack(file);
      expect(readState(file).error).toBeUndefined();
      expect(readFileSync(log, "utf8")).toBe("x\nx\n");
      expect((await answerStack(file, "http", { service: "web", method: "GET", path: "/new.html" })).text).toContain("changed");
      expect(await answerStack(file, "restart", { service: "db", rebuild: true })).toMatchObject({ ok: false });
    } finally {
      const tags = Object.values((readState(file).doc as { services: Record<string, { image: string }> }).services).map((s) => s.image);
      await downStack(readState(file));
      spawnSync("docker", ["rmi", "jig-test-stack:jig", ...tags.filter((t) => t.startsWith("jig-test-stack:"))], { stdio: "ignore" });
    }
    expect(leftovers(p.ref)).toEqual([]);
  }, 180_000);

  test("a stack that does not come up is a stack_error with the logs in the run's directory", async () => {
    const p = project("stackbroken", { image: "jig-no-such-image:1" });
    const { r, events } = await launch(p.ref, p.repo, "do it");
    expect(r.status).toBe("stack_error");
    expect(events.some((e) => e.e === "prompt")).toBe(false);
    expect(existsSync(join(JIG_HOME, "runs", r.run, "implement", "stack-error.log"))).toBe(true);
  }, 60_000);
});

describe("jig context stack init", () => {
  test("writes a draft into the workspace and the map lists it", () => {
    const repo = mkdtempSync(join(tmpdir(), "jig-stack-init-"));
    git(repo, ["init", "-q", "-b", "main"]);
    write(repo, { Dockerfile: "FROM httpd:2\nEXPOSE 80\n", Makefile: "image:\n\tdocker build -t demo:jig .\n" });
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "init"]);
    const { dir } = onboard(JIG_HOME, "stackinit", [repo]);
    const draft = initStack(JIG_HOME, "stackinit", "local");
    expect(readFileSync(join(draft.dir, "stack.yaml"), "utf8")).toContain("make image");
    expect(readFileSync(join(dir, "MAP.md"), "utf8")).toContain("`stackinit/local`");
    expect(() => initStack(JIG_HOME, "stackinit", "local")).toThrow("--force");
  });
});
