import { describe, expect, test } from "bun:test";
import { resolveFactory, topology } from "../../src/flow/config.ts";
import {
  type Candidate, DIFF_LIMIT, FEEDBACK_LINES, type PoolContext, type PoolEntry, SECTION_LIMIT, answerHistory, candidateOf, cut, cutDiff, jaccard, lessonOf,
  lessonsSection, pathsIn, poolFilter, renderLesson, search, similar, validateHistory, wordsOf,
} from "../../src/context/lessons.ts";
import type { LiveEvent } from "@jig/contracts/live.ts";
import { BUILT_IN_METRICS, lessonMetrics } from "../../src/flow/metrics.ts";
import { contextHistory } from "../../src/flow/run.ts";
import { proxyToolNames } from "../../src/flow/session.ts";
import { type TelemetryEvent, TelemetryEvent as Schema } from "@jig/contracts/telemetry.ts";

const start = (o: Partial<Extract<LiveEvent, { e: "run.start" }>> = {}): LiveEvent => ({
  e: "run.start", ts: 100, run: "r1", task: "add the cache", task_id: "t-1", variant: "base", topo: "t", stages: [], project: "/p", ...o,
});
const stage = (id: string): LiveEvent => ({ e: "stage.start", stage: id, visit: 1, harness: "fake" });
type Gate = Extract<LiveEvent, { e: "gate" }>;
const gate = (slot: string, status: string, o: Partial<Gate> = {}): LiveEvent => ({
  e: "gate", stage: "implement", visit: 1, round: 1, slot, plugin: "tsc", visibility: "agent", role: "block", status, findings: 1, ...(status === "fail" ? { text: `${slot} says no` } : {}), ...o,
});
const turn = (round: number, paths: string[] = []): LiveEvent => ({
  e: "turn", stage: "implement", visit: 1, round, ms: 1, stop: "end_turn", changes: paths.map((path) => ({ path, status: "M", added: 2, deleted: 1 })),
});
const done = (status = "pass", changes?: { path: string; status: string; added: number; deleted: number }[]): LiveEvent => ({
  e: "run.end", ts: 200, run: "r1", status, ms: 1, tokens: 1, ...(changes ? { changes } : {}),
});

describe("lessonOf", () => {
  const events: LiveEvent[] = [
    start(), stage("implement"), turn(1, ["a.ts"]),
    gate("tests.unit", "fail", { text: Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") }),
    gate("secret.hidden", "fail", { visibility: "hidden" }),
    gate("secret.judge", "fail", { plugin: "judge", visibility: "gate" }),
    gate("secret.shadow", "fail", { role: "shadow" }),
    { e: "judge", stage: "implement", visit: 1, slot: "secret.judge", sample: 1, scores: { scope: 1 }, reasons: { scope: "secret reason" } },
    turn(2, ["src/cache.ts"]), gate("tests.unit", "pass", { round: 2 }),
    { e: "verdict", stage: "review", visit: 1, approve: false, summary: "no", comments: [{ file: "a.ts", line: 2, text: "fix" }] },
    { e: "steer", stage: "implement", text: "use a map", via: "queued" },
    { e: "steer", stage: "implement", text: "from an agent", via: "injected", from: "build/a" },
    { e: "answer", stage: "approve", approve: true, text: "go on" },
    { e: "answer", stage: "approve", approve: true },
    { e: "handoff", stage: "plan", visit: 1, text: "the plan" },
    done("fail_hidden", [{ path: "src/cache.ts", status: "A", added: 9, deleted: 0 }]),
  ];
  const lesson = lessonOf(events)!;

  test("hidden checks, judges and shadow checks never appear, neither results nor slot names", () => {
    expect(JSON.stringify(lesson)).not.toContain("secret");
    expect(renderLesson(lesson)).not.toContain("secret");
    expect(JSON.stringify(lesson)).not.toContain("fail_hidden");
  });
  test("what the agents saw", () => {
    expect(lesson).toMatchObject({
      run: "r1", started: 100, task: "add the cache", stages: ["implement"],
      status: "failed: the review at review rejected the change",
      verdicts: [{ stage: "review", visit: 1, approve: false, summary: "no", comments: [{ file: "a.ts", line: 2, text: "fix" }] }],
      messages: [{ stage: "implement", text: "use a map" }, { stage: "approve", text: "go on" }],
      notes: [{ stage: "plan", text: "the plan" }],
      files: [{ path: "src/cache.ts", added: 9, deleted: 0 }],
    });
    expect(lesson.failures).toHaveLength(1);
    expect(lesson.failures[0]).toMatchObject({ slot: "tests.unit", round: 1, changed: [{ path: "src/cache.ts", added: 2, deleted: 1 }] });
    expect(lesson.failures[0].feedback.split("\n")).toHaveLength(FEEDBACK_LINES);
    const text = renderLesson(lesson);
    for (const part of ["> add the cache", "line 20", "changed in the next round: src/cache.ts (+2 −1)", "a.ts:2: fix", "use a map", "from plan: the plan"]) expect(text).toContain(part);
    expect(text).not.toContain("line 21");
  });
  test("the status: the visible gate that failed last, unless it passed later", () => {
    const status = (...e: LiveEvent[]) => lessonOf([start(), ...e])!.status;
    expect(status(gate("a.b", "fail"), done("fail_gate"))).toBe("failed: gate a.b at implement");
    expect(status(gate("a.b", "error"), done("gate_error"))).toBe("failed: gate a.b at implement");
    expect(status(gate("a.b", "fail"), gate("a.b", "pass", { round: 2 }), done())).toBe("passed");
    expect(status(gate("a.b", "fail"), gate("c.d", "fail"), done("fail_gate"))).toBe("failed: gate c.d at implement");
    expect(status(gate("a.b", "fail", { role: "warn" }), done())).toBe("passed");
    expect(status({ e: "verdict", stage: "review", visit: 1, approve: false, comments: [] }, { e: "verdict", stage: "review", visit: 2, approve: true, comments: [] }, done())).toBe("passed");
    expect(status(done("fail_hidden"))).toBe("passed");
    expect(status(done("fail_gate"))).toBe("passed"); // only a judge can have failed it
    for (const s of ["stopped", "timeout", "harness_quota", "fail_require", "fail_human"]) expect(status(done(s))).toBe(`did not pass: ${s}`);
    expect(status()).toBe("did not pass: unfinished");
  });
  test("an older log without a final diff adds up its stages, a swarm's agents counted once", () => {
    const end = (id: string, path: string): LiveEvent => ({
      e: "stage.end", stage: id, visit: 1, status: "pass", next: "end", rounds: 1, tokens: 0, ms: 0, files: 1, added: 1, deleted: 0, branch: "", changes: [{ path, status: "M", added: 1, deleted: 0 }],
    });
    expect(lessonOf([start(), end("a", "x"), end("b/one", "x"), end("b", "x"), done()])!.files).toEqual([{ path: "x", added: 2, deleted: 0 }]);
  });
  test("no run.start, no lesson", () => expect(lessonOf([done()])).toBeUndefined());
});

describe("similarity", () => {
  const c = (run: string, task: string, files: string[] = [], started = 1) => ({ run, task, started, files: files.map((path) => ({ path })) });
  test("words: 3 letters or more, stop words removed", () => {
    expect([...wordsOf("The Cache of an id, with ŻÓŁĆ")]).toEqual(["cache", "żółć"]);
    expect(jaccard(new Set(["a", "b"]), new Set(["b", "c"]))).toBeCloseTo(1 / 3);
    expect(jaccard(new Set(), new Set())).toBe(0);
  });
  test("paths named in a text, URLs left out", () => {
    expect([...pathsIn("see src/run.ts, ./test/unit/a.test.ts. Not https://x.com/a/b or run.ts")]).toEqual(["src/run.ts", "test/unit/a.test.ts"]);
  });
  test("closer words come first", () => expect(similar("cache the telemetry", [c("a", "paint the wall"), c("b", "telemetry cache")]).map((x) => x.run)).toEqual(["b", "a"]));
  test("a shared path counts twice as much as the words", () => {
    // all words shared (1) against all paths shared (2)
    const found = similar("change src/run.ts", [c("words", "change src/run.ts"), c("paths", "unrelated", ["src/run.ts"])]);
    expect(found.map((x) => x.run)).toEqual(["paths", "words"]);
    expect(similar("change src/run.ts", [c("a", "change"), c("b", "unrelated", ["src/run.ts"])])[0].run).toBe("b");
  });
  test("ties go to the newer run", () => expect(similar("x", [c("old", "same", [], 1), c("new", "same", [], 2)])[0].run).toBe("new"));
});

describe("poolFilter", () => {
  const run = { run: "me", taskId: "mine", task: "write the notes" };
  const other: Candidate = { run: "other", taskId: "theirs", task: "something else", project: "/p", started: 100, ended: 200 };
  const context: PoolContext = { project: "/p" };
  const allows = (c: Partial<Candidate> = {}, ctx: Partial<PoolContext> = {}) => poolFilter(run, { ...other, ...c }, { ...context, ...ctx });
  const bench = { id: "b-1", started: 300, holdout: [{ id: "held", text: "the held out task" }] };

  test("an earlier finished run of the project", () => expect(allows()).toBe(true));
  test("of the same project only", () => expect(allows({ project: "/q" })).toBe(false));
  test("only with a run.end", () => expect(allows({ ended: undefined })).toBe(false));
  test("never the run itself", () => expect(allows({ run: "me" })).toBe(false));
  test("never the same task id or text, the interface section aside", () => {
    expect(allows({ taskId: "mine" })).toBe(false);
    expect(allows({ task: "write  the\nnotes\n" })).toBe(false);
    const section = "## Interface\n\nThe tests use these names. More.\n\n```ts\nexport const a: number\n```";
    expect(allows({ task: `write the notes\n\n${section}\n` })).toBe(false);
    expect(poolFilter({ ...run, task: `something else\n\n${section}` }, other, context)).toBe(false);
  });
  test("on a snapshot: nothing that started after the base commit", () => {
    expect(allows({}, { before: 101 })).toBe(true);
    expect(allows({}, { before: 100 })).toBe(false);
    expect(allows({}, { before: 50 })).toBe(false);
  });
  test("in a benchmark: no holdout task, by id or text", () => {
    expect(allows({}, { bench })).toBe(true);
    expect(allows({ taskId: "held" }, { bench })).toBe(false);
    expect(allows({ task: "the held out task" }, { bench })).toBe(false);
    expect(allows({ taskId: "held" })).toBe(true);
  });
  test("in a benchmark: none of its runs, and nothing from its start on", () => {
    expect(allows({ bench: "b-1" }, { bench })).toBe(false);
    expect(allows({ bench: "b-0" }, { bench })).toBe(true);
    expect(allows({ started: 300, ended: 400 }, { bench })).toBe(false);
    expect(allows({ started: 100, ended: 301 }, { bench })).toBe(false); // still running at the start
  });
  test("a candidate is read from its log; a snapshot run belongs to the original repo", () => {
    expect(candidateOf([start({ origin: "/orig", bench: "b-1" }), done()])).toEqual({ run: "r1", taskId: "t-1", task: "add the cache", project: "/orig", bench: "b-1", started: 100, ended: 200 });
    expect(candidateOf([start()])).toEqual({ run: "r1", taskId: "t-1", task: "add the cache", project: "/p", started: 100 });
    expect(candidateOf([])).toBeUndefined();
  });
});

const entry = (run: string, task: string, o: Partial<PoolEntry> = {}): PoolEntry => ({
  run, task, started: 1, status: "passed", stages: ["implement"], failures: [], verdicts: [], messages: [], notes: [], files: [], ...o,
});

describe("the prompt section", () => {
  test("the three most similar runs", () => {
    const s = lessonsSection("fix the cache", [entry("a", "cache one"), entry("b", "paint"), entry("c", "fix the cache now"), entry("d", "cache two")]);
    expect(s.shown).toEqual(["c", "d", "a"]);
    expect(s.text).toStartWith("## Lessons from earlier runs\n");
    expect(s.text).toContain("### Run c: passed");
    expect(s.text).not.toContain("### Run b");
  });
  test("nothing from an empty pool", () => expect(lessonsSection("x", [])).toEqual({ shown: [] }));
  test("cut at 12 KB, every shown run still there", () => {
    const long = Array.from({ length: 2000 }, (_, i) => ({ path: `src/żółw-${i}.ts`, added: 1, deleted: 0 }));
    const s = lessonsSection("x", [entry("a", "one", { files: long, started: 3 }), entry("b", "two", { files: long, started: 2 }), entry("c", "short", { started: 1 })]);
    expect(Buffer.byteLength(s.text!)).toBeLessThanOrEqual(SECTION_LIMIT);
    expect(Buffer.byteLength(s.text!)).toBeGreaterThan(SECTION_LIMIT - 100);
    for (const id of ["a", "b", "c"]) expect(s.text).toContain(`### Run ${id}`);
    expect(s.text).toContain("… cut");
    expect(s.text).not.toContain("�");
  });
  test("a long task is shortened in the prompt and whole in history__run", () => {
    const l = entry("a", Array.from({ length: 40 }, (_, i) => `task line ${i + 1}`).join("\n"));
    expect(lessonsSection("task", [l]).text).not.toContain("task line 21");
    expect(renderLesson(l)).toContain("task line 40");
  });
  test("cut keeps characters whole and says so", () => {
    expect(cut("short", 10, "!")).toBe("short");
    expect(cut("ąąąą", 6, "!")).toBe("ąą!");
    const diff = cutDiff("x".repeat(DIFF_LIMIT + 1));
    expect(Buffer.byteLength(diff)).toBe(DIFF_LIMIT);
    expect(diff).toEndWith("the diff is cut at 50 KB");
    expect(cutDiff(diff)).toBe(diff);
  });
});

describe("history__* arguments", () => {
  const problems = (tool: string, args: unknown) => validateHistory(tool, args).problems.join("; ");
  test("search: a query, and a limit of 5 by default and at most 20", () => {
    expect(validateHistory("search", { query: "cache" }).call).toEqual({ tool: "search", query: "cache", limit: 5 });
    expect(validateHistory("search", { query: "cache", limit: 20 }).call).toMatchObject({ limit: 20 });
    for (const limit of [0, 21, 1.5, "3"]) expect(problems("search", { query: "c", limit })).toContain("limit must be a whole number from 1 to 20");
    for (const args of [undefined, {}, { query: " " }, { query: 3 }]) expect(problems("search", args)).toContain("query must be a non-empty string");
  });
  test("run and diff: a run id", () => {
    expect(validateHistory("diff", { run: " r1 " }).call).toEqual({ tool: "diff", run: "r1" });
    for (const tool of ["run", "diff"]) expect(problems(tool, { run: "" })).toBe("run must be a run id");
    expect(problems("drop", {})).toContain("unknown history tool");
  });
  test("search matches words of the task and parts of the changed paths", () => {
    const pool = [
      entry("a", "add a cache", { started: 1 }), entry("b", "other", { started: 2, files: [{ path: "src/cache.ts", added: 1, deleted: 0 }] }),
      entry("c", "add a cache to run", { started: 0 }), entry("d", "nothing"),
    ];
    expect(search("cache run", pool, 5).map((x) => x.run)).toEqual(["c", "b", "a"]);
    expect(search("cache", pool, 1).map((x) => x.run)).toEqual(["b"]);
    expect(search("cache.ts", pool, 5).map((x) => x.run)).toEqual(["b"]);
  });
  test("answers come from the pool only", () => {
    const pool = [entry("a", "add a cache\nmore", { diff: "+cache", files: [{ path: "c.ts", added: 1, deleted: 0 }] }), entry("b", "x", { diff: "" }), entry("c", "y")];
    const found = answerHistory(pool, "search", { query: "cache" }).text;
    expect(found).toBe("- a: add a cache\n  status: passed\n  stages: implement\n  files: c.ts (+1 −0)");
    expect(answerHistory(pool, "search", { query: "zebra" })).toEqual({ ok: true, text: "no earlier run matches" });
    expect(answerHistory(pool, "run", { run: "a" }).text).toContain("### Run a: passed");
    expect(answerHistory(pool, "diff", { run: "a" })).toEqual({ ok: true, text: "+cache" });
    expect(answerHistory(pool, "diff", { run: "b" }).text).toBe("the run changed nothing");
    expect(answerHistory(pool, "diff", { run: "c" }).text).toBe("no diff is available for this run");
    expect(answerHistory(pool, "run", { run: "../a" })).toMatchObject({ ok: false });
    expect(answerHistory(pool, "run", {})).toMatchObject({ ok: false });
  });
});

describe("the stage field", () => {
  const factory = (implement: Record<string, unknown>) => resolveFactory({ version: 1, workflow: { implement: { harness: "fake", prompt: "{task}", ...implement } } });
  test("is not part of the topology, and gives the tools only when on", () => {
    const [off, tools, prompt] = ["off", "tools", "prompt"].map((lessons) => factory({ lessons }).cfg!);
    expect(topology(tools)).toBe(topology(factory({}).cfg!));
    expect(topology(prompt)).toBe(topology(off));
    const names = (cfg: typeof off) => proxyToolNames({ gates: [], agentTools: [], hidden: [] }, [], undefined, undefined, cfg.workflow.implement);
    expect(names(off)).toEqual([]);
    expect(names(tools)).toEqual(["history__search", "history__run", "history__diff"]);
    expect(names(prompt)).toEqual(names(tools));
  });
  test("a stage without an agent cannot have it", () => {
    for (const harness of ["human", "identity"]) {
      expect(factory({ harness, lessons: "tools" }).problems.join()).toContain("cannot get lessons");
      expect(factory({ harness, lessons: "off" }).problems).toEqual([]);
    }
  });
});

describe("records", () => {
  test("metrics: the pool, the distinct runs shown, the calls", () => {
    const visit = (shown: string[]): LiveEvent => ({ e: "lessons", stage: "s", visit: 1, mode: "prompt", pool: 4, shown });
    const call: LiveEvent = { e: "tool", src: "proxy", stage: "s", visit: 1, server: "history", tool: "run", status: "ok", ms: 1, bytes: 1, calls: 1 };
    expect(lessonMetrics([visit(["a", "b"]), visit(["a"]), call, call])).toEqual({ lessons_pool: 4, lessons_shown: 2, history_calls: 2 });
    expect(lessonMetrics([])).toEqual({ lessons_pool: 0, lessons_shown: 0, history_calls: 0 });
    for (const m of ["lessons_pool", "lessons_shown", "history_calls"]) expect(BUILT_IN_METRICS as readonly string[]).toContain(m);
  });
  const base = { v: 1, ts: 1, run: "r", variant: "base", fp: "f", task: "t", source: "kernel", stage: "s", harness: "fake" } as const;
  test("telemetry takes numbers, never the runs shown", () => {
    const span = { ...base, span: "lessons", mode: "prompt", pool: 3, shown: 2, history_calls: 1 };
    expect(Schema.safeParse(span).success).toBe(true);
    expect(Schema.safeParse({ ...span, shown: ["r1"] }).success).toBe(false);
    expect(Schema.safeParse({ ...span, runs: "r1" }).success).toBe(false);
  });
  test("a visit that was shown lessons is no sample for the context guard", () => {
    const turn = (run: string) => ({ ...base, run, span: "turn", round: 1, context_start: 10 }) as unknown as TelemetryEvent;
    const lessons = (run: string, shown: number) => ({ ...base, run, span: "lessons", mode: "prompt", pool: 3, shown, history_calls: 0 }) as TelemetryEvent;
    expect(contextHistory([turn("a"), lessons("a", 2), turn("b"), lessons("b", 0)], { fp: "f", stage: "s", harness: "fake" }, "me")).toEqual([10]);
  });
});

describe("pathsIn", () => {
  test("a trailing full stop is not part of the path", () => expect([...pathsIn("in docs/specs.")]).toEqual(["docs/specs"]));
});
