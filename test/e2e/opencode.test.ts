// End to end, the top of the pyramid: the demo factory on a real harness (OpenCode, its default free
// model). Slow and it spends tokens, so it runs only on request: bun run test:e2e
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFactory } from "../../src/flow/config.ts";
import type { Live, LiveEvent } from "@jig/contracts/live.ts";
import { runWorkflow } from "../../src/flow/run.ts";
import { statsOf } from "@jig/contracts/stats.ts";
import { git, which } from "@jig/contracts/util.ts";
import { JIG_ROOT } from "../../src/flow/root.ts";

const enabled = process.env.JIG_E2E === "1" && which("opencode", [join(JIG_ROOT, "node_modules/.bin")]) !== null;

describe.skipIf(!enabled)("e2e: the demo factory on OpenCode", () => {
  test("plan → implement passes its gates, and the run is measured", async () => {
    const project = mkdtempSync(join(tmpdir(), "jig-e2e-"));
    cpSync(join(JIG_ROOT, "examples/demo/project"), project, { recursive: true });
    git(project, ["init", "-q", "-b", "main"]);
    git(project, ["add", "-A"]);
    git(project, ["commit", "-q", "-m", "init"]);
    const events: LiveEvent[] = [];
    const r = await runWorkflow({
      l: loadFactory(join(JIG_ROOT, "examples/demo/factory.yaml")),
      project,
      task: "Fix issue ENG-1.",
      quiet: true,
      attach: (live: Live) => live.subscribe((e) => events.push(e)),
    });
    expect(r.status).toBe("pass");
    const s = statsOf(events);
    expect(s.stages.map((x) => x.stage)).toEqual(["plan", "implement"]);
    expect(s.stages.every((x) => x.tokens.total > 0)).toBe(true);
  }, 600_000);
});
