// The proxy as an MCP server, end to end, without any agent: compose from config,
// allowlist, budget, denied tools, checks as tools, numbers-only telemetry.
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFactory } from "../../src/flow/config.ts";
import { loadPlugins, resolveCheck } from "../../src/flow/plugins.ts";
import type { ProxyConfig } from "../../src/flow/proxy.ts";
import { spawnRpc } from "@jig/contracts/rpc.ts";
import { readEvents } from "@jig/contracts/telemetry.ts";
import { binDirs } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "../../src/flow/root.ts";

const tmp = mkdtempSync(join(tmpdir(), "jig-proxy-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const project = join(tmp, "project");
cpSync(join(JIG_ROOT, "examples/demo/project"), project, { recursive: true }); // contains a type error
const l = loadFactory(join(JIG_ROOT, "examples/demo/factory.yaml"));
const types = resolveCheck(l.cfg, loadPlugins(l.cfg, l.dir), "deterministic.types", l.dir);
const telemetry = join(tmp, "telemetry.jsonl");
const cfg: ProxyConfig = {
  ctx: { run: "t1", variant: "base", fp: "fp", task: "ENG-1", stage: "plan", harness: "test" },
  telemetry,
  cwd: project,
  binDirs: binDirs(JIG_ROOT),
  upstreams: [{ name: "tracker", command: "python3", args: [join(JIG_ROOT, "examples/demo/upstreams/tracker.py")], env: {}, allow: ["get_issue", "search_issues"] }],
  checks: [types],
  budget: { tracker__get_issue: 1 },
};
writeFileSync(join(tmp, "proxy.json"), JSON.stringify(cfg));
const mcp = spawnRpc(process.execPath, [join(JIG_ROOT, "src/flow/proxy.ts")], { env: { ...(process.env as Record<string, string>), JIG_PROXY_CONFIG: join(tmp, "proxy.json") } });

describe("proxy", async () => {
  await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  const tools: { name: string }[] = (await mcp.request("tools/list", {})).tools;

  test("exposes only allowed upstream tools and agent-visible checks", () =>
    expect(tools.map((t) => t.name).sort()).toEqual(["check__deterministic_types", "tracker__get_issue", "tracker__search_issues"]));

  test("routes allowed calls, enforces budget, denies hidden tools", async () => {
    const ok = await mcp.request("tools/call", { name: "tracker__get_issue", arguments: { key: "ENG-1" } });
    expect(ok.content[0].text).toContain("result");
    const over = await mcp.request("tools/call", { name: "tracker__get_issue", arguments: { key: "ENG-1" } });
    expect(over.isError).toBe(true);
    await expect(mcp.request("tools/call", { name: "tracker__delete_issue", arguments: { key: "ENG-1" } })).rejects.toThrow("not available");
  });

  test("a check as a tool returns findings to the agent", async () => {
    const r = await mcp.request("tools/call", { name: "check__deterministic_types", arguments: {} });
    expect(r.content[0].text).toContain("error TS");
  });

  test("telemetry has numbers and identifiers, no content", async () => {
    await mcp.close();
    const ev = readEvents(telemetry);
    const statuses = ev.flatMap((e) => (e.span === "tool" ? [`${e.server}__${e.tool}:${e.status}`] : []));
    expect(statuses).toEqual(["tracker__get_issue:ok", "tracker__get_issue:denied_budget", "tracker__delete_issue:denied_not_exposed", "check__deterministic_types:ok"]);
    expect(ev.find((e) => e.span === "tool" && e.tool === "deterministic_types")).toMatchObject({ findings: 1 });
    const raw = readFileSync(telemetry, "utf8");
    for (const leak of ["add(", "math.ts", "index.ts", "error TS", '"3"', "Fix the type", "src/", project]) expect(raw).not.toContain(leak);
  });
});
