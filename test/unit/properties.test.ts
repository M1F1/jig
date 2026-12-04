// Property-based tests (fast-check): invariants of the pure core, checked on generated inputs
// rather than on hand-picked examples. A failure prints the smallest input that breaks it.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { benchPlan, reliability, wilson } from "../../src/lab/bench.ts";
import { type Trajectory, trajectory } from "../../src/flow/metrics.ts";
import { holdoutIds, interfaceNames, renderInterface, taskId } from "../../src/lab/mine.ts";
import { resolveFactory, topology } from "../../src/flow/config.ts";
import { ALL_API_KEYS, HARNESSES, agentEnv } from "../../src/flow/harness.ts";
import { finalStatus, fingerprint } from "../../src/flow/run.ts";
import { poolFilter } from "../../src/context/lessons.ts";
import { type LiveEvent, parseInput } from "@jig/contracts/live.ts";
import { condense, mergeTrace, stepsOf } from "@jig/contracts/trace.ts";
import { bootstrap, mean } from "../../src/flow/numbers.ts";
import { DAY_MS, type Outcome, classify, isFinal, lineOutcome, outcomeMetrics, passed } from "../../src/trace/outcome.ts";
import { Objective, compare, objectiveReport, paretoFront, scoreOf, violates } from "../../src/lab/objective.ts";
import { decide, globToRegex, segments } from "../../src/flow/permissions.ts";
import { junitFailures } from "../../src/flow/plugins.ts";
import { type Candidate, configLacks, parsePolicy, recommend } from "../../src/lab/policy.ts";
import { containerMounts, dockerArgs } from "../../src/flow/runner.ts";
import { statsOf, totals } from "@jig/contracts/stats.ts";
import { parseSubtasks, pool, swarmStatus } from "../../src/flow/swarm.ts";
import { type Team, messageRule } from "../../src/flow/team.ts";
import { canonical, satisfies } from "@jig/contracts/util.ts";
import { foundMeta, noSubagents, readSubagent, subagentCalls, subagentRecords, subagentTree } from "@jig/contracts/subagents.ts";
import { emptyTranscript, transcriptUsage, withSubagents } from "@jig/contracts/usage.ts";

describe("subagents", () => {
  const usage = { input_tokens: 1, output_tokens: 2 };
  const say = (id: string, content: unknown[] = []) => `${JSON.stringify({ type: "assistant", message: { id, content, usage } })}\n`;
  const files: Record<string, string> = {
    a: say("a1", [{ type: "tool_use", id: "b", name: "Agent", input: {} }]) + say("a2"),
    b: say("b1") + say("b1") + say("a2"),
    c: say("c1"),
  };

  test("the tree and the totals do not depend on the order in which the files' bytes are read", () => {
    const run = (order: string[], size: number) => {
      const at = new Map<string, number>();
      let s = Object.keys(files).reduce((x, id) => foundMeta(x, id, { toolUseId: id }, 0), noSubagents());
      // the given order first, then enough rounds to read every file to its end
      for (const id of [...order, ...Object.keys(files).flatMap((f) => Array<string>(files[f].length).fill(f))]) {
        const from = at.get(id) ?? 0;
        at.set(id, from + size);
        [s] = readSubagent(s, id, new TextEncoder().encode(files[id].slice(from, from + size)), 0);
      }
      return { tree: subagentTree(subagentRecords(s)), total: transcriptUsage(withSubagents(emptyTranscript(), subagentCalls(s))) };
    };
    const whole = run([], 10_000);
    fc.assert(
      fc.property(fc.array(fc.constantFrom("a", "b", "c"), { maxLength: 40 }), fc.integer({ min: 1, max: 60 }), (order, size) => {
        expect(run(order, size)).toEqual(whole);
      }),
      { numRuns: 50 },
    );
  });
});

const word = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/);
const reversedKeys = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(reversedKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversedKeys(x)])) : v;

describe("outcomes of real work", () => {
  const lines = fc.array(fc.integer({ min: 0, max: 12 }).map(String)).map((x) => new Set(x));
  const steps = fc.array(fc.record({ by: fc.constantFrom("run" as const, "jig" as const, "hand" as const, undefined), lines }), { maxLength: 6 });

  test("fixed lines never outnumber the added ones, and survival is a share that waits for the horizon", () => {
    fc.assert(
      fc.property(lines, lines, steps, fc.option(lines, { nil: undefined }), (added, atLanding, later, atHorizon) => {
        const c = lineOutcome(added, atLanding, later, atHorizon);
        if (!added.size) return expect(c).toEqual({ added: 0 });
        expect(c.fixed_hand! + c.fixed_jig!).toBeLessThanOrEqual(c.added);
        if (!atHorizon) return expect(c.survival).toBeUndefined();
        expect(c.survival).toBeGreaterThanOrEqual(0);
        expect(c.survival).toBeLessThanOrEqual(1);
      }),
    );
  });

  test("a pending run has no landed metric and is not final", () => {
    const days = fc.integer({ min: 0, max: 40 });
    fc.assert(
      fc.property(days, days, days, (ended, now, horizon) => {
        const { landed, at } = classify({ ended: ended * DAY_MS, now: now * DAY_MS, horizon });
        const o: Outcome = { run: "r", landed, target: "main", horizon, fix_window: 2, evaluated_at: now * DAY_MS, final: isFinal(landed, at?.at, horizon, now * DAY_MS) };
        const old = passed(ended * DAY_MS, horizon, now * DAY_MS - 1);
        expect(landed).toBe(old ? "abandoned" : "pending");
        expect(o.final).toBe(landed === "abandoned");
        expect(outcomeMetrics(o)).toEqual(landed === "pending" ? {} : { landed: 0 });
      }),
    );
  });
});

describe("recommendations under a policy", () => {
  const evidence = fc.array(fc.record({ pass: fc.constantFrom(0, 1), cost_usd: fc.double({ min: 0, max: 10, noNaN: true }) }), { maxLength: 6 });
  const setups = fc.array(fc.record({ gated: fc.boolean(), verdict: fc.boolean(), human: fc.boolean(), runs: evidence }), { maxLength: 6 });
  const require = fc.record(
    { slots: fc.constantFrom([], ["v.security"]), verdict: fc.constant(true), human: fc.constant(true), max_cost_usd: fc.double({ min: 0.1, max: 10, noNaN: true }) },
    { requiredKeys: [] },
  );

  test("a setup that breaks require is never the recommendation", () => {
    fc.assert(
      fc.property(require, setups, (needs, list) => {
        const policy = parsePolicy({ version: 1, zones: { all: { require: needs, min_runs: 3 } } }).policy!;
        const candidates = list.map((s, i): Candidate => ({
          factory: "/f.yaml", variant: `e/${i}`, fp: `${i}`, bfp: `${i}`, topo: "t", stale: 0,
          cfg: resolveFactory({
            version: 1, slots: { v: { security: { plugin: "command" } } },
            workflow: {
              implement: { harness: "fake", prompt: "{task}", gate: s.gated ? ["v.security"] : [], verdict: s.verdict },
              ...(s.human ? { approve: { harness: "human", prompt: "ok?" } } : {}),
            },
          }).cfg!,
          runs: s.runs.map((metrics) => ({ zone: "all", kind: "bug", task: "t", metrics })),
        }));
        const r = recommend(policy, { zone: "all", kind: "bug" }, candidates, 1);
        const top = r.recommended;
        if (!top) return r.ranked.length === 0;
        const chosen = candidates.find((c) => c.variant === top.variant)!;
        const cost = top.median_cost_usd;
        const limit = needs.max_cost_usd;
        return configLacks(chosen.cfg, policy.zones[0].require).length === 0 && (limit === undefined || (cost !== undefined && cost <= limit));
      }),
      { numRuns: 60 },
    );
  });
});

describe("canonical JSON (config hashes)", () => {
  test("key order does not matter", () => {
    fc.assert(fc.property(fc.jsonValue(), (v) => canonical(reversedKeys(v)) === canonical(v)));
  });
  test("it is valid JSON that reads back to the same canonical form", () => {
    fc.assert(fc.property(fc.jsonValue(), (v) => canonical(JSON.parse(canonical(v))) === canonical(v)));
  });
});

describe("the status rule", () => {
  const status = fc.constantFrom("pass", "fail_gate", "gate_error", "timeout", "agent_error", "refusal");
  const hidden = fc.array(
    fc.record({ c: fc.record({ role: fc.constantFrom("block", "warn", "shadow") }), r: fc.record({ status: fc.constantFrom("pass", "fail", "error", "identity") }) }),
    { maxLength: 4 },
  );
  const names = fc.array(word, { maxLength: 3 });
  test("a stage without a verdict never ends in fail_review", () => {
    fc.assert(fc.property(status, hidden, names, names, (s, h, require, used) => finalStatus(s, h as never, require, new Set(used)) !== "fail_review"));
  });
  test("with one, only an approval after passing gates can pass", () => {
    const verdict = fc.option(fc.record({ approve: fc.boolean() }), { nil: null });
    fc.assert(fc.property(status, hidden, verdict, (s, h, v) => finalStatus(s, h as never, [], new Set(), v) !== "pass" || (s === "pass" && v?.approve === true)));
  });
});

describe("the lesson pool", () => {
  // small sets of values, so that the rules meet often
  const id = fc.constantFrom("t1", "t2", "t3");
  const text = fc.constantFrom("one", "two", "three");
  const time = fc.integer({ min: 0, max: 20 });
  const run = fc.record({ run: fc.constantFrom("r1", "r2"), taskId: id, task: text });
  const candidate = fc.record(
    { run: fc.constantFrom("r1", "r2", "r3"), taskId: id, task: text, project: fc.constantFrom("/p", "/q"), bench: fc.constantFrom("b1", "b2"), started: time, ended: time },
    { requiredKeys: ["run", "taskId", "task", "project", "started"] },
  );
  const context = fc.record(
    { project: fc.constant("/p"), before: time, bench: fc.record({ id: fc.constantFrom("b1", "b2"), started: time, holdout: fc.array(fc.record({ id, text }), { maxLength: 2 }) }) },
    { requiredKeys: ["project"] },
  );

  test("nothing that passes has the run's task, started after a snapshot's base date, or belongs to a holdout task", () => {
    fc.assert(
      fc.property(run, fc.array(candidate, { maxLength: 8 }), context, (r, pool, c) =>
        pool.filter((x) => poolFilter(r, x, c)).every((x) =>
          x.taskId !== r.taskId && x.task !== r.task && x.run !== r.run &&
          (c.before === undefined || x.started < c.before) &&
          !(c.bench?.holdout ?? []).some((t) => t.id === x.taskId || t.text === x.task) &&
          (!c.bench || (x.bench !== c.bench.id && x.started < c.bench.started)),
        )),
    );
  });
});

describe("topology id", () => {
  const harness = fc.constantFrom("opencode", "claude", "codex", "cursor", "fake");
  const workflow = (ids: string[], harnesses: string[], models: string[]) =>
    Object.fromEntries(ids.map((id, i) => [id, { harness: harnesses[i % harnesses.length], prompt: `do ${id}`, options: { model: models[i % models.length] } }]));
  const topo = (wf: Record<string, unknown>) => {
    const r = resolveFactory({ version: 1, workflow: wf });
    if (!r.cfg) throw new Error(r.problems.join("; "));
    return topology(r.cfg);
  };
  const ids = fc.uniqueArray(word, { minLength: 1, maxLength: 6 });

  test("bindings (harness, model, prompt) are not the shape: rebinding keeps the id", () => {
    fc.assert(
      fc.property(ids, fc.array(harness, { minLength: 1 }), fc.array(harness, { minLength: 1 }), fc.array(word, { minLength: 1 }), (ids, h1, h2, models) =>
        topo(workflow(ids, h1, ["m"])) === topo(workflow(ids, h2, models)),
      ),
    );
  });
  test("a different number of stages is a different topology", () => {
    fc.assert(
      fc.property(ids, word, (ids, extra) => {
        fc.pre(!ids.includes(extra));
        return topo(workflow(ids, ["fake"], ["m"])) !== topo(workflow([...ids, extra], ["fake"], ["m"]));
      }),
    );
  });
});

describe("parseInput (every adapter's commands)", () => {
  const KNOWN = new Set(["steer", "interrupt", "pause", "stop", "status", "stats", "help", "approve", "reject", "error"]);
  test("never throws and always gives a known command", () => {
    fc.assert(fc.property(fc.string(), (s) => KNOWN.has(parseInput(s).c)));
  });
  test("plain text is a message, trimmed", () => {
    const plain = fc.string({ minLength: 1 }).filter((s) => s.trim() !== "" && !/^[!/]/.test(s.trim()));
    fc.assert(fc.property(plain, (s) => expect(parseInput(s)).toEqual({ c: "steer", text: s.trim() })));
  });
  test("/approve and /reject carry their note", () => {
    const note = fc.string().filter((s) => s.trim() !== "");
    fc.assert(
      fc.property(fc.constantFrom("approve", "reject"), note, (c, n) => {
        expect(parseInput(`/${c} ${n}`)).toEqual({ c, text: n.trim() } as never);
      }),
    );
  });
});

describe("permission rules", () => {
  const command = fc.array(word.filter((w) => w !== "cd"), { minLength: 1, maxLength: 4 }).map((t) => t.join(" "));
  const sep = fc.constantFrom(" && ", " || ", "; ", " | ", "\n");

  test("segments never throw", () => {
    fc.assert(fc.property(fc.string(), (s) => segments(s) === null || Array.isArray(segments(s))));
  });
  test("a compound command is the segments of its parts", () => {
    fc.assert(fc.property(command, sep, command, (a, s, b) => expect(segments(`${a}${s}${b}`)).toEqual([...segments(a)!, ...segments(b)!])));
  });
  test("deny wins: a denied segment anywhere denies the whole command, whatever is allowed", () => {
    fc.assert(
      fc.property(fc.array(command, { minLength: 1, maxLength: 4 }), fc.nat(), fc.array(word), (parts, pick, allow) => {
        const denied = parts[pick % parts.length].split(" ")[0];
        const perms = { execute: { allow: [...allow, ...parts], deny: [denied] } };
        return !decide(perms, ["execute"], "execute", parts.join(" && "), "/w").allow;
      }),
    );
  });
  test("without rules for a kind, the kind alone decides (inside the worktree)", () => {
    const kind = fc.constantFrom("read", "edit", "delete", "execute", "search", "fetch");
    const inside = fc.array(word, { minLength: 1, maxLength: 3 }).map((p) => p.join("/"));
    fc.assert(
      fc.property(kind, fc.subarray(["read", "edit", "delete", "execute", "search", "fetch"] as const), fc.option(inside), (k, allowKinds, subject) =>
        decide({}, [...allowKinds], k, subject ?? undefined, "/w").allow === (allowKinds as readonly string[]).includes(k),
      ),
    );
  });
  test("no write leaves the worktree: an absolute path elsewhere is rejected under any rules", () => {
    const path = fc.array(word, { minLength: 1, maxLength: 4 }).map((p) => `/${p.join("/")}`);
    const rules = fc.record({ allow: fc.array(fc.constantFrom("**", "*", "src/**", "")), deny: fc.array(fc.constantFrom("x/**")) });
    fc.assert(
      fc.property(path, rules, fc.constantFrom("edit", "delete", "move"), (p, r, kind) => {
        fc.pre(!p.startsWith("/wt/") && p !== "/wt");
        return !decide({ [kind]: r }, ["edit", "delete", "move"], kind, p, "/wt").allow;
      }),
    );
  });
  test("an allowlist of paths is a scope: what it allows is a subset of it", () => {
    const rel = fc.array(fc.constantFrom("src", "test", "a.ts", "b.md", ".."), { minLength: 1, maxLength: 4 }).map((p) => p.join("/"));
    fc.assert(
      fc.property(rel, fc.array(fc.constantFrom("src/**", "test/*.ts", "b.md"), { minLength: 1 }), (p, allow) => {
        const d = decide({ edit: { allow, deny: [] } }, ["edit"], "edit", p, "/wt");
        return !d.allow || d.rule.startsWith("allow.");
      }),
    );
  });
  test("a path without wildcards matches itself only; ** matches any path", () => {
    const path = fc.array(word, { minLength: 1, maxLength: 4 }).map((p) => p.join("/"));
    fc.assert(
      fc.property(path, path, (p, q) => {
        expect(globToRegex(p).test(p)).toBe(true);
        expect(globToRegex(p).test(q)).toBe(p === q);
        expect(globToRegex("**").test(q)).toBe(true);
      }),
    );
  });
});

describe("version ranges", () => {
  const v = fc.tuple(fc.nat(30), fc.nat(30), fc.nat(30)).map((x) => x.join("."));
  test("exactly one of <, =, > holds", () => {
    fc.assert(fc.property(v, v, (a, b) => [satisfies(a, `<${b}`), satisfies(a, `=${b}`), satisfies(a, `>${b}`)].filter(Boolean).length === 1));
  });
  test(">=b and <c is the same as both", () => {
    fc.assert(fc.property(v, v, v, (a, b, c) => satisfies(a, `>=${b} <${c}`) === (satisfies(a, `>=${b}`) && satisfies(a, `<${c}`))));
  });
});

describe("mined tasks", () => {
  const ids = fc.uniqueArray(word, { maxLength: 30 });
  test("the split is deterministic for a seed, and its holdout share is within 1 task of p", () => {
    fc.assert(
      fc.property(ids, fc.double({ min: 0, max: 1, noNaN: true }), fc.integer(), (ids, p, seed) => {
        const held = holdoutIds(ids, p, seed);
        expect(holdoutIds([...ids].reverse(), p, seed)).toEqual(held);
        expect(Math.abs(held.size - p * ids.length)).toBeLessThanOrEqual(1);
        expect([...held].every((id) => ids.includes(id))).toBe(true);
      }),
    );
  });
  test("any subject gives a valid task id of at most 48 characters", () => {
    fc.assert(fc.property(fc.stringMatching(/^[0-9a-f]{40}$/), fc.string({ unit: "binary", maxLength: 100 }), (sha, subject) => /^[0-9a-f]{7}(-[a-z0-9]+)*$/.test(taskId(sha, subject)) && taskId(sha, subject).length <= 48));
  });
});

describe("the interface section", () => {
  const name = fc.stringMatching(/^[a-z]{4,12}$/).map((n) => `n_${n}`);
  const value = fc.stringMatching(/^[a-z0-9 ]{0,40}$/);
  const declarations = fc.uniqueArray(fc.record({ name, value }), { minLength: 1, maxLength: 5, selector: (d) => d.name });
  test("it never holds a line of the hidden test files longer than 20 characters", () => {
    fc.assert(
      fc.property(declarations, fc.array(fc.string({ maxLength: 60 })), fc.nat(), (ds, noise, copy) => {
        const source = ds.map((d) => `export const ${d.name} = "${d.value}";`);
        // assertions, free lines, and one declaration copied into the test
        const text = [
          `import { ${ds.map((d) => d.name).join(", ")} } from "../src/a.ts";`,
          ...ds.map((d) => `test("${d.name} works", () => expect(${d.name}).toBe("${d.value}"));`),
          ...noise,
          source[copy % source.length].slice(0, -1),
        ].join("\n");
        const hidden = [{ path: "test/a.test.ts", text }];
        const names = interfaceNames(hidden, () => undefined, (p) => (p === "src/a.ts" ? source.join("\n") : undefined));
        const section = renderInterface(names, hidden)!;
        const code = section.split("```ts\n")[1];
        expect(names).toHaveLength(ds.length);
        text.split("\n").map((l) => l.trim()).filter((l) => l.length > 20).forEach((l) => expect(code).not.toContain(l));
      }),
    );
  });
});

describe("the orchestrator's plan", () => {
  const sw = { from: "analyze", file: ".jig/subtasks.json", roles: { dev: { description: "", gate: [] }, qa: { description: "", gate: [], models: ["fast"] } }, parallel: 2, max_agents: 6 } as never;
  const subtask = fc.record({ id: word, role: fc.constantFrom("dev", "qa"), task: fc.string({ minLength: 1 }) });
  const plan = fc.uniqueArray(subtask, { minLength: 1, maxLength: 6, selector: (s) => s.id });

  test("any text, or any JSON, is either a plan or a list of problems; it never throws", () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.jsonValue().map((j) => JSON.stringify(j))), (t) => {
      const r = parseSubtasks(t, sw);
      return r.subtasks ? r.problems.length === 0 : r.problems.length > 0;
    }));
  });
  test("a valid plan reads back as written", () => {
    fc.assert(fc.property(plan, (p) => expect(parseSubtasks(JSON.stringify({ subtasks: p }), sw)).toEqual({ subtasks: p, problems: [] })));
  });
  test("an id used twice is a problem the orchestrator is told about", () => {
    fc.assert(fc.property(plan, (p) => parseSubtasks(JSON.stringify({ subtasks: [...p, p[0]] }), sw).problems.some((x) => x.includes(`${p[0].id} is used twice`))));
  });
});

describe("swarm status and pool", () => {
  const status = fc.constantFrom("pass", "fail_gate", "timeout", "stopped", "agent_error");
  test("pass only when every agent passed, nothing conflicted and the gates passed; stopped first", () => {
    fc.assert(
      fc.property(fc.array(status.map((s) => ({ status: s }))), fc.nat(3), fc.constantFrom("pass", "fail_gate"), (agents, conflicts, gate) => {
        const s = swarmStatus(agents, conflicts, gate);
        expect(s === "pass").toBe(agents.every((a) => a.status === "pass") && conflicts === 0 && gate === "pass");
        if (agents.some((a) => a.status === "stopped")) expect(s).toBe("stopped");
      }),
    );
  });
  test("pool keeps order and never runs more than n at a time", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat(3)), fc.integer({ min: 1, max: 5 }), async (delays, n) => {
        let running = 0;
        let peak = 0;
        const out = await pool(delays, n, async (d, i) => {
          peak = Math.max(peak, ++running);
          await Bun.sleep(d);
          running--;
          return i * 2;
        });
        expect(out).toEqual(delays.map((_, i) => i * 2));
        expect(peak).toBeLessThanOrEqual(n);
      }),
      { numRuns: 30 },
    );
  });
});

describe("stats", () => {
  const turn = fc.record({ stage: fc.constantFrom("plan", "build"), tokens_in: fc.nat(10_000), tokens_out: fc.nat(10_000) });
  test("token totals are the sum of the turns, however stages interleave", () => {
    fc.assert(
      fc.property(fc.array(turn), (turns) => {
        const events = [
          { e: "stage.start", stage: "plan", visit: 1, harness: "x" },
          { e: "stage.start", stage: "build", visit: 1, harness: "x" },
          ...turns.map((t, i) => ({ e: "turn", visit: 1, round: i, ms: 1, stop: "end_turn", ...t })),
        ] as LiveEvent[];
        const t = totals(statsOf(events));
        expect(t.tokens.total).toBe(turns.reduce((a, x) => a + x.tokens_in + x.tokens_out, 0));
        expect(statsOf(events).stages.map((s) => s.turns)).toEqual(["plan", "build"].map((st) => turns.filter((x) => x.stage === st).length));
      }),
    );
  });
});

describe("the full trace and the condensed log", () => {
  const SECRET = "SECRET";
  const content = fc.string({ maxLength: 12 }).map((s) => `${SECRET}${s}`);
  const chunk = fc.record({
    sessionUpdate: fc.constantFrom("agent_message_chunk", "agent_thought_chunk"),
    messageId: fc.option(fc.constantFrom("m", "n"), { nil: undefined }),
    content: fc.record({ type: fc.constant("text"), text: content }),
  });
  const call = fc.record({
    sessionUpdate: fc.constantFrom("tool_call", "tool_call_update"),
    toolCallId: fc.constantFrom("a", "b"),
    status: fc.option(fc.constantFrom("pending", "completed", "failed"), { nil: undefined }),
    rawInput: fc.option(fc.record({ command: fc.constantFrom("bun test", "ls"), new_string: content }), { nil: undefined }),
    rawOutput: fc.option(content, { nil: undefined }),
  });
  const events = fc.array(fc.oneof(chunk, call)).map((updates) => updates.map((update, i): LiveEvent => ({ e: "agent", ts: i, stage: "s", visit: 1, update, n: i + 1 })));
  const condensed = (all: LiveEvent[]) => all.map((e) => (e.e === "agent" ? { ...e, update: condense(e.update) } : e));

  test("the condensed log holds no content, and the trace gives every update back", () => {
    fc.assert(
      fc.property(events, (all) => {
        expect(JSON.stringify(condensed(all))).not.toContain(SECRET);
        expect(mergeTrace(condensed(all), all)).toEqual(all);
      }),
    );
  });

  test("both make the same steps: calls, statuses and the length of every text", () => {
    const shape = (all: LiveEvent[]) => stepsOf(all).map((s) => (s.type === "tool" ? [s.type, s.id, s.status] : s.type === "message" || s.type === "thought" ? [s.type, s.text.length + s.omitted] : [s.type]));
    fc.assert(
      fc.property(events, (all) => {
        expect(shape(condensed(all))).toEqual(shape(all));
        expect(statsOf(condensed(all))).toEqual(statsOf(all));
        // every event is in exactly one step
        expect(stepsOf(all).flatMap((s) => s.events)).toHaveLength(all.length);
      }),
    );
  });
});

describe("junit reports", () => {
  test("any text parses without throwing", () => {
    fc.assert(fc.property(fc.string(), (s) => Array.isArray(junitFailures(s))));
  });
});

describe("container runner", () => {
  const path = fc.stringMatching(/^\/[a-z0-9/_-]+$/);
  const base = {
    worktree: "/wt", stageDir: "/stage", gitCommonDir: "/repo/.git", gitDir: "/repo/.git/worktrees/wt", jigRoot: "/jig",
    jigModules: "/modules", logs: ["/run/live.ndjson", "/home/telemetry.jsonl"], linked: ["/project/node_modules"], home: "/home/me",
  };
  const writable = new Set([base.worktree, base.stageDir, base.gitDir, ...base.logs]);

  test("every mount is a same-path bind; only the stage's own paths are writable", () => {
    fc.assert(
      fc.property(fc.array(path, { maxLength: 6 }), (extra) => {
        const mounts = containerMounts({ ...base, extra: extra.map((src) => ({ src })) });
        return mounts.every((m) => m.src === m.dst && (m.mode !== "rw" || writable.has(m.src)));
      }),
    );
  });

  test("neither / nor the user's home is ever mounted", () => {
    fc.assert(
      fc.property(fc.array(path, { maxLength: 4 }), (extra) => {
        const mounts = containerMounts({ ...base, extra: [...extra, "/", "/home/me", "~/", "~"].map((src) => ({ src, readonly: false })) });
        return mounts.every((m) => m.src !== "/" && m.src !== base.home);
      }),
    );
  });

  test("docker run is always interactive, disposable and scoped to a user", () => {
    fc.assert(
      fc.property(path, path, fc.nat(), fc.nat(), (image, cwd, uid, gid) => {
        const args = dockerArgs({ name: "jig-r1-implement", image, network: "none", uid, gid, cwd, home: "/stage/home", env: [], launchEnv: {}, mounts: [], command: ["bun"] });
        return args.includes("-i") && args.includes("--rm") && args.includes("--user") && args.includes(`${uid}:${gid}`);
      }),
    );
  });
});

describe("billing: subscription never leaks an API key to the agent", () => {
  const keyNames = fc.constantFrom(...ALL_API_KEYS);
  const hostEnv = fc.dictionary(fc.oneof(keyNames, word, fc.constantFrom("PATH", "HOME", "CLAUDE_CODE_OAUTH_TOKEN")), fc.string({ minLength: 1 }));
  const adapterKeys = fc.constantFrom(...Object.values(HARNESSES).map((a) => a.apiKeys));
  test("under subscription no API key name reaches the agent env, whatever the host holds", () => {
    fc.assert(
      fc.property(hostEnv, adapterKeys, fc.array(fc.oneof(keyNames, word)), (host, keys, pass) => {
        const env = agentEnv(host, {}, pass, "subscription", keys);
        return ALL_API_KEYS.every((k) => !(k in env));
      }),
    );
  });
  test("under api only the adapter's own keys pass", () => {
    fc.assert(
      fc.property(hostEnv, adapterKeys, (host, keys) => {
        const env = agentEnv(host, {}, [], "api", keys);
        return ALL_API_KEYS.every((k) => keys.includes(k) || !(k in env));
      }),
    );
  });
  test("billing is a binding: it changes the fingerprint, never the topology", () => {
    fc.assert(
      fc.property(fc.uniqueArray(word, { minLength: 1, maxLength: 5 }), (ids) => {
        const wf = Object.fromEntries(ids.map((id) => [id, { harness: "fake", prompt: `do ${id}` }]));
        const a = resolveFactory({ version: 1, workflow: wf });
        const b = resolveFactory({ version: 1, billing: "api", workflow: Object.fromEntries(ids.map((id) => [id, { ...wf[id], billing: "subscription" }])) });
        if (!a.cfg || !b.cfg) throw new Error([...a.problems, ...b.problems].join("; "));
        const l = (cfg: NonNullable<typeof a.cfg>) => ({ cfg, dir: ".", path: "f.yaml", variant: "base" });
        return topology(a.cfg) === topology(b.cfg) && fingerprint(l(a.cfg), new Map()) !== fingerprint(l(b.cfg), new Map());
      }),
    );
  });
});

describe("team: channels and waits", () => {
  const role = fc.constantFrom("coder", "writer", "qa");
  const pair = fc.tuple(role, role);
  const team = (channels: [string, string][] | undefined): Team => ({ channels, ask_timeout_s: 300, max_messages: 20 });
  const topo = (channels: [string, string][]) => {
    const r = resolveFactory({
      version: 1,
      workflow: {
        plan: { harness: "fake", prompt: "p" },
        build: { harness: "fake", prompt: "b", swarm: { from: "plan", roles: { coder: {}, writer: {}, qa: {} }, team: { channels } } },
      },
    });
    if (!r.cfg) throw new Error(r.problems.join("; "));
    return topology(r.cfg);
  };

  test("the order of channels and of the roles in a pair does not change the topology id", () => {
    fc.assert(
      fc.property(fc.array(pair, { maxLength: 6 }), fc.nat(), (channels, k) => {
        const flipped = [...channels].reverse().map(([a, b]): [string, string] => [b, a]);
        const at = k % (flipped.length || 1);
        return topo(channels) === topo([...flipped.slice(at), ...flipped.slice(0, at)]);
      }),
    );
  });

  test("messageRule never allows a message outside the channels", () => {
    fc.assert(
      fc.property(fc.array(pair, { maxLength: 4 }), fc.array(role, { minLength: 2, maxLength: 5 }), fc.nat(), fc.nat(), (channels, rs, i, j) => {
        const roles = Object.fromEntries(rs.map((r, n) => [`a${n}`, r]));
        const from = `a${i % rs.length}`;
        const to = `a${j % rs.length}`;
        const v = messageRule(team(channels), roles, from, to);
        return !v.ok || (from !== to && channels.some(([x, y]) => (x === roles[from] && y === roles[to]) || (x === roles[to] && y === roles[from])));
      }),
    );
  });

  test("a cycle of waits is always rejected", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 8 }), (n) => {
        const ids = Array.from({ length: n }, (_, i) => `a${i}`);
        const roles = Object.fromEntries(ids.map((id) => [id, "coder"]));
        const waits = Object.fromEntries(ids.slice(0, -1).map((id, i) => [id, ids[i + 1]])); // a0 → a1 → ... → a(n-1)
        return !messageRule(team(undefined), roles, ids[n - 1], ids[0], { sent: {}, waits }, "ask").ok;
      }),
    );
  });
});

describe("benchPlan", () => {
  const names = fc.uniqueArray(word, { minLength: 1, maxLength: 5 });
  const input = [names, names, fc.integer({ min: 1, max: 4 }), fc.nat()] as const;
  const key = (c: { task: string; variant: string; repeat: number }) => `${c.task} ${c.variant} ${c.repeat}`;

  test("every (task, variant, repeat) appears exactly once", () => {
    fc.assert(
      fc.property(...input, (tasks, variants, repeats, seed) => {
        const keys = benchPlan(tasks, variants, repeats, seed).map(key);
        return keys.length === tasks.length * variants.length * repeats && new Set(keys).size === keys.length;
      }),
    );
  });
  test("every prefix that ends a repeat covers every task × variant, once per repeat", () => {
    fc.assert(
      fc.property(...input, (tasks, variants, repeats, seed) => {
        const plan = benchPlan(tasks, variants, repeats, seed);
        const size = tasks.length * variants.length;
        return Array.from({ length: repeats }, (_, i) => i + 1).every((r) => {
          const prefix = plan.slice(0, r * size);
          return prefix.every((c) => c.repeat <= r) && tasks.every((t) => variants.every((v) => prefix.filter((c) => c.task === t && c.variant === v).length === r));
        });
      }),
    );
  });
});

describe("eval hygiene", () => {
  const byTask = fc.array(fc.array(fc.boolean(), { maxLength: 6 }), { maxLength: 8 });

  test("pass^k ≤ the pass rate ≤ pass@k", () => {
    fc.assert(
      fc.property(byTask, (runs) => {
        const { pass_pow_k: pow, pass_rate: rate, pass_at_k: at } = reliability("v", runs);
        if (rate === undefined || at === undefined) return runs.every((r) => r.length === 0);
        return rate <= at && (pow === undefined || pow <= rate);
      }),
    );
  });
  test("protected_broken is never 1 when protected_changed is 0", () => {
    const change = fc.record({ path: fc.constantFrom("test/a", "test/b", "src/a"), status: fc.constantFrom("A", "M", "D"), added: fc.nat(), deleted: fc.nat() });
    const status = fc.constantFrom("pass", "fail", "error", "identity");
    fc.assert(
      fc.property(fc.array(change), fc.array(status), (changes, statuses) => {
        const gates = statuses.map((s): LiveEvent => ({ e: "gate", stage: "s", visit: 1, round: 1, slot: "v.base", plugin: "overlay-test", visibility: "hidden", status: s, findings: 0 }));
        const end: LiveEvent = { e: "run.end", run: "r", status: "pass", ms: 1, tokens: 1, changes };
        const m = trajectory([...gates, end], { protect: ["test/**"], protect_check: "v.base" });
        return m.protected_broken !== 1 || (m.protected_changed ?? 0) > 0;
      }),
    );
  });
  test("protected_changed is 0 without protect", () => {
    const change = fc.record({ path: fc.string(), status: fc.constantFrom("A", "M", "D"), added: fc.nat(), deleted: fc.nat() });
    fc.assert(
      fc.property(fc.option(fc.array(change), { nil: undefined }), fc.constantFrom<Trajectory>({}, { protect: [] }), (changes, t) => {
        const end: LiveEvent = { e: "run.end", run: "r", status: "pass", ms: 1, tokens: 1, ...(changes ? { changes } : {}) };
        const m = trajectory([end], t);
        return m.protected_changed === 0 && m.protected_deleted_lines === 0;
      }),
    );
  });
});

describe("wilson interval", () => {
  const counts = fc.integer({ min: 1, max: 500 }).chain((n) => fc.tuple(fc.integer({ min: 0, max: n }), fc.constant(n)));

  test("contains the observed rate and stays inside [0, 1]", () => {
    fc.assert(
      fc.property(counts, ([passes, n]) => {
        const [lo, hi] = wilson(passes, n);
        return lo >= 0 && hi <= 1 && lo <= passes / n && passes / n <= hi;
      }),
    );
  });
  test("more runs at the same rate give a narrower interval", () => {
    const width = ([lo, hi]: [number, number]) => hi - lo;
    fc.assert(fc.property(counts, fc.integer({ min: 2, max: 20 }), ([passes, n], k) => width(wilson(passes * k, n * k)) < width(wilson(passes, n))));
  });
});

describe("objectives", () => {
  const goal = fc.constantFrom("max" as const, "min" as const);
  const small = fc.integer({ min: 0, max: 4 });
  const metrics = fc.record({ pass: fc.integer({ min: 0, max: 1 }), ms: small, tokens: small }, { requiredKeys: [] });
  const objective = fc
    .record({ goal, worst: small, max: fc.option(small), tiebreak: goal })
    .map(({ goal, worst, max, tiebreak }) =>
      Objective.parse({ metric: "ms", goal, worst, constraints: max === null ? {} : { tokens: { max } }, tiebreak: [{ metric: "tokens", goal: tiebreak }] }),
    );

  test("the score is always the metric's value or worst", () => {
    fc.assert(fc.property(objective, metrics, (o, m) => scoreOf(o, m) === (violates(o, m) || m.ms === undefined ? o.worst : m.ms)));
  });
  test("mean ranks over k variants sum to k(k+1)/2 per task", () => {
    const input = fc.integer({ min: 1, max: 5 }).chain((k) => {
      const variants = Array.from({ length: k }, (_, i) => `v${i}`);
      return fc.tuple(fc.constant(variants), fc.tuple(...variants.map(() => fc.array(metrics, { minLength: 1, maxLength: 4 }))));
    });
    fc.assert(
      fc.property(objective, input, (o, [variants, perVariant]) => {
        const runs = variants.flatMap((variant, i) => perVariant[i].map((m) => ({ task: "t", variant, metrics: m })));
        const r = objectiveReport(runs, { objective: o, tasks: {} }, { variants, tasks: ["t"] });
        const sum = r.overall.reduce((a, v) => a + v.mean_rank!, 0);
        return Math.abs(sum - (variants.length * (variants.length + 1)) / 2) < 1e-9;
      }),
      { numRuns: 30 },
    );
  });
  test("the Pareto front is never empty for a non-empty input, and no member is dominated", () => {
    const points = fc.array(fc.record({ score: small, tiebreak: fc.option(small, { nil: undefined }) }), { minLength: 1, maxLength: 8 });
    fc.assert(
      fc.property(points, goal, goal, (xs, first, second) => {
        const named = xs.map((p, i) => ({ variant: `v${i}`, ...p }));
        const front = paretoFront(named, [first, second]);
        const atLeast = (g: "max" | "min", a?: number, b?: number) => compare(g, a, b) <= 0;
        const dominated = (p: (typeof named)[number]) =>
          named.some((q) => atLeast(first, q.score, p.score) && atLeast(second, q.tiebreak, p.tiebreak) && (compare(first, q.score, p.score) < 0 || compare(second, q.tiebreak, p.tiebreak) < 0));
        return front.length > 0 && named.every((p) => front.includes(p.variant) !== dominated(p));
      }),
    );
  });
  test("the bootstrap interval contains the mean and stays within the values", () => {
    fc.assert(
      fc.property(fc.array(fc.double({ min: -1000, max: 1000, noNaN: true }), { minLength: 1, maxLength: 20 }), fc.nat(), (xs, seed) => {
        const [low, high] = bootstrap(xs, seed, 100)!;
        const m = mean(xs)!;
        return low <= m && m <= high && low >= Math.min(...xs) - 1e-9 && high <= Math.max(...xs) + 1e-9;
      }),
      { numRuns: 50 },
    );
  });
});

describe("runner is a binding, not part of the topology", () => {
  const stageIds = fc.uniqueArray(word, { minLength: 1, maxLength: 6 });
  const stages = (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, { harness: "fake", prompt: `do ${id}`, options: { model: "m" } }]));
  test("adding a docker runner keeps the same topology id", () => {
    fc.assert(
      fc.property(stageIds, (ids) => {
        const wf = stages(ids);
        const docker = { docker: { image: "oven/bun:1.4.4-debian", env: ["OPENAI_API_KEY"], mounts: [{ src: "~/.config/tool" }] } };
        const plain = resolveFactory({ version: 1, workflow: wf });
        const bound = resolveFactory({
          version: 1,
          runner: docker,
          workflow: Object.fromEntries(Object.entries(wf).map(([id, st]) => [id, { ...st, runner: "host" }])),
        });
        if (!plain.cfg || !bound.cfg) throw new Error([...plain.problems, ...bound.problems].join("; "));
        return topology(plain.cfg) === topology(bound.cfg);
      }),
    );
  });
});
