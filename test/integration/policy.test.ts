import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { readLive } from "@jig/contracts/live.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { git } from "@jig/contracts/util.ts";

const write = (dir: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([path, text]) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  });

/** `secure` has the security gate and the better quality; `cheap` has no such gate and the smaller size. */
const factory = (experiment: string, quality: number, size: number, secure: boolean) => {
  const score = { plugin: "command", visibility: "hidden", params: { cmd: ["printf", `JIG_METRIC quality ${quality}\\nJIG_METRIC size ${size}\\n`] } };
  const security = { plugin: "command", visibility: "gate", params: { cmd: ["true"] } };
  const gate = ["verification.score", ...(secure ? ["verification.security"] : [])];
  return stringify({
    version: 1,
    slots: { verification: { score, ...(secure ? { security } : {}) } },
    workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate } },
    experiments: { [experiment]: { variants: { a: {} } } },
  });
};

const POLICY = stringify({
  version: 1,
  zones: {
    core: {
      paths: ["src/core/**"], objective: { metric: "verification.score.quality", goal: "max", worst: 0 },
      require: { slots: ["verification.security"] }, enforce: true, min_runs: 1,
    },
    default: { objective: { metric: "verification.score.size", goal: "min", worst: 1000 }, min_runs: 1 },
  },
});

describe("a company policy with the scripted agent", () => {
  test("recommends per zone, enforces it on a run, records it and reports it", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-policy-test-"));
    const home = join(dir, "home"); // its own benchmarks: no other test's evidence
    const project = join(dir, "project");
    write(project, { "src/core/pay.ts": "export const pay = 1;\n", "README.md": "demo\n", "jig.policy.yaml": POLICY });
    git(project, ["init", "-q", "-b", "main"]);
    git(project, ["add", "-A"]);
    git(project, ["commit", "-q", "-m", "init"]);
    const secure = join(dir, "secure.yaml");
    const cheap = join(dir, "cheap.yaml");
    const suite = join(dir, "bench.yaml");
    write(dir, {
      "secure.yaml": factory("s", 0.9, 500, true),
      "cheap.yaml": factory("c", 0.5, 100, false),
      "bench.yaml": stringify({
        version: 1, project: "project",
        tasks: [{ id: "pay", kind: "bug", text: "first task", paths: ["src/core/pay.ts"] }, { id: "docs", text: "second task", paths: ["README.md"] }],
      }),
    });
    const jig = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli/cli.ts"), ...args], { env: { ...process.env, JIG_HOME: home } });
      return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
    };
    const starts = () => readEvents(join(home, "telemetry.jsonl")).filter((e) => e.span === "run.start");
    const live = (id: string) => readLive(join(home, "runs", id)).find((e) => e.e === "run.start");

    // two finished benchmarks; the enforced zone does not stop the one whose setup lacks its slot
    expect(jig("bench", secure, "s", "--suite", suite)).toMatchObject({ code: 0 });
    expect(jig("bench", cheap, "c", "--suite", suite)).toMatchObject({ code: 0 });
    expect(starts()).toHaveLength(4);
    expect(starts().every((e) => e.policy !== undefined && e.zone !== undefined)).toBe(true);

    const core = JSON.parse(jig("recommend", "--task", "Fix src/core/pay.ts", "--project", project, "--json").out);
    expect(core.profile).toMatchObject({ zone: "core", kind: "bug", paths: ["src/core/pay.ts"] });
    expect(core.recommendation.recommended).toMatchObject({ factory: secure, variant: "s/a", level: "zone+kind", runs: 1, score: 0.9 });
    expect(core.recommendation.refused.map((x: { factory: string }) => x.factory)).toEqual([cheap]);
    expect(core.run).toStartWith(`jig run ${secure} --variant s/a --project ${project} --task`);

    write(dir, { "plan.md": "Touch README.md only.\n" });
    const other = jig("recommend", "--task", "Describe the demo", "--plan", join(dir, "plan.md"), "--project", project);
    expect(other.out).toContain("zone: default  (the fallback");
    expect(other.out).toContain("README.md (plan)");
    expect(other.out).toContain(`recommended: ${cheap} c/a`);
    expect(other.out).toContain("--paths README.md");

    const runsBefore = readdirSync(join(home, "runs")).length;
    const task = ["--project", project, "--task", "Fix src/core/pay.ts", "--skip-check"];
    const refused = jig("run", cheap, "--variant", "c/a", ...task);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("zone core requires slot verification.security in a stage's gate");
    // a hint that moves the task to a looser zone lifts nothing
    expect(jig("run", cheap, "--variant", "c/a", "--zone", "default", ...task).code).toBe(2);
    expect(jig("experiment", cheap, "c", ...task).code).toBe(2);
    expect(readdirSync(join(home, "runs"))).toHaveLength(runsBefore);

    const overridden = jig("run", cheap, "--variant", "c/a", "--override-policy", "urgent hotfix", ...task);
    expect(overridden).toMatchObject({ code: 0 });
    expect(overridden.out).toContain("warning: zone core requires");
    const first = starts().at(-1)!;
    expect(first).toMatchObject({ zone: "core", kind: "bug", followed: false, overridden: true });
    expect(live(first.run)).toMatchObject({ zone: "core", followed: false, override: "urgent hotfix", recommended: { factory: secure, variant: "s/a" } });
    expect(readFileSync(join(home, "telemetry.jsonl"), "utf8")).not.toContain("hotfix");

    // --recommend without --variant runs the recommended setup, here another factory's
    const followed = jig("run", cheap, "--recommend", ...task);
    expect(followed).toMatchObject({ code: 0 });
    expect(followed.out).toContain("run (s/a)");
    const second = starts().at(-1)!;
    expect(second).toMatchObject({ zone: "core", followed: true, variant: "s.a" });
    expect(live(second.run)).toMatchObject({ followed: true, policy: second.policy });
    expect("overridden" in second).toBe(false);

    const report = jig("report", "--by-zone").out;
    expect(report).toContain("50%"); // one of the two runs a person started; the benchmarks are not counted
    expect(report).toMatch(/core\s+[0-9a-f]{12}\s+2\s/);
    expect(report).toContain("observational");

    const check = jig("policy", "check", "--project", project);
    expect(check.out).toContain("src/core/**  files=1");
    expect(check.code).toBe(0);
    write(dir, { "bad.yaml": "version: 1\nzones: {a: {}, b: {}}\n" });
    expect(jig("policy", "check", "--policy", join(dir, "bad.yaml")).err).toContain("only one zone may have no paths");
    expect(existsSync(join(home, "runs"))).toBe(true);
  }, 120_000);

  test("evidence survives a change of a shadow check, with a note, and a run of the changed setup follows", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-bfp-test-"));
    const home = join(dir, "home");
    const project = join(dir, "project");
    write(project, { "README.md": "demo\n", "jig.policy.yaml": stringify({ version: 1, zones: { all: { min_runs: 1 } } }) });
    git(project, ["init", "-q", "-b", "main"]);
    git(project, ["add", "-A"]);
    git(project, ["commit", "-q", "-m", "init"]);
    const path = join(dir, "factory.yaml");
    const measuring = (size: number) => {
      const meter = { plugin: "command", role: "shadow", visibility: "hidden", params: { cmd: ["printf", `JIG_METRIC size ${size}\\n`] } };
      return stringify({
        version: 1,
        slots: { verification: { meter } },
        workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], gate: ["verification.meter"] } },
        experiments: { e: { variants: { a: {} } } },
      });
    };
    write(dir, { "factory.yaml": measuring(1), "bench.yaml": stringify({ version: 1, project: "project", tasks: [{ id: "docs", text: "a task" }] }) });
    const jig = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli/cli.ts"), ...args], { env: { ...process.env, JIG_HOME: home } });
      return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
    };
    const recommended = () => JSON.parse(jig("recommend", "--task", "a task", "--project", project, "--json").out).recommendation;

    expect(jig("bench", path, "e", "--suite", join(dir, "bench.yaml"))).toMatchObject({ code: 0 });
    const before = recommended();
    expect(before.recommended).toMatchObject({ runs: 1, stale: 0 });
    expect(before.recommended.bfp).not.toBe(before.recommended.fp);
    expect(before.notes.join()).not.toContain("shadow");

    write(dir, { "factory.yaml": measuring(2) });
    const after = recommended();
    expect(after.recommended).toMatchObject({ runs: 1, stale: 0, bfp: before.recommended.bfp });
    expect(after.recommended.fp).not.toBe(before.recommended.fp);
    expect(after.notes).toContain(`${path} e/a: 1 run(s) measured with other shadow checks; their metrics from those checks may be missing`);
    expect(jig("plan", path, "--variant", "e/a").out).toContain(`fingerprint: ${after.recommended.fp}  bfp: ${after.recommended.bfp}`);

    expect(jig("run", path, "--variant", "e/a", "--project", project, "--task", "a task", "--skip-check")).toMatchObject({ code: 0 });
    const last = readEvents(join(home, "telemetry.jsonl")).filter((e) => e.span === "run.start").at(-1);
    expect(last).toMatchObject({ followed: true, fp: after.recommended.fp });
  }, 120_000);
});
