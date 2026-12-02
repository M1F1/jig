// Onboarding, part 2 (docs/specs/context-wiki.md): two repos made here, onboarded, compiled into a wiki by the
// scripted agent, refreshed and updated, served over MCP, and given proposals by a flow.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { stringify } from "yaml";
import { loadFactory } from "../../src/flow/config.ts";
import { runWorkflow } from "../../src/flow/run.ts";
import { JIG_ROOT } from "../../src/flow/root.ts";
import { workspaceDir } from "../../src/context/project.ts";
import { onboard, repoOf } from "../../src/context/workspace-run.ts";
import { spawnRpc } from "@jig/contracts/rpc.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";
import { TELEMETRY } from "../../src/flow/run.ts";

const tmp = mkdtempSync(join(tmpdir(), "jig-wiki-test-"));
const NAME = "wikidemo";
const dir = workspaceDir(JIG_HOME, NAME);
const log = join(tmp, "tries.log");

const write = (root: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([f, text]) => {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  });
const commit = (repo: string, message: string) => {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
};
const repo = (name: string, files: Record<string, string>) => {
  const path = join(tmp, name);
  mkdirSync(path);
  git(path, ["init", "-q", "-b", "main"]);
  write(path, files);
  commit(path, "init");
  return path;
};

const page = (kind: string, source: string, links: string[] = [], extra = "") => {
  const [name, path] = source.split(":");
  return `---\ntitle: ${path}\nkind: ${kind}\nsources:\n  - {repo: ${name}, path: ${path}}\n---\n\n## What\nIt is there [${source}:1].${extra}\n${links.map((l) => `[see](${l})`).join(" ")}\n`;
};
const PAGES = {
  "overview.md": page("overview", "api:README.md", ["repos/api.md", "repos/web.md"]),
  "repos/api.md": page("repo", "api:src/a.py", ["../parts/api/src.md"]),
  "repos/web.md": page("repo", "web:lib/b.ts", ["../parts/web/lib.md"]),
  "parts/api/src.md": page("part", "api:src/a.py"),
  "parts/web/lib.md": page("part", "web:lib/b.ts", [], " Invoices are monthly."),
};
const INDEX = `# Index\n${Object.keys(PAGES).map((p) => `- [${p}](${p})`).join("\n")}\n`;

const api = repo("api", { "README.md": "# api\n", "src/a.py": "a = 1\n" });
const web = repo("web", { "README.md": "# web\n", "lib/b.ts": "export const b = 1;\n" });
/** What the scripted compiler does next: committed in a repo, so that the compile's copy has it. */
const script = (rounds: object[]) => {
  write(api, { "fake-wiki.json": JSON.stringify({ log, rounds }) });
  commit(api, "script");
};

const cli = (...args: string[]) => spawnSync(process.execPath, [join(JIG_ROOT, "src/cli/cli.ts"), "context", ...args], { encoding: "utf8", env: process.env });
const subjects = () => git(dir, ["log", "--first-parent", "--format=%s"]).split("\n");
const read = (p: string) => readFileSync(join(dir, "wiki", p), "utf8");
type Status = { pages: { page: string; stale: boolean }[]; missing: string[]; proposals: { id: string }[]; compiled?: { run: string } };
const status = () => JSON.parse(cli("wiki", "status", NAME, "--json").stdout) as Status;

describe("a project wiki", () => {
  const target = join(api, "src/a.py");

  test("--plan runs no agent; a failing lint goes back to the agent; a pass is merged; the repos cannot be written", () => {
    // the first round: a page without sources. The second one fixes it.
    script([
      { files: { ...PAGES, "index.md": INDEX, "overview.md": "---\ntitle: o\nkind: overview\n---\n## What\nnothing\n" }, tries: [target, ".sources/api/src/a.py", "project.yaml"] },
      { files: { "overview.md": PAGES["overview.md"] } },
    ]);
    onboard(JIG_HOME, NAME, [api, web]);
    const runs = () => readEvents(TELEMETRY).filter((e) => e.span === "run.start").length;
    const before = runs();
    const plan = cli("wiki", NAME, "--plan", "--harness", "fake");
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain("parts/web/lib.md");
    expect(plan.stdout).toContain("5 page(s)");
    expect(runs()).toBe(before);
    expect(existsSync(join(dir, "wiki"))).toBe(false);

    const out = cli("wiki", NAME, "--harness", "fake");
    expect(out.stdout + out.stderr).toContain("5 page(s) added");
    expect(out.status).toBe(0);
    expect(subjects()[0]).toStartWith("wiki: added ");
    expect(read("overview.md")).toContain("It is there");
    expect(read("repos/api.md")).toMatch(/blob: [0-9a-f]{40}/);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
    const run = status().compiled!.run;
    const gates = readEvents(TELEMETRY).flatMap((e) => (e.run === run && e.span === "gate" ? [e.status] : []));
    expect(gates).toEqual(["fail", "pass"]);

    // neither the repo nor the copy nor the workspace's own files
    expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual([`no ${target}`, "no .sources/api/src/a.py", "no project.yaml"]);
    expect(readFileSync(target, "utf8")).toBe("a = 1\n");
    expect(git(api, ["status", "--porcelain"])).toBe("");
    expect(cli("wiki", "lint", NAME).status).toBe(0);
  }, 120_000);

  test("a new commit makes the pages citing the file stale, and --update recompiles only those", () => {
    script([{ files: { "repos/api.md": page("repo", "api:src/a.py", ["../parts/api/src.md"], " Now two."), "parts/api/src.md": page("part", "api:src/a.py", [], " Now two.") } }]);
    write(api, { "src/a.py": "a = 2\n" });
    commit(api, "two");
    const refreshed = cli("refresh", NAME);
    expect(refreshed.stdout).toContain("wiki: 2 page(s) stale");
    expect(status().pages.filter((p) => p.stale).map((p) => p.page)).toEqual(["parts/api/src.md", "repos/api.md"]);
    expect(status().missing).toEqual([]);

    const untouched = read("repos/web.md");
    const out = cli("wiki", NAME, "--update", "--harness", "fake");
    expect(out.stdout).toContain("compile 2 page(s): parts/api/src.md (stale), repos/api.md (stale)");
    expect(out.status).toBe(0);
    expect(subjects()[0]).toBe("wiki: changed parts/api/src.md, repos/api.md");
    expect(read("repos/web.md")).toBe(untouched);
    expect(status().pages.some((p) => p.stale)).toBe(false);
    expect(cli("wiki", NAME, "--update", "--harness", "fake").stdout).toContain("nothing to compile");
  }, 120_000);

  test("a compile that keeps failing the lint merges nothing", () => {
    script([{ files: { "overview.md": "no front matter\n" } }]);
    cli("refresh", NAME);
    const head = git(dir, ["rev-parse", "HEAD"]);
    const out = cli("wiki", NAME, "--only", "overview", "--harness", "fake");
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("nothing is merged");
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
  }, 120_000);

  test("context_wiki and context_search answer over MCP", async () => {
    const mcp = spawnRpc(process.execPath, [join(JIG_ROOT, "src/cli/cli.ts"), "context", "mcp", NAME], { env: { ...(process.env as Record<string, string>) } });
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
      const call = async (name: string, args: object) => ((await mcp.request("tools/call", { name, arguments: args })) as { content: { text: string }[] }).content[0].text;
      expect(await call("context_wiki", {})).toStartWith("# Index");
      expect(await call("context_wiki", { page: "repos/web.md" })).toStartWith("[fresh]");
      expect(await call("context_search", { query: "invoices" })).toContain("wiki parts/web/lib.md § What: It is there");
    } finally {
      await mcp.close();
    }
  }, 60_000);

  test("a flow's agent proposes; accept adds the proposal to its page, reject deletes the other", async () => {
    expect(repoOf(dir, "web").id).toBe("web");
    const enc = (title: string) => encodeURIComponent(JSON.stringify({ page: "parts/web/lib.md", title, text: "The clock matters.", sources: [{ repo: "web", path: "lib/b.ts" }] }));
    const project = repo("work", { "README.md": "demo\n" });
    const file = join(tmp, "flow.yaml");
    writeFileSync(file, stringify({ version: 1, workflow: { implement: { harness: "fake", context: NAME, prompt: `{task} CONTEXT=wiki_propose:${enc("Kept")} CONTEXT=wiki_propose:${enc("Dropped")}`, allow_kinds: ["read", "edit"] } } }));
    const page0 = read("parts/web/lib.md");
    const res = await runWorkflow({ l: loadFactory(file), project, task: "learn", quiet: true });
    expect(res.status).toBe("pass");
    expect(read("parts/web/lib.md")).toBe(page0);
    expect(subjects()[0]).toStartWith("proposals: p");
    const listed = JSON.parse(cli("wiki", "proposals", NAME, "--json").stdout) as { id: string; title: string; run: string; stage: string }[];
    expect(listed.map((p) => [p.title, p.run, p.stage]).sort()).toEqual([["Dropped", res.run, "implement"], ["Kept", res.run, "implement"]]);
    const id = (title: string) => listed.find((p) => p.title === title)!.id;

    expect(cli("wiki", "accept", NAME, id("Kept")).status).toBe(0);
    expect(read("parts/web/lib.md")).toContain("## Kept\n\nThe clock matters.\n\nSources: [web:lib/b.ts:1]");
    expect(subjects()[0]).toBe(`proposal accepted: ${id("Kept")} into parts/web/lib.md`);
    expect(cli("wiki", "reject", NAME, id("Dropped")).status).toBe(0);
    expect(subjects()[0]).toBe(`proposal rejected: ${id("Dropped")}`);
    expect(status().proposals).toEqual([]);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
    expect(cli("wiki", "lint", NAME).status).toBe(0);
  }, 120_000);
});
