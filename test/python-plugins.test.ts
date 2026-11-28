// Python plugins against real tools (skipped when a tool is missing on this machine).
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Factory } from "../src/config.ts";
import { junitFailures, loadPlugins, resolveCheck, runCheck } from "../src/plugins.ts";
import { which } from "../src/util.ts";

const ROOT = join(import.meta.dir, "..");
const PROJECT = join(ROOT, "examples/python/project");
const has = (bin: string) => which(bin) !== null;

const project = (files: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "jig-py-"));
  cpSync(PROJECT, dir, { recursive: true });
  Object.entries(files).forEach(([f, c]) => writeFileSync(join(dir, f), c));
  return dir;
};
const cfg = Factory.parse({
  version: 1,
  slots: {
    q: {
      lint: { plugin: "ruff" }, format: { plugin: "ruff-format" }, types: { plugin: "mypy" }, tests: { plugin: "pytest" },
      banned: { plugin: "banned-patterns", params: { glob: "**/*.py", patterns: ["# type: ignore"] } },
    },
  },
  workflow: { s: { harness: "opencode", prompt: "x" } },
});
const plugins = loadPlugins(cfg, ROOT);
const run = (slot: string, cwd: string) => runCheck(resolveCheck(cfg, plugins, `q.${slot}`, ROOT), cwd);
const files = (dir: string) => readdirSync(dir, { recursive: true }).map(String);
const CACHES = /(^|\/)(__pycache__|\.mypy_cache|\.pytest_cache|\.ruff_cache)(\/|$)/;

const BROKEN = `from dataclasses import dataclass
import os


@dataclass(frozen=True)
class Line:
    sku: str
    unit_cents: int
    qty: int


def subtotal(lines: list[Line]) -> int:
    return sum(line.unit_cents * line.qty for line in lines)


def total(lines: list[Line], coupon: str | None = None) -> int:
    x: int = "oops"
    return subtotal(lines) + 1
`;

describe("python plugins on the clean demo project", () => {
  const dir = project();
  for (const slot of ["lint", "format", "types", "tests", "banned"])
    test.skipIf(!has(slot === "types" ? "mypy" : slot === "tests" ? "pytest" : slot === "banned" ? "bun" : "ruff"))(`${slot} passes`, () =>
      expect(run(slot, dir)).toMatchObject({ status: "pass", findings: 0 }));
  test("no caches or reports are left in the worktree", () => expect(files(dir).filter((f) => CACHES.test(f) || f.endsWith(".xml"))).toEqual([]));
});

describe("python plugins find problems", () => {
  const dir = project({ "src/pricing/cart.py": BROKEN + "\n\n\n# type: ignore\n" });
  test.skipIf(!has("ruff"))("ruff: unused import", () => {
    const r = run("lint", dir);
    expect(r.status).toBe("fail");
    expect(r.lines.some((l) => /F401/.test(l))).toBe(true);
  });
  test.skipIf(!has("ruff"))("ruff-format: the file would be reformatted", () => expect(run("format", dir)).toMatchObject({ status: "fail", findings: 1 }));
  test.skipIf(!has("mypy"))("mypy: one finding per error", () => {
    const r = run("types", dir);
    expect(r.status).toBe("fail");
    expect(r.lines.every((l) => /: error: /.test(l))).toBe(true);
    expect(r.findings).toBe(r.lines.length);
  });
  test.skipIf(!has("pytest"))("pytest: one finding per failed test, from the junit report", () => {
    const r = run("tests", dir);
    expect(r.status).toBe("fail");
    expect(r.findings).toBe(2);
    expect(r.lines[0]).toMatch(/^tests\.test_cart::test_\w+: failure/);
  });
  test("banned-patterns with a python glob", () => expect(run("banned", dir)).toMatchObject({ status: "fail", findings: 1 }));
  test("no caches left behind either", () => expect(files(dir).filter((f) => CACHES.test(f))).toEqual([]));
});

describe("junit parsing", () => {
  test("failures and errors, not passes or skips", () => {
    const xml = `<testsuites><testsuite>
      <testcase classname="tests.a" name="ok"/>
      <testcase classname="tests.a" name="bad"><failure message="assert 1 == 2&#10;more">trace</failure></testcase>
      <testcase classname="tests.b" name="boom"><error message="ImportError: x &amp; y"/></testcase>
      <testcase classname="tests.b" name="skip"><skipped message="later"/></testcase>
    </testsuite></testsuites>`;
    expect(junitFailures(xml)).toEqual(["tests.a::bad: failure: assert 1 == 2", "tests.b::boom: error: ImportError: x & y"]);
  });
});
