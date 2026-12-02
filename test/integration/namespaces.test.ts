import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TELEMETRY } from "@jig/contracts/telemetry.ts";
import { stringify } from "yaml";

const CLI = join(import.meta.dir, "../../src/cli/cli.ts");
const jig = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, CLI, ...args], { env: process.env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

const dir = mkdtempSync(join(tmpdir(), "jig-names-"));
const factory = join(dir, "factory.yaml");

beforeAll(() => {
  writeFileSync(factory, stringify({ version: 1, workflow: { implement: { harness: "fake", prompt: "{task}" } } }));
  // a run in this test's telemetry, for the reports to show
  const run = { v: 1, ts: 1, source: "kernel", run: "rnames", variant: "base", fp: "fp1", topo: "t1", task: "t-1" };
  writeFileSync(TELEMETRY, [{ ...run, span: "run.start", stages_total: 1 }, { ...run, span: "run.end", status: "pass", ms: 1000, tokens_total: 10, stages_run: 1 }].map((e) => `${JSON.stringify(e)}\n`).join(""), { flag: "a" });
});

/** The new name runs, and says what the old one says. */
const same = (renamed: string[], old: string[], shows: string) => {
  const [a, b] = [jig(...renamed), jig(...old)];
  expect(a.code, a.err).toBe(0);
  expect(a.out).toContain(shows);
  expect(a).toEqual(b);
};

describe("jig <module> <command>", () => {
  test("flow: plan, as jig plan", () => same(["flow", "plan", factory], ["plan", factory], "fingerprint:"));
  test("flow: graph show, as jig graph show", () => same(["flow", "graph", "show", factory, "--json"], ["graph", "show", factory, "--json"], "\"implement\""));
  test("trace: runs, as jig report", () => same(["trace", "runs", "--run", "rnames"], ["report", "--run", "rnames"], "run rnames"));
  test("lab: report --by-variant, as jig report --by-variant", () => same(["lab", "report", "--by-variant"], ["report", "--by-variant"], "pass"));

  test("context alone prints the help, with its commands", () => {
    const r = jig("context");
    expect(r.code).toBe(0);
    for (const c of ["jig context onboard", "jig context refresh", "jig context mcp"]) expect(r.out).toContain(c);
  });

  test("the help lists the new names and says the old ones work", () => {
    const help = jig("--help").out;
    for (const name of ["jig flow run", "jig trace runs", "jig lab bench", "jig context", "jig ui"]) expect(help).toContain(name);
    expect(help).toContain("old name");
    expect(jig("flow").out).toBe(help);
  });

  test("jig ui starts jig-ui with its flags", async () => {
    const bad = jig("ui", "--port", "x");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("jig: bad --port x");
    const child = Bun.spawn([process.execPath, CLI, "ui", "--port", "0", "--home", dir], { env: process.env, stdout: "pipe" });
    const { value } = await child.stdout.getReader().read();
    const out = new TextDecoder().decode(value);
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(out)?.[0];
    expect(out).toContain("jig ui: http://127.0.0.1:");
    expect(await (await fetch(`${url}/api/runs`)).json()).toEqual([]);
    child.kill();
    await child.exited;
    // the server goes when `jig ui` does
    expect(await fetch(`${url}/api/runs`).then(() => "up", () => "down")).toBe("down");
  }, 20_000);
});
