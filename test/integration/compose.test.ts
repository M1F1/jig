// docs/specs/compose.md: a factory from modules, where a value came from, edits, the lock.
import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadFactory } from "../../src/flow/config.ts";
import { fingerprint } from "../../src/flow/fingerprint.ts";
import { loadPlugins } from "../../src/flow/plugins.ts";
import { runWorkflow } from "../../src/flow/run.ts";
import { readLive } from "@jig/contracts/live.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";

const readLiveLog = (run: string) => readLive(join(JIG_HOME, "runs", run));

const CLI = join(import.meta.dir, "../../src/cli/cli.ts");
const jig = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, CLI, ...args], { env: process.env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

const PLUGIN = `id: localcheck
version: 3
kind: check
description: a local plugin
determinism: deterministic
run:
  cmd: ["{params.cmd}"]
  timeout_ms: 1000
output: { format: exit-code }
emits: [findings]
defaults: { role: block, visibility: gate, renderer: summary }
params:
  cmd: { type: "string[]" }
`;

/** A factory of three files (the root, a review module, a security module), and the same config as one file. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), "jig-compose-"));
  mkdirSync(join(dir, "modules"));
  mkdirSync(join(dir, "plugins/localcheck"), { recursive: true });
  writeFileSync(join(dir, "plugins/localcheck/plugin.yaml"), PLUGIN);
  writeFileSync(join(dir, "modules/rules.md"), "Be careful.\n");
  writeFileSync(
    join(dir, "modules/review.yaml"),
    stringify({
      workflow: { review: { harness: "fake", prompt: "Review it.", prose: "rules.md", allow_kinds: ["read"], gate: ["quality.local"] } },
    }),
  );
  writeFileSync(join(dir, "modules/security.yaml"), stringify({ plugin_dirs: ["../plugins"], slots: { quality: { local: { plugin: "localcheck", params: { cmd: ["true"] } } } } }));
  writeFileSync(
    join(dir, "factory.yaml"),
    `${stringify({ version: 1, imports: ["./modules/review.yaml", "./modules/security.yaml"] })}workflow:\n  implement:\n    harness: fake\n    prompt: "{task}"\n    allow_kinds: [read, edit]\n`,
  );
  // the same flow in one file; its stages in the order the merge gives (the root's keys come last)
  writeFileSync(
    join(dir, "single.yaml"),
    stringify({
      version: 1,
      plugin_dirs: ["plugins"],
      slots: { quality: { local: { plugin: "localcheck", params: { cmd: ["true"] } } } },
      workflow: {
        review: { harness: "fake", prompt: "Review it.", prose: "modules/rules.md", allow_kinds: ["read"], gate: ["quality.local"] },
        implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"] },
      },
    }),
  );
  return dir;
}

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-compose-repo-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "demo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
};

describe("a factory from modules", () => {
  test("it runs, and its fingerprint is the one of the same config in one file", async () => {
    const dir = project();
    const composed = loadFactory(join(dir, "factory.yaml"));
    const single = loadFactory(join(dir, "single.yaml"));
    expect(composed.cfg).toEqual(single.cfg);
    const fp = (l: typeof composed) => fingerprint(l, loadPlugins(l.cfg, l.dir));
    expect(fp(composed)).toBe(fp(single));
    expect(composed.sources?.map((s) => s.file)).toEqual(["factory.yaml", "modules/review.yaml", "modules/security.yaml"]);

    const res = await runWorkflow({ l: composed, project: repo(), task: "do it", quiet: true });
    expect(res.fp).toBe(fp(single));
    const saved = JSON.parse(readFileSync(join(JIG_HOME, "runs", res.run, "factory.json"), "utf8"));
    expect(saved.config).toEqual(JSON.parse(JSON.stringify(single.cfg)));
    expect(saved.sources).toEqual(composed.sources);
    // no lock: nothing about it in the live log
    const start = readLiveLog(res.run).find((e) => e.e === "run.start")!;
    expect("lock" in start || "lock_ok" in start).toBe(false);
  }, 30_000);

  test("jig flow plan lists the files, jig flow explain names the right one", () => {
    const f = join(project(), "factory.yaml");
    const plan = jig("flow", "plan", f);
    expect(plan.code, plan.err).toBe(0);
    expect(plan.out).toContain("modules/review.yaml");
    expect(plan.out).toContain("modules/security.yaml");
    const e = jig("flow", "explain", f, "workflow.review.gate");
    expect(e.code, e.err).toBe(0);
    expect(e.out).toContain('workflow.review.gate = ["quality.local"]');
    expect(e.out).toMatch(/→ modules\/review\.yaml:\d+ {2}priority 100/);
    const prose = jig("explain", f, "workflow.review.prose");
    expect(prose.out).toContain('"modules/rules.md"');
  });

  test("a conflict names the path, both files and both values", () => {
    const f = join(project(), "factory.yaml");
    expect(jig("flow", "plan", f).code).toBe(0);
    writeFileSync(f, `${readFileSync(f, "utf8")}  review:\n    harness: other\n`);
    const r = jig("flow", "plan", f);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("workflow.review.harness is defined twice");
    expect(r.err).toContain("modules/review.yaml");
    expect(r.err).toContain("factory.yaml");
  });
});

describe("jig graph on a composed factory", () => {
  test("an edit of an imported value is refused; --force writes !force, which wins", () => {
    const f = join(project(), "factory.yaml");
    // the module does not define max_rounds: the edit is allowed, and goes to the root
    expect(jig("graph", "set", f, "workflow.review.max_rounds", "2").code).toBe(0);
    expect(readFileSync(f, "utf8")).toContain("max_rounds: 2");

    const no = jig("graph", "set", f, "workflow.review.harness", "claude");
    expect(no.code).toBe(2);
    expect(no.err).toContain("workflow.review.harness is defined in modules/review.yaml");
    expect(no.err).toContain("--force");
    expect(readFileSync(f, "utf8")).toContain("max_rounds: 2");
    expect(readFileSync(f, "utf8")).not.toContain("claude");

    const yes = jig("graph", "set", f, "workflow.review.harness", "claude", "--force");
    expect(yes.code, yes.err).toBe(0);
    expect(readFileSync(f, "utf8")).toContain("harness: !force claude");
    expect(loadFactory(f).cfg.workflow.review.harness).toBe("claude");
    expect(jig("flow", "explain", f, "workflow.review.harness").out).toMatch(/→ factory\.yaml:\d+ {2}priority 50 {2}"claude"/);
  });

  test("graph show and validate see the merged factory", () => {
    const f = join(project(), "factory.yaml");
    const shown = jig("graph", "show", f, "--json");
    expect(JSON.parse(shown.out).stages.map((s: { id: string }) => s.id)).toEqual(["review", "implement"]);
    expect(jig("graph", "validate", f).out).toContain("valid");
  });
});

describe("the lock", () => {
  test("a changed plugin: run --locked refuses, run warns and records lock_ok: false", async () => {
    const dir = project();
    const f = join(dir, "factory.yaml");
    const lock = jig("flow", "lock", f, "--project", dir);
    expect(lock.code, lock.err).toBe(0);
    const text = JSON.parse(readFileSync(`${f}.lock`, "utf8"));
    expect(text.plugins.localcheck.version).toBe("3");
    expect(Object.keys(text.modules)).toEqual(["modules/review.yaml", "modules/security.yaml"]);
    expect(jig("flow", "lock", f, "--project", dir).code).toBe(0); // compared, the same

    const fine = jig("flow", "check", f, "--static", "--project", dir);
    expect(fine.out).toContain("lock: the machine matches it");

    writeFileSync(join(dir, "plugins/localcheck/plugin.yaml"), `${PLUGIN}# changed\n`);
    const diff = jig("flow", "check", f, "--static", "--project", dir);
    expect(diff.out).toContain("plugins.localcheck.hash: locked");
    expect(jig("flow", "lock", f, "--project", dir).code).toBe(1);

    const project1 = repo();
    const refused = jig("flow", "run", f, "--project", project1, "--task", "do it", "--skip-check", "--locked");
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("--locked");

    const warned = jig("run", f, "--project", project1, "--task", "do it", "--skip-check");
    expect(warned.code, warned.err + warned.out).toBe(0);
    expect(warned.out).toContain("plugins.localcheck.hash: locked");
    const run = /run=(\S+)/.exec(warned.out)![1];
    expect(readLiveLog(run).find((e) => e.e === "run.start")).toMatchObject({ lock_ok: false, lock: expect.stringMatching(/^[0-9a-f]{12}$/) });

    // --update rewrites it from the machine: then the run records lock_ok: true
    expect(jig("flow", "lock", f, "--update", "--project", dir).code).toBe(0);
    const ok = jig("run", f, "--project", project1, "--task", "do it", "--skip-check", "--locked");
    expect(ok.code, ok.err + ok.out).toBe(0);
    expect(readLiveLog(/run=(\S+)/.exec(ok.out)![1]).find((e) => e.e === "run.start")).toMatchObject({ lock_ok: true });
  }, 60_000);

  test("--locked without a lock refuses", () => {
    const dir = project();
    const r = jig("flow", "run", join(dir, "factory.yaml"), "--project", repo(), "--task", "x", "--skip-check", "--locked");
    expect(r.code).toBe(2);
    expect(r.err).toContain("needs a lock");
  });

  test("a missing image is written as missing, with a hint", () => {
    const dir = project();
    const f = join(dir, "docker.yaml");
    cpSync(join(dir, "single.yaml"), f);
    writeFileSync(f, `${readFileSync(f, "utf8")}runner: {docker: {image: "jig-no-such-image:0"}}\n`);
    const r = jig("flow", "lock", f, "--project", dir);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(readFileSync(`${f}.lock`, "utf8")).images).toEqual({ "jig-no-such-image:0": "missing" });
    expect(r.out).toContain("docker pull jig-no-such-image:0");
  });
});
