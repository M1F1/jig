// Plugin parsing and loading (no tools run).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Check, junitFailures, pluginHash, runCheck } from "../../src/flow/plugins.ts";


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

describe("a gate's own code", () => {
  test("the plugin hash covers its scripts, and a check whose plugin changed during the run does not run", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-plugin-"));
    writeFileSync(join(dir, "plugin.yaml"), "id: p\n");
    writeFileSync(join(dir, "check.ts"), "process.exit(1)\n");
    const before = pluginHash(dir);
    const c = { slot: "q.p", plugin: "p", role: "block", visibility: "gate", renderer: "raw", cmd: ["true"], env: {}, output: { format: "exit-code" }, timeout_ms: 1000, pluginDir: dir, pluginHash: before, params: {}, requires: [] } as Check;
    writeFileSync(join(dir, "check.ts"), "process.exit(0) // the agent made its gate pass\n");
    expect(pluginHash(dir)).not.toBe(before);
    expect(runCheck(c, dir)).toMatchObject({ status: "error", output: expect.stringContaining("changed during the run") });
  });
});
