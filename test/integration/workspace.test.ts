import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { resolveFactory } from "../../src/flow/config.ts";
import { runWorkflow } from "../../src/flow/run.ts";
import { git } from "@jig/contracts/util.ts";

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-ws-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  // installed by the user, untracked: what the gates need in every worktree
  mkdirSync(join(dir, "node_modules/tool"), { recursive: true });
  writeFileSync(join(dir, "node_modules/tool/index.js"), "x\n");
  return dir;
};

describe("workspace.link", () => {
  test("untracked project paths are linked into the worktree for the gates, and never committed", async () => {
    const fdir = mkdtempSync(join(tmpdir(), "jig-factory-"));
    const raw = {
      version: 1,
      workspace: { link: ["node_modules", ".venv"] }, // .venv does not exist: skipped
      slots: { deps: { present: { plugin: "command", params: { cmd: ["test", "-f", "{cwd}/node_modules/tool/index.js"] } } } },
      workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate: ["deps.present"] } },
    };
    writeFileSync(join(fdir, "factory.yaml"), stringify(raw));
    const cfg = resolveFactory(raw).cfg!;
    const project = repo();
    const r = await runWorkflow({ l: { cfg, dir: fdir, path: join(fdir, "factory.yaml"), variant: "base" }, project, task: "write notes", quiet: true });
    expect(r.status).toBe("pass");
    const files = git(project, ["ls-tree", "-r", "--name-only", r.stages[0].branch]).split("\n");
    expect(files).toContain("NOTES.md");
    expect(files.some((f) => f.startsWith("node_modules"))).toBe(false);
  }, 30_000);

  test("paths outside the project are rejected", () => {
    const r = resolveFactory({ version: 1, workspace: { link: ["../secrets"] }, workflow: { a: { harness: "fake", prompt: "x" } } });
    expect(r.cfg).toBeUndefined();
    expect(resolveFactory({ version: 1, workspace: { link: ["/etc"] }, workflow: { a: { harness: "fake", prompt: "x" } } }).cfg).toBeUndefined();
  });
});
