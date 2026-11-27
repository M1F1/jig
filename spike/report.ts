// Per-node report from telemetry.jsonl + a content-leak check.
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
const text = await Bun.file(join(ROOT, "runs/telemetry.jsonl")).text();
const recs = text.trim().split("\n").map((l) => JSON.parse(l));

const runs = new Map<string, any[]>();
for (const r of recs) (runs.get(r.run) ?? runs.set(r.run, []).get(r.run)!).push(r);

for (const [run, rs] of runs) {
  const start = rs.find((r) => r.span === "node.start");
  const end = rs.find((r) => r.span === "node.end");
  const turns = rs.filter((r) => r.span === "turn");
  const mcp = rs.filter((r) => r.source === "mcp");
  const gates = rs.filter((r) => r.span === "gate");
  const kinds: Record<string, number> = {};
  for (const t of turns) for (const [k, v] of Object.entries(t.tool_calls_by_kind ?? {})) kinds[k] = (kinds[k] ?? 0) + (v as number);
  const tokens = turns.reduce((a, t) => a + (t.usage?.totalTokens ?? 0), 0);
  console.log(`\n${run}  [${start?.harness}@${start?.agent_version}]  node=${start?.node}`);
  console.log(`  status=${end?.status} rounds=${end?.rounds} time=${((end?.ms ?? 0) / 1000).toFixed(1)}s invariant_math_untouched=${end?.invariant_math_untouched}`);
  console.log(`  ACP tool calls by kind: ${JSON.stringify(kinds)}`);
  console.log(`  our MCP check_file calls: ${mcp.length} (errors seen: ${mcp.map((m) => m.errors_in_file).join(",") || "-"})`);
  console.log(`  gates: ${gates.map((g) => `r${g.round}:${g.status}(${g.findings})`).join(" ")}`);
  console.log(`  permissions asked: ${turns.reduce((a, t) => a + t.permissions, 0)}  stop: ${turns.map((t) => t.stop_reason).join(",")}`);
  console.log(`  tokens (prompt response): ${tokens || "n/a"}  usage_update: ${JSON.stringify(turns.at(-1)?.usage_update ?? null)}`);
}

// content-leak check: telemetry must not contain code, paths or compiler output
const forbidden = [/add\(/, /index\.ts/, /math\.ts/, /error TS/, /"3"/, /src\//];
const leaks = forbidden.filter((re) => re.test(text));
console.log(`\ncontent-leak check: ${leaks.length ? "LEAK " + leaks.join(" ") : "OK (no code, paths or compiler output in telemetry)"}`);
