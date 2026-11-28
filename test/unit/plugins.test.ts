// Python plugins against real tools (skipped when a tool is missing on this machine).
import { describe, expect, test } from "bun:test";
import { junitFailures, } from "../../src/plugins.ts";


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
