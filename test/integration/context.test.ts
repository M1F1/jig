// Onboarding to a project, part 1 (docs/specs/context.md): three repos made here, scanned into a workspace,
// refreshed, served over MCP, turned into a factory, and used by a run with the scripted agent.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { stringify } from "yaml";
import { dryRun } from "../../src/flow/check.ts";
import { loadFactory } from "../../src/flow/config.ts";
import { runRecord } from "../../src/flow/metrics.ts";
import { TELEMETRY, runWorkflow } from "../../src/flow/run.ts";
import { workspaceDir } from "../../src/context/project.ts";
import { listProjects, onboard, refresh, workspaceCommit } from "../../src/context/workspace-run.ts";
import { type LiveEvent, readLive } from "@jig/contracts/live.ts";
import { spawnRpc } from "@jig/contracts/rpc.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "../../src/flow/root.ts";

const tmp = mkdtempSync(join(tmpdir(), "jig-context-test-"));
const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));

const write = (root: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([f, text]) => {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  });

/** Commit as one of several people, `daysAgo` days back. */
const commit = (repo: string, message: string, who = "ann", daysAgo = 3) => {
  const date = `${Math.floor(Date.now() / 1000) - daysAgo * 86_400} +0000`;
  git(repo, ["add", "-A"]);
  const r = spawnSync("git", ["-c", `user.name=${who}`, "-c", `user.email=${who}@example.com`, "commit", "-q", "-m", message], {
    cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  if (r.status !== 0) throw new Error(r.stderr);
};

const CONTRACT = (types: string) => ({ "contract/api.json": '{"v":1}\n', "contract/types.json": types });

/** Two Python repos that share `contract/` (one file drifted), and a clone of the server with one more commit. */
function repos() {
  const cli = join(tmp, "cli");
  const server = join(tmp, "server");
  mkdirSync(cli);
  mkdirSync(server);
  [cli, server].forEach((r) => git(r, ["init", "-q", "-b", "main"]));
  write(cli, {
    ...CONTRACT('{"user":"string"}\n'),
    "pyproject.toml": '[project]\nname = "acme-cli"\ndependencies = ["acme-server>=1"]\n[tool.ruff]\n[tool.mypy]\n',
    Makefile: ".PHONY: lint typecheck test test-watch\nlint:\n\truff check .\ntypecheck:\n\tmypy src\ntest:\n\tpytest -q\ntest-watch:\n\tptw\n",
    ".github/workflows/ci.yml": "on:\n  push:\njobs:\n  check:\n    strategy:\n      matrix:\n        python: ['3.11', '3.12']\n    steps:\n      - run: pytest -q\n",
    "AGENTS.md": "# Rules\nNever edit contract/ by hand: it is generated.\n",
    "src/app.py": "# NOTE: the order of these imports matters\nimport os\n# TODO: split this module\n",
    "src/util.py": "x = 'string with # TODO inside'\n",
    "src/a.py": "a = 0\n",
    "src/b.py": "b = 0\n",
  });
  commit(cli, "init", "ann", 100);
  [1, 2, 3, 4, 5].forEach((n) => {
    write(cli, { "src/a.py": `a = ${n}\n`, "src/b.py": `b = ${n}\n` });
    commit(cli, `change a and b ${n}`, n % 2 ? "ann" : "bob", 50 - n);
  });
  write(cli, { "src/app.py": "import os\n" });
  commit(cli, "fix: crash on start", "ann", 20);
  git(cli, ["revert", "--no-edit", "HEAD"]);

  write(server, {
    ...CONTRACT('{"user":"string","id":"int"}\n'),
    "pyproject.toml": '[project]\nname = "acme-server"\n[tool.pytest.ini_options]\n',
    "server/main.py": "print('hi')\n",
  });
  commit(server, "init", "cy", 90);
  git(server, ["remote", "add", "origin", "https://user:secret@github.com/acme/server.git"]);
  const clone = join(tmp, "server2");
  git(tmp, ["clone", "-q", server, clone]);
  git(clone, ["remote", "set-url", "origin", "https://github.com/acme/server.git"]);
  write(clone, { "server/extra.py": "y = 1\n" });
  commit(clone, "extra", "cy", 2);
  return { cli, server, clone };
}

const r = repos();
const NAME = "acme";
const dir = workspaceDir(JIG_HOME, NAME);
const json = <T>(file: string) => JSON.parse(readFileSync(join(dir, file), "utf8")) as T;

describe("onboard", () => {
  const said: string[] = [];
  const done = onboard(JIG_HOME, NAME, [r.cli, r.server, r.clone], { say: (l) => said.push(l) });
  const map = json<{ repos: { id: string; commands: { run: string; kind: string }[]; docs: string[]; ci: { jobs: string[] }[]; languages: { language: string }[]; remote?: object }[]; sameOrigin: object[]; shared: { a: string; b: string; dir: string; differ: number; identical: number }[]; dependsOn: object[] }>("map.json");
  const insights = json<{ repos: { id: string; markers: { tag: string; source: string }[]; cochange: { a: string; b: string; together: number }[]; fixes: { reverts: object[] } }[] }>("insights.json");

  test("writes the workspace's files, and commits them", () => {
    expect(done.dir).toBe(dir);
    for (const f of ["project.yaml", "map.json", "MAP.md", "map.mmd", "insights.json", "INSIGHTS.md", ".git"]) expect(existsSync(join(dir, f))).toBe(true);
    expect(git(dir, ["log", "--format=%s"]).split("\n")).toEqual(["scan: cli, server, server2"]);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(dir, "project.yaml"), "utf8")).toContain("id: server2");
    expect(listProjects(JIG_HOME).find((p) => p.name === NAME)?.repos.map((x) => x.id)).toEqual(["cli", "server", "server2"]);
  });

  test("the map finds commands, docs, CI, relations and the drift", () => {
    const cli = map.repos.find((x) => x.id === "cli")!;
    expect(cli.commands.filter((c) => c.kind !== "other").map((c) => `${c.kind}:${c.run}`)).toEqual(
      expect.arrayContaining(["lint:make lint", "typecheck:make typecheck", "test:make test", "test:make test-watch", "lint:ruff check .", "typecheck:mypy ."]),
    );
    expect(cli.docs).toEqual(["AGENTS.md"]);
    expect(cli.ci[0].jobs).toEqual(["check"]);
    expect(map.repos.find((x) => x.id === "server")?.remote).toEqual({ host: "github.com", path: "acme/server", name: "origin" }); // no credentials
    expect(map.sameOrigin).toEqual([{ a: "server", b: "server2", remote: "github.com/acme/server", aAhead: 0, bAhead: 1, differ: 1, drifted: ["server/extra.py"] }]);
    const shared = map.shared.filter((s) => s.dir === "contract");
    expect(shared.map((s) => [s.a, s.b, s.identical, s.differ])).toEqual([["cli", "server", 1, 1], ["cli", "server2", 1, 1]]);
    expect(map.dependsOn).toEqual([{ from: "cli", to: "server", via: "acme-server" }, { from: "cli", to: "server2", via: "acme-server" }]);
    const md = readFileSync(join(dir, "MAP.md"), "utf8");
    expect(md).toContain("clones of github.com/acme/server");
    expect(md).toContain("shared directory** `contract/`");
    expect(readFileSync(join(dir, "map.mmd"), "utf8")).toContain("graph LR");
    expect(JSON.stringify(map)).not.toContain("secret");
  });

  test("the insights find markers (not in strings), co-change, the revert and no names", () => {
    const cli = insights.repos.find((x) => x.id === "cli")!;
    expect(cli.markers.map((m) => `${m.tag} ${m.source}`).sort()).toEqual(["NOTE cli:src/app.py:1", "TODO cli:src/app.py:3"]);
    expect(cli.cochange).toEqual([expect.objectContaining({ a: "src/a.py", b: "src/b.py", together: 6 })]);
    expect(cli.fixes.reverts).toHaveLength(1);
    const text = readFileSync(join(dir, "INSIGHTS.md"), "utf8");
    expect(text).toContain("src/a.py and src/b.py changed together in 6 commits");
    for (const who of ["ann", "bob", "cy@"]) expect(text).not.toContain(who);
    expect(said).toEqual([]);
  });

  test("refresh rescans only the repo whose HEAD moved, and says what changed", () => {
    expect(refresh(JIG_HOME, NAME).rescanned).toEqual([]);
    write(r.cli, { "Makefile": `${readFileSync(join(r.cli, "Makefile"), "utf8")}arch:\n\tdepcruise src\n`, "src/new.py": "# FIXME: rename\n" });
    commit(r.cli, "add arch");
    const before = json<{ scanned: Record<string, string> }>("map.json").scanned;
    const out = refresh(JIG_HOME, NAME);
    expect(out.rescanned).toEqual(["cli"]);
    expect(out.changes.join("\n")).toContain("map gained command make arch");
    expect(out.changes.join("\n")).toContain("new insights");
    const after = json<{ scanned: Record<string, string> }>("map.json").scanned;
    expect(after.server).toBe(before.server);
    expect(git(dir, ["log", "--format=%s"]).split("\n")).toEqual(["scan: cli", "scan: cli, server, server2"]);
    expect(refresh(JIG_HOME, NAME).rescanned).toEqual([]);
    // onboarding a repo again adds nothing new, and rescans
    expect(onboard(JIG_HOME, NAME, [r.cli]).dir).toBe(dir);
    expect(json<{ repos: unknown[] }>("map.json").repos).toHaveLength(3);
  });

  test("a path that is not a repo is refused, and a bad name", () => {
    expect(() => onboard(JIG_HOME, "bad name", [r.cli])).toThrow("bad project name");
    expect(() => onboard(JIG_HOME, "other", [tmp])).toThrow("not a git repo");
  });
});

describe("jig context mcp", () => {
  test("answers each tool over stdio", async () => {
    onboard(JIG_HOME, NAME, [r.cli, r.server, r.clone]);
    const mcp = spawnRpc(process.execPath, [join(JIG_ROOT, "src/cli/cli.ts"), "context", "mcp", NAME], { env: { ...(process.env as Record<string, string>) } });
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
      const tools = (await mcp.request("tools/list", {})).tools as { name: string }[];
      expect(tools.map((t) => t.name)).toEqual(["context_overview", "context_repo", "context_insights", "context_search", "context_wiki", "context_flows"]);
      const call = async (name: string, args: object) => (await mcp.request("tools/call", { name, arguments: args })) as { content: { text: string }[]; isError: boolean };
      expect((await call("context_overview", {})).content[0].text).toContain("# Project acme");
      expect((await call("context_repo", { repo: "cli" })).content[0].text).toContain("make lint");
      expect((await call("context_repo", { repo: "zzz" })).isError).toBe(true);
      expect((await call("context_insights", { repo: "cli", kind: "marker", path: "src/app" })).content[0].text).toContain("cli:src/app.py:1");
      expect((await call("context_search", { query: "generated" })).content[0].text).toContain("doc cli:AGENTS.md");
    } finally {
      await mcp.close();
    }
  }, 60_000);
});

describe("flow init --from-context", () => {
  test("writes a factory that passes the static check; the gates are the repo's own commands", async () => {
    const file = join(tmp, "from-context.yaml");
    const out = spawnSync(process.execPath, [join(JIG_ROOT, "src/cli/cli.ts"), "flow", "init", file, "--from-context", NAME, "--repo", "cli", "--harness", "fake"], { encoding: "utf8", env: process.env });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("make lint");
    expect(out.stdout).toContain("found, and left out");
    expect(out.stdout).toContain("make test-watch");
    const l = loadFactory(file);
    const stage = l.cfg.workflow.implement;
    expect(stage).toMatchObject({ harness: "fake", context: NAME });
    expect(stage.gate).toEqual(["quality.lint", "quality.typecheck", "quality.arch", "quality.test"]);
    expect(l.cfg.slots.quality.lint.params).toEqual({ cmd: ["make", "lint"] });
    expect(readFileSync(join(tmp, "from-context.prose.md"), "utf8")).toContain("`AGENTS.md`");
    const findings = await dryRun(l, r.cli);
    expect(findings.filter((f) => !f.ok)).toEqual([]);
    expect(findings.some((f) => f.item === `context ${NAME}`)).toBe(true);
    // a second init does not overwrite, and a repo must be chosen when there are several
    expect(spawnSync(process.execPath, [join(JIG_ROOT, "src/cli/cli.ts"), "flow", "init", join(tmp, "x.yaml"), "--from-context", NAME], { encoding: "utf8", env: process.env }).status).toBe(2);
  }, 60_000);
});

describe("a run with context", () => {
  /** A project to work on, and a factory of one fake stage with `context`. */
  const setup = (stage: Record<string, unknown>) => {
    const project = join(tmp, "work");
    if (!existsSync(project)) {
      mkdirSync(project);
      write(project, { "README.md": "demo\n" });
      git(project, ["init", "-q", "-b", "main"]);
      git(project, ["add", "-A"]);
      git(project, ["commit", "-q", "-m", "init"]);
    }
    const file = join(tmp, `run-${Math.random().toString(36).slice(2)}.yaml`);
    writeFileSync(file, stringify({ version: 1, workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], ...stage } } }));
    return { project, file };
  };
  const run = async (file: string, project: string) => {
    const res = await runWorkflow({ l: loadFactory(file), project, task: "do the thing", quiet: true });
    const events = readLive(join(JIG_HOME, "runs", res.run));
    const of = <K extends LiveEvent["e"]>(e: K) => events.filter((x): x is Extract<LiveEvent, { e: K }> => x.e === e);
    return { res, events, of, telemetry: readEvents(TELEMETRY).filter((e) => e.run === res.run) };
  };

  test("the prompt has the section, the agent has the tools, and calls are counted", async () => {
    const calls = [["overview", {}], ["search", { query: "generated" }], ["insights", { kind: "revert" }], ["repo", { repo: "nope" }]] as const;
    const marks = calls.map(([t, a]) => `CONTEXT=${t}:${enc(a)}`).join(" ");
    const { project, file } = setup({ context: NAME, prompt: `{task} ${marks}` });
    const x = await run(file, project);
    const [prompt] = x.of("prompt");
    expect(prompt.text).toContain("## Project context");
    expect(prompt.text).toContain("# Project acme");
    expect(prompt.text).toContain("context__overview");
    expect(prompt.text.indexOf("## Task")).toBeLessThan(prompt.text.indexOf("## Project context"));
    expect(x.of("stage.start")[0].tools).toEqual(["context__overview", "context__repo", "context__insights", "context__search", "context__wiki", "context__flows", "context__wiki_propose"]);
    const notes = readFileSync(join(x.res.stages[0].worktree, "NOTES.md"), "utf8");
    expect(notes).toContain("TOOL context__overview: # Project acme");
    expect(notes).toContain("TOOL context__search: doc cli:AGENTS.md");
    expect(notes).toContain("TOOL context__insights: - [revert]");
    expect(x.of("tool").map((t) => `${t.server}__${t.tool}:${t.status}`)).toEqual(["context__overview:ok", "context__search:ok", "context__insights:ok", "context__repo:tool_error"]);
    expect(runRecord(x.events)!.metrics.context_calls).toBe(4);
    expect(x.of("run.start")[0].context_commit).toBe(workspaceCommit(dir));
    // telemetry: numbers and identifiers, no map or insight text
    const raw = JSON.stringify(x.telemetry);
    for (const content of ["generated", "AGENTS", "Project acme", "contract"]) expect(raw).not.toContain(content);
    expect(x.telemetry.filter((e) => e.span === "tool" && e.server === "context")).toHaveLength(4);
  }, 120_000);

  test("a stage without context has none of it; the factory's context reaches the agent stages", async () => {
    const plain = setup({});
    const p = await run(plain.file, plain.project);
    expect(p.of("prompt")[0].text).not.toContain("## Project context");
    expect(runRecord(p.events)!.metrics.context_calls).toBe(0);
    expect(p.of("run.start")[0].context_commit).toBeUndefined();

    const { project } = plain;
    const file = join(tmp, "factory-level.yaml");
    writeFileSync(file, stringify({ version: 1, context: NAME, workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"] }, gate: { harness: "identity", prompt: "" } } }));
    const l = loadFactory(file);
    expect(l.cfg.workflow.implement.context).toBe(NAME);
    expect(l.cfg.workflow.gate.context).toBeUndefined();
    const f = await run(file, project);
    expect(f.of("prompt")[0].text).toContain("## Project context");
  }, 120_000);

  test("a project's MCP server is allowed per stage; a missing workspace is a failed check", async () => {
    write(dir, {});
    const project = readFileSync(join(dir, "project.yaml"), "utf8");
    const tracker = join(JIG_ROOT, "examples/demo/upstreams/tracker.py");
    writeFileSync(join(dir, "project.yaml"), `${project.replace(/mcp: \{\}\n?/, "")}mcp:\n  tracker: {command: python3, args: ["${tracker}"], env: []}\n`);
    const { project: work, file } = setup({ context: NAME, mcp: { tracker: ["get_issue"] } });
    const l = loadFactory(file);
    const findings = await dryRun(l, work, { live: true });
    expect(findings.filter((f) => !f.ok)).toEqual([]);
    expect(findings.some((f) => f.item === "mcp tracker upstream" && f.ok)).toBe(true);
    const x = await run(file, work);
    expect(x.of("stage.start")[0].tools).toEqual(expect.arrayContaining(["tracker__get_issue", "context__overview"]));
    expect(x.telemetry.some((e) => e.span === "upstream" && e.server === "tracker" && e.status === "ok")).toBe(true);

    const missing = setup({ context: "nowhere" });
    const bad = await dryRun(loadFactory(missing.file), work);
    expect(bad.find((f) => f.item === "context nowhere")).toMatchObject({ ok: false });
    // a server the project does not have
    const unknown = setup({ context: NAME, mcp: { nope: ["x"] } });
    expect((await dryRun(loadFactory(unknown.file), work)).some((f) => !f.ok)).toBe(true);
  }, 120_000);
});

describe("a cleaner scan (context-tuning)", () => {
  test("a clone with only `upstream` is a clone; releases stay out of hotspots and co-change", () => {
    const app = join(tmp, "tuned");
    mkdirSync(app);
    git(app, ["init", "-q", "-b", "main"]);
    const manifest = (v: string) => `[project]\nname = "tuned"\nversion = "${v}"\n`;
    write(app, { "CHANGELOG.md": "# 0\n", "pyproject.toml": manifest("0.0.0"), "src/ui.py": "x = 0\n", "src/view.py": "y = 0\n" });
    commit(app, "init");
    [1, 2, 3, 4, 5, 6].forEach((n) => {
      write(app, { "src/ui.py": `x = ${n}\n`, "src/view.py": `y = ${n}\n`, "CHANGELOG.md": `# ${n}\n` });
      commit(app, `feat: ${n}`);
      // a release no subject names: only a changelog and a version
      write(app, { "CHANGELOG.md": `# 0.${n}.0\n`, "pyproject.toml": manifest(`0.${n}.0`) });
      commit(app, `0.${n}.0`);
    });
    git(app, ["remote", "add", "origin", "https://github.com/acme/tuned.git"]);
    const clone = join(tmp, "tuned2");
    git(tmp, ["clone", "-q", app, clone]);
    git(clone, ["remote", "rename", "origin", "upstream"]);
    git(clone, ["remote", "set-url", "upstream", "git@github.com:acme/tuned.git"]);

    const { dir: ws } = onboard(JIG_HOME, "tuned", [app, clone]);
    const read = (f: string) => readFileSync(join(ws, f), "utf8");
    const md = read("MAP.md");
    expect(md).toContain("remote: github.com/acme/tuned (upstream)");
    expect(md).toContain("clones of github.com/acme/tuned");
    expect(md).toContain("0 file(s) differ between their HEADs");
    expect(md).toContain("13 commits (6 release commits)");
    expect(md).not.toContain("shared directory");
    const [first] = (JSON.parse(read("insights.json")) as { repos: { hotspots: { path: string }[]; cochange: { a: string; b: string }[] }[] }).repos;
    expect(first.hotspots[0].path).toBe("src/ui.py");
    expect(first.cochange.map((p) => [p.a, p.b])).toEqual([["src/ui.py", "src/view.py"]]);
    expect(read("INSIGHTS.md")).toContain("No marker comments");
  });
});
