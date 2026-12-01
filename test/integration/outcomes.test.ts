import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { stringify } from "yaml";
import { readLive } from "@jig/contracts/live.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { git } from "@jig/contracts/util.ts";

const DAY = 86_400_000;
const NAMES = ["merged", "fixed", "reverted", "squashed", "abandoned", "pending"] as const;
type Name = (typeof NAMES)[number];

/** Ten lines no other file shares, so that blame cannot take one for another. */
const content = (name: string) => Array.from({ length: 10 }, (_, i) => `export const ${name}_value_number_${i} = "${name} line ${i} of the file";\n`).join("");

describe("what became of the runs' changes, with the scripted agent", () => {
  test("reads git per run, asks gh only when told to, records numbers and makes the runs evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-outcomes-test-"));
    const home = join(dir, "home");
    const project = join(dir, "project");
    const bin = join(dir, "bin");
    [project, bin].forEach((d) => mkdirSync(d));
    writeFileSync(join(project, "README.md"), "demo\n");
    writeFileSync(join(project, "jig.policy.yaml"), stringify({ version: 1, zones: { all: { min_runs: 1 } } }));
    git(project, ["init", "-q", "-b", "main"]);
    git(project, ["add", "-A"]);
    git(project, ["commit", "-q", "-m", "init"]);
    git(project, ["remote", "add", "origin", "https://github.com/acme/demo.git"]);
    const factory = join(dir, "factory.yaml");
    writeFileSync(factory, stringify({ version: 1, workflow: { implement: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"] } } }));
    // a `gh` that notes what it was asked
    const asked = join(dir, "gh.log");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> '${asked}'\necho '{"total_count":1,"check_runs":[{"status":"completed","conclusion":"success"}]}'\n`);
    chmodSync(join(bin, "gh"), 0o755);

    const start = Date.now();
    const now = start + 20 * DAY;
    const env = (extra: Record<string, string> = {}) => ({ ...process.env, JIG_HOME: home, JIG_NOW: String(now), PATH: `${bin}${delimiter}${process.env.PATH}`, ...extra });
    const jig = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli/cli.ts"), ...args], { env: env() });
      return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
    };
    /** A person's git, with the commit made `days` after the runs. */
    const hand = (days: number, ...args: string[]) => {
      const date = new Date(start + days * DAY).toISOString();
      const r = Bun.spawnSync(["git", ...args], {
        cwd: project,
        env: env({ GIT_AUTHOR_NAME: "Ann", GIT_AUTHOR_EMAIL: "ann@localhost", GIT_COMMITTER_NAME: "Ann", GIT_COMMITTER_EMAIL: "ann@localhost", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
      });
      expect({ code: r.exitCode, err: r.stderr.toString() }).toMatchObject({ code: 0 });
    };

    const runs = Object.fromEntries(
      NAMES.map((name) => {
        writeFileSync(join(dir, `${name}.src`), content(name));
        const task = `SECRETTASK FILE=${name}.notes PUT=${name}.ts:${join(dir, `${name}.src`)}`;
        const r = jig("run", factory, "--project", project, "--task", task, "--skip-check");
        expect(r).toMatchObject({ code: 0 });
        return [name, /run=(r\w+)/.exec(r.out)![1]];
      }),
    ) as Record<Name, string>;
    const record = (name: Name) => join(home, "runs", runs[name]);
    const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
    const head = git(project, ["rev-parse", "HEAD"]);
    expect(json(join(record("merged"), "run.json"))).toMatchObject({ base: head, bfp: expect.any(String) });
    expect(readLive(record("merged")).find((e) => e.e === "run.start")).toMatchObject({ base: head, bfp: expect.any(String) });
    const tip = (name: Name) => json(join(record(name), "run.json")).stages.at(-1).sha as string;

    // a run from before `base` and `bfp` were recorded
    const old = ({ base: _b, bfp: _f, ...rest }: Record<string, unknown>) => rest;
    writeFileSync(join(record("merged"), "run.json"), JSON.stringify(old(json(join(record("merged"), "run.json")))));
    const logOf = (name: Name) => join(record(name), "live.ndjson");
    const rewrite = (name: Name, f: (e: Record<string, unknown>) => Record<string, unknown>) =>
      writeFileSync(logOf(name), `${readFileSync(logOf(name), "utf8").trim().split("\n").map((l) => JSON.stringify(f(JSON.parse(l)))).join("\n")}\n`);
    rewrite("merged", (e) => (e.e === "run.start" ? old(e) : e));
    // the last one ended a day before `now`
    rewrite("pending", (e) => (e.e === "run.end" ? { ...e, ts: now - DAY } : e));

    hand(1, "merge", "-q", "--no-ff", "-m", "merge one", tip("merged"));
    hand(1.01, "merge", "-q", "--no-ff", "-m", "merge two", tip("fixed"));
    hand(1.02, "merge", "-q", "--no-ff", "-m", "merge three", tip("reverted"));
    const landedThird = git(project, ["rev-parse", "HEAD"]);
    writeFileSync(join(project, "fixed.ts"), content("fixed").split("\n").map((l, i) => (i < 3 ? `// repaired by a person ${i}` : l)).join("\n"));
    hand(2, "commit", "-qam", "repair three lines");
    hand(2.5, "revert", "--no-edit", "-m", "1", landedThird);
    hand(2.6, "merge", "-q", "--squash", tip("squashed"));
    hand(2.6, "commit", "-qm", "all of it in one");

    const first = jig("outcomes", "--project", project, "--json");
    expect(first).toMatchObject({ code: 0 });
    const report = JSON.parse(first.out);
    const of = (r: typeof report, name: Name) => r.outcomes.find((o: { run: string }) => o.run === runs[name]);
    expect(report.skipped).toEqual([]);
    // the ten lines of the file and the agent's one line of notes
    expect(of(report, "merged")).toMatchObject({ landed: "merged", target: "main", added: 11, fixed_hand: 0, fixed_jig: 0, survival: 1, reverted: false, ci: "unknown", final: true });
    expect(of(report, "fixed")).toMatchObject({ landed: "merged", added: 11, fixed_hand: 3, fixed_jig: 0, survival: 8 / 11, reverted: false });
    expect(of(report, "reverted")).toMatchObject({ landed: "merged", reverted: true, fixed_hand: 11, survival: 0 });
    expect(of(report, "squashed")).toMatchObject({ landed: "squashed", added: 11, fixed_hand: 0, survival: 1, reverted: false, final: true });
    expect(of(report, "abandoned")).toMatchObject({ landed: "abandoned", final: true });
    expect(of(report, "pending")).toMatchObject({ landed: "pending", final: false });
    expect("added" in of(report, "pending")).toBe(false);
    expect(report.setups).toMatchObject([{ factory, variant: "base", runs: 6, landed_share: 0.8, survival_median: expect.any(Number) }]);
    expect(existsSync(asked)).toBe(false);

    const spans = () => readEvents(join(home, "telemetry.jsonl")).filter((e) => e.span === "outcome");
    expect(spans()).toHaveLength(6);

    // a final outcome only gains the CI result it never had
    const withCi = JSON.parse(jig("outcomes", "--project", project, "--ci", "gh", "--json").out);
    expect(of(withCi, "merged")).toMatchObject({ ci: "pass", survival: 1, evaluated_at: now });
    expect(of(withCi, "squashed")).toMatchObject({ ci: "pass" });
    expect(readFileSync(asked, "utf8")).toContain("api repos/acme/demo/commits/");
    expect(spans()).toHaveLength(10); // the four landed ones changed
    jig("outcomes", "--project", project, "--ci", "gh");
    expect(spans()).toHaveLength(10);
    const text = jig("outcomes", "--project", project);
    expect(text.out).toContain("squashed");
    expect(text.out).toContain("3/0");
    expect(text.out).toContain("per setup");

    const telemetry = spans().map((e) => JSON.stringify(e)).join("\n");
    expect(telemetry).not.toContain("SECRETTASK");
    expect(telemetry).not.toContain("main");
    expect(telemetry).not.toContain(tip("merged"));
    expect(Object.keys(spans()[0]).every((k) => ["v", "ts", "run", "source", "span", "landed", "final", "horizon_days", "added", "fixed_hand", "fixed_jig", "survival", "reverted", "ci"].includes(k))).toBe(true);

    const recommended = jig("recommend", "--task", "another task", "--project", project);
    expect(recommended.out).toContain(`${factory} base (observational)`);
    // five of the six at the level of the zone and kind: the task of "fixed" reads as a bug
    expect(recommended.out).toContain("bench 0 · organic 5");
    expect(recommended.out).toContain("not a measured effect");
    const byOutcome = join(dir, "outcome-policy.yaml");
    writeFileSync(byOutcome, stringify({ version: 1, zones: { all: { min_runs: 1, objective: { metric: "survival", goal: "max", worst: 0 } } } }));
    const ranked = JSON.parse(jig("recommend", "--task", "another task", "--project", project, "--policy", byOutcome, "--json").out).recommendation;
    // only landed runs have a survival, and "fixed" is the bug
    expect(ranked.recommended).toMatchObject({ runs: 3, sources: { bench: 0, organic: 3 }, observational: true });

    expect(jig("report", "--by-zone", "--project", project)).toMatchObject({ code: 0 });
    expect(jig("outcomes", "--project", project, "--horizon", "soon").code).toBe(2);
  }, 120_000);
});
