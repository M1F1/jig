import { describe, expect, test } from "bun:test";
import { billingFindings } from "../../src/flow/check.ts";
import { billingFor, resolveFactory } from "../../src/flow/config.ts";
import { ALL_API_KEYS, HARNESSES, agentEnv } from "../../src/flow/harness.ts";

const HOST = {
  PATH: "/bin", HOME: "/h", CLAUDE_CODE_OAUTH_TOKEN: "oauth", SECRET: "x",
  ANTHROPIC_API_KEY: "a", ANTHROPIC_AUTH_TOKEN: "t", OPENAI_API_KEY: "o", CODEX_API_KEY: "c", GEMINI_API_KEY: "g", GOOGLE_API_KEY: "go",
};

describe("billing resolution", () => {
  test("stage beats factory beats the subscription default", () => {
    expect(billingFor({}, {})).toBe("subscription");
    expect(billingFor({ billing: "api" }, {})).toBe("api");
    expect(billingFor({ billing: "api" }, { billing: "subscription" })).toBe("subscription");
  });
  test("config accepts billing and rejects unknown values", () => {
    const wf = { s: { harness: "fake", prompt: "p", billing: "api" } };
    expect(resolveFactory({ version: 1, billing: "subscription", workflow: wf }).cfg?.workflow.s.billing).toBe("api");
    expect(resolveFactory({ version: 1, workflow: { s: { harness: "fake", prompt: "p", billing: "free" } } }).problems.length).toBeGreaterThan(0);
  });
});

describe("agentEnv", () => {
  test("adapters declare their API keys", () => {
    expect(HARNESSES.claude.apiKeys).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
    expect(HARNESSES.codex.apiKeys).toEqual(["OPENAI_API_KEY", "CODEX_API_KEY"]);
    expect(HARNESSES.antigravity.apiKeys).toEqual(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    expect(HARNESSES.opencode.apiKeys).toEqual([]);
  });
  test("subscription passes no API key, keeps the OAuth token, drops unrelated secrets", () => {
    const env = agentEnv(HOST, {}, [], "subscription", HARNESSES.claude.apiKeys);
    expect(Object.keys(env).sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH"]);
  });
  test("api passes the adapter's own keys only", () => {
    expect(Object.keys(agentEnv(HOST, {}, [], "api", HARNESSES.claude.apiKeys)).sort()).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH"]);
    expect(agentEnv(HOST, {}, [], "api", HARNESSES.opencode.apiKeys)).not.toHaveProperty("ANTHROPIC_API_KEY");
  });
  test("a pass-through name cannot smuggle a key under subscription; extra is kept", () => {
    const env = agentEnv(HOST, { X: "1" }, ["SECRET", "OPENAI_API_KEY"], "subscription", []);
    expect(env).toMatchObject({ SECRET: "x", X: "1" });
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(ALL_API_KEYS).toContain("ANTHROPIC_AUTH_TOKEN");
  });
});

describe("billingFindings (jig check)", () => {
  const f = (item: string, ok: boolean, detail = "") => ({ stage: "s", item, ok, detail });
  test("subscription prints its line and passes", () => {
    expect(billingFindings(f, "subscription", ["K"], {})).toEqual([f("billing subscription", true, "")]);
  });
  test("api passes when one key is set", () => {
    expect(billingFindings(f, "api", ["A", "B"], { B: "x" })[0]).toMatchObject({ item: "billing api", ok: true });
  });
  test("api fails with a hint when no key is set (empty values count as unset)", () => {
    const r = billingFindings(f, "api", ["A", "B"], { A: "" })[0];
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("A, B");
  });
  test("api on a harness without keys fails", () => {
    expect(billingFindings(f, "api", [], {})[0].ok).toBe(false);
  });
});
