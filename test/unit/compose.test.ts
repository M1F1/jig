import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { compose, definedElsewhere, mergeDefs, origins, parseModule, rebase, renderExplain, resolveModules, sourceOf, valueAt } from "../../src/flow/compose.ts";
import { type Lock, compareLock, hints, lockText, parseLock, renderDifferences } from "../../src/flow/lock.ts";
import { applyForced, checkRaw, touched } from "../../src/flow/graph.ts";
import { resolveFactory } from "../../src/flow/config.ts";

const files = (fs: Record<string, string>) => (abs: string) => {
  const t = fs[abs];
  if (t === undefined) throw new Error("no such file");
  return t;
};
const hash = (t: string) => `h${t.length}`;
const build = (fs: Record<string, string>, root = "/p/factory.yaml") => compose(root, files(fs), hash);

describe("imports", () => {
  test("depth first in the order listed, the importing file last, a file once", () => {
    const r = resolveModules("/p/factory.yaml", files({
      "/p/factory.yaml": "imports: [a.yaml, b.yaml]\nversion: 1\n",
      "/p/a.yaml": "imports: [c.yaml]\n",
      "/p/b.yaml": "imports: [c.yaml]\n",
      "/p/c.yaml": "x: 1\n",
    }));
    expect(r.problems).toEqual([]);
    expect(r.modules.map((m) => m.file)).toEqual(["c.yaml", "a.yaml", "b.yaml", "factory.yaml"]);
  });

  test("paths are relative to the importing file", () => {
    const r = resolveModules("/p/factory.yaml", files({
      "/p/factory.yaml": "imports: [m/a.yaml]\n",
      "/p/m/a.yaml": "imports: [../shared/b.yaml]\n",
      "/p/shared/b.yaml": "y: 1\n",
    }));
    expect(r.modules.map((m) => m.file)).toEqual(["shared/b.yaml", "m/a.yaml", "factory.yaml"]);
  });

  test("a cycle is an error that lists it", () => {
    const r = resolveModules("/p/factory.yaml", files({
      "/p/factory.yaml": "imports: [a.yaml]\n",
      "/p/a.yaml": "imports: [b.yaml]\n",
      "/p/b.yaml": "imports: [a.yaml]\n",
    }));
    expect(r.problems).toEqual(["imports form a cycle: a.yaml -> b.yaml -> a.yaml"]);
  });

  test("a missing import names the file that imports it", () => {
    const r = resolveModules("/p/factory.yaml", files({ "/p/factory.yaml": "imports: [gone.yaml]\n" }));
    expect(r.problems[0]).toContain("gone.yaml: cannot read");
    expect(r.problems[0]).toContain("imported by factory.yaml");
  });

  test("imports must be a list of paths", () => {
    expect(() => parseModule("imports: a.yaml\n", "f", "/p/f", "/p")).toThrow("imports must be a list");
  });
});

describe("paths relative to their module", () => {
  test("rebase", () => {
    expect(rebase("rules.md", "/p/m", "/p")).toBe("m/rules.md");
    expect(rebase("../x.md", "/p/m", "/p")).toBe("x.md");
    expect(rebase("rules.md", "/p", "/p")).toBe("rules.md");
    expect(rebase("/abs/x.md", "/p/m", "/p")).toBe("/abs/x.md");
    expect(rebase("{factory_dir}/x", "/p/m", "/p")).toBe("{factory_dir}/x");
  });

  test("prose, plugin dirs and rubrics of a module are seen from the root", () => {
    const c = build({
      "/p/factory.yaml": "imports: [m/review.yaml]\nversion: 1\n",
      "/p/m/review.yaml": [
        "workflow:\n  review:\n    prose: review.md\n    swarm: {roles: {a: {prose: a.md}}}",
        "plugin_dirs: [plugins]",
        "slots: {q: {j: {plugin: judge, params: {rubric: rubric.md}}}}",
      ].join("\n"),
    });
    expect(c.problems).toEqual([]);
    const wf = c.raw.workflow as { review: { prose: string; swarm: { roles: { a: { prose: string } } } } };
    expect(wf.review.prose).toBe("m/review.md");
    expect(wf.review.swarm.roles.a.prose).toBe("m/a.md");
    expect(c.raw.plugin_dirs).toEqual(["m/plugins"]);
    expect(valueAt(c.raw, ["slots", "q", "j", "params", "rubric"])).toBe("m/rubric.md");
  });

  test("a variant's dotted override of a prose file too", () => {
    const c = build({
      "/p/factory.yaml": "imports: [m/x.yaml]\n",
      "/p/m/x.yaml": "experiments:\n  e:\n    variants:\n      v: {workflow.implement.prose: other.md, workflow.implement.max_rounds: 2}\n",
    });
    expect(valueAt(c.raw, ["experiments", "e", "variants", "v"])).toEqual({ "workflow.implement.prose": "m/other.md", "workflow.implement.max_rounds": 2 });
  });
});

describe("merge rules", () => {
  const merged = (a: string, b: string, root = "imports: [m.yaml]\n") => build({ "/p/factory.yaml": `${root}${b}`, "/p/m.yaml": a });

  test("maps merge key by key", () => {
    const c = merged("workflow:\n  a: {harness: x}\n", "workflow:\n  b: {harness: y}\n");
    expect(c.problems).toEqual([]);
    expect(c.raw.workflow).toEqual({ a: { harness: "x" }, b: { harness: "y" } });
  });

  test("equal values are not a conflict; different ones at the same priority are, with both files and values", () => {
    expect(merged("a: 1\n", "a: 1\n").problems).toEqual([]);
    const c = merged("a: 1\n", "a: 2\n");
    expect(c.problems).toHaveLength(1);
    expect(c.problems[0]).toContain("a is defined twice at priority 100");
    expect(c.problems[0]).toContain("1 in m.yaml:1");
    expect(c.problems[0]).toContain("2 in factory.yaml:2");
  });

  test("priorities: !force beats a plain value beats !default", () => {
    expect(merged("a: 1\n", "a: !force 2\n").raw.a).toBe(2);
    expect(merged("a: !force 1\n", "a: 2\n").raw.a).toBe(1);
    expect(merged("a: !default 1\n", "a: 2\n").raw.a).toBe(2);
    expect(merged("a: !default 1\n", "").raw.a).toBe(1);
  });

  test("a tagged scalar keeps its type", () => {
    const c = merged("n: !force 3\nb: !force true\ns: !force \"3\"\n", "");
    expect(c.raw).toMatchObject({ n: 3, b: true, s: "3" });
  });

  test("two !force values that differ conflict", () => {
    expect(merged("a: !force 1\n", "a: !force 2\n").problems[0]).toContain("priority 50");
  });

  test("lists concatenate in import order with the importer last, without repeats", () => {
    const c = merged("l: [a, b]\n", "l: [b, c]\n");
    expect(c.raw.l).toEqual(["a", "b", "c"]);
  });

  test("a !force list replaces the others; a !default list is a fallback", () => {
    expect(merged("l: [a]\n", "l: !force [z]\n").raw.l).toEqual(["z"]);
    expect(merged("l: !force [a]\n", "l: [z]\n").raw.l).toEqual(["a"]);
    expect(merged("l: !default [a]\n", "l: [z]\n").raw.l).toEqual(["z"]);
    expect(merged("l: !default [a]\n", "").raw.l).toEqual(["a"]);
  });

  test("a map tagged as a whole is one value", () => {
    const c = merged("m: {a: 1, b: 2}\n", "m: !force {c: 3}\n");
    expect(c.raw.m).toEqual({ c: 3 });
  });

  test("a value against a map below it is an error unless the value has the better priority", () => {
    expect(merged("m: {a: 1}\n", "m: !force {c: 3}\n").problems).toEqual([]);
    expect(merged("m: {a: 1}\n", "m: [1]\n").problems[0]).toContain("m: defined as a value in factory.yaml:2 and below it in m.yaml:1");
  });

  test("a list against a scalar at the same priority is an error", () => {
    expect(merged("a: [1]\n", "a: 1\n").problems[0]).toContain("defined as a list");
  });

  test("an alias stands for its anchor's node", () => {
    const c = merged("", "workflow:\n  a: &s {harness: x, prompt: p}\n  b: *s\n");
    expect(c.problems).toEqual([]);
    expect(c.raw.workflow).toEqual({ a: { harness: "x", prompt: "p" }, b: { harness: "x", prompt: "p" } });
  });

  test("an empty map still exists", () => {
    expect(merged("", "slots: {}\n").raw.slots).toEqual({});
  });

  test("imports leave the merged result", () => {
    expect("imports" in merged("a: 1\n", "").raw).toBe(false);
  });
});

describe("origins", () => {
  const c = build({
    "/p/factory.yaml": "imports: [m.yaml]\nworkflow:\n  review:\n    gate: [b]\n    harness: !force codex\n",
    "/p/m.yaml": "workflow:\n  review:\n    gate: [a]\n    harness: claude\n",
  });

  test("every definition with file, line and priority; the ones that count are marked", () => {
    const o = origins(c.defs, c.won, ["workflow", "review", "harness"]);
    expect(o).toEqual([
      { path: "workflow.review.harness", file: "m.yaml", line: 4, priority: 100, value: "claude", won: false },
      { path: "workflow.review.harness", file: "factory.yaml", line: 5, priority: 50, value: "codex", won: true },
    ]);
  });

  test("a list's definitions all count", () => {
    const o = origins(c.defs, c.won, ["workflow", "review", "gate"]);
    expect(o.map((x) => [x.file, x.won])).toEqual([["m.yaml", true], ["factory.yaml", true]]);
  });

  test("a map path lists what is defined below it", () => {
    expect(origins(c.defs, c.won, ["workflow", "review"]).map((x) => `${x.file} ${x.path}`)).toEqual([
      "m.yaml workflow.review.gate",
      "m.yaml workflow.review.harness",
      "factory.yaml workflow.review.gate",
      "factory.yaml workflow.review.harness",
    ]);
  });

  test("the file a value came from, also for what is below a list or a whole map", () => {
    expect(sourceOf(c.won, ["workflow", "review", "harness"])).toBe("factory.yaml");
    expect(sourceOf(c.won, ["workflow", "review", "gate", "0"])).toBe("m.yaml, factory.yaml");
    expect(sourceOf(c.won, ["nothing"])).toBeUndefined();
  });

  test("the explain text", () => {
    const text = renderExplain(["workflow", "review", "harness"], "codex", origins(c.defs, c.won, ["workflow", "review", "harness"]));
    expect(text).toBe(['workflow.review.harness = "codex"', '    m.yaml:4  priority 100  "claude"', '  → factory.yaml:5  priority 50  "codex"'].join("\n"));
    expect(renderExplain(["x"], undefined, [])).toContain("(not set)");
  });
});

describe("edits of a composed factory", () => {
  const c = build({
    "/p/factory.yaml": "imports: [m.yaml]\nworkflow:\n  implement: {harness: a}\n",
    "/p/m.yaml": "workflow:\n  review: {harness: b}\nslots: {q: {t: {plugin: p}}}\nmax: !default 3\n",
  });
  test("a path an import defines at the same or a better priority", () => {
    expect(definedElsewhere(c.defs, "factory.yaml", ["workflow", "review", "harness"])?.file).toBe("m.yaml");
    expect(definedElsewhere(c.defs, "factory.yaml", ["workflow", "review"])?.file).toBe("m.yaml");
    expect(definedElsewhere(c.defs, "factory.yaml", ["slots"])?.file).toBe("m.yaml");
  });
  test("not one it does not define, one the root defines, or one an import only defaults", () => {
    expect(definedElsewhere(c.defs, "factory.yaml", ["workflow", "review", "gate"])).toBeUndefined();
    expect(definedElsewhere(c.defs, "factory.yaml", ["workflow", "implement"])).toBeUndefined();
    expect(definedElsewhere(c.defs, "factory.yaml", ["max"])).toBeUndefined();
  });
  test("the paths an operation touches", () => {
    expect(touched({ op: "gate.add", stage: "review", slot: "q.t" })).toEqual(["workflow.review.gate"]);
    expect(touched({ op: "slot.set", slot: "q.t", plugin: "p" })).toEqual(["slots.q.t"]);
    expect(touched({ op: "stage.rm", id: "x" })).toEqual(["workflow.x"]);
  });
  test("--force writes !force into the root", () => {
    const text = applyForced("version: 1\nworkflow:\n  implement: {harness: a, prompt: x}\n", { op: "set", path: "workflow.implement.max_rounds", value: 4 });
    expect(text).toContain("max_rounds: !force 4");
    expect(applyForced("a: 1\n", { op: "set", path: "l", value: ["x"] })).toContain("l: !force [x]");
  });
  test("a composed raw factory is checked as one file is", () => {
    const merged = build({ "/p/factory.yaml": "imports: [m.yaml]\nversion: 1\n", "/p/m.yaml": "workflow:\n  a: {harness: x, prompt: p}\n" });
    expect(checkRaw(merged.raw, new Set()).problems).toEqual([]);
  });
});

describe("schema errors name their file", () => {
  test("the file a bad value came from", () => {
    const c = build({ "/p/factory.yaml": "imports: [m.yaml]\nversion: 1\n", "/p/m.yaml": "workflow:\n  a: {harness: x, prompt: p, max_rounds: 0}\n" });
    const r = resolveFactory(c.raw, "base", (p) => sourceOf(c.won, p));
    expect(r.problems[0]).toContain("workflow.a.max_rounds");
    expect(r.problems[0]).toEndWith("(from m.yaml)");
  });
  test("without a source nothing is added", () => {
    expect(resolveFactory({ version: 1, workflow: { a: { harness: "x", prompt: "p", max_rounds: 0 } } }).problems[0]).not.toContain("from");
  });
});

describe("properties", () => {
  const key = fc.constantFrom("a", "b", "c", "d");
  const leaf = fc.oneof(fc.integer({ min: 0, max: 5 }), fc.constantFrom("x", "y", true));
  const tree: fc.Arbitrary<Record<string, unknown>> = fc.letrec((t) => ({
    node: fc.dictionary(key, fc.oneof({ depthSize: "small" }, leaf, t("node")), { maxKeys: 3 }),
  })).node as fc.Arbitrary<Record<string, unknown>>;
  const yaml = (v: Record<string, unknown>) => JSON.stringify(v);

  test("merging does not depend on how a factory is split into files (no conflicts)", () => {
    // each top-level key goes to a file by a flag; the merged result is the whole
    fc.assert(
      fc.property(tree, fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }), (whole, flags) => {
        const keys = Object.keys(whole);
        const [inRoot, inModule] = [keys.filter((_, i) => flags[i % 4]), keys.filter((_, i) => !flags[i % 4])];
        const part = (ks: string[]) => yaml(Object.fromEntries(ks.map((k) => [k, whole[k]])));
        const one = build({ "/p/factory.yaml": yaml(whole) });
        const split = build({ "/p/factory.yaml": "imports: [a.yaml, b.yaml]\n", "/p/a.yaml": part(inRoot), "/p/b.yaml": part(inModule) });
        expect(split.problems).toEqual([]);
        expect(split.raw).toEqual(one.raw);
      }),
    );
  });

  test("a !force definition wins over plain and !default ones", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer(), fc.integer(), fc.constantFrom(0, 1, 2), (f, p, d, at) => {
        const defs = [`a: !force ${f}\n`, `a: ${p}\n`, `a: !default ${d}\n`];
        const order = [0, 1, 2].map((i) => (i + at) % 3);
        const c = build({ "/p/factory.yaml": `imports: [x.yaml, y.yaml]\n${defs[order[0]]}`, "/p/x.yaml": defs[order[1]], "/p/y.yaml": defs[order[2]] });
        expect(c.problems).toEqual([]);
        expect(c.raw.a).toBe(f);
      }),
    );
  });

  test("mergeDefs of nothing is an empty object", () => {
    expect(mergeDefs([])).toMatchObject({ value: {}, problems: [] });
  });
});

describe("the lock", () => {
  const lock: Lock = {
    lock: 1,
    jig: "0.0.1",
    harnesses: { claude: { adapter: "1.0.0", agent: "missing" } },
    models: { implement: { configured: "haiku", reported: "missing" } },
    plugins: { ruff: { version: "1", hash: "abc" } },
    modules: { "m/review.yaml": "h1" },
    images: { "img:1": "sha256:aa" },
  };

  test("the file round-trips, keys sorted", () => {
    const text = lockText(lock);
    expect(parseLock(text).lock).toEqual(lock);
    expect(text.indexOf('"harnesses"')).toBeLessThan(text.indexOf('"jig"'));
    expect(lockText(lock)).toBe(text);
  });

  test("a bad file is a problem, not a throw", () => {
    expect(parseLock("{").problem).toBeDefined();
    expect(parseLock('{"lock": 2}').problem).toContain("lock");
  });

  test("the same machine has no difference", () => {
    expect(compareLock(lock, lock)).toEqual([]);
  });

  test("a changed value, one the lock lacks, and one the machine lacks", () => {
    const now: Lock = { ...lock, jig: "0.0.2", plugins: { ruff: { version: "1", hash: "xyz" }, mypy: { version: "2", hash: "q" } }, modules: {} };
    const ds = compareLock(lock, now);
    expect(ds).toEqual([
      { key: "jig", locked: "0.0.1", now: "0.0.2" },
      { key: "modules.m/review.yaml", locked: "h1" },
      { key: "plugins.mypy.hash", now: "q" },
      { key: "plugins.mypy.version", now: "2" },
      { key: "plugins.ruff.hash", locked: "abc", now: "xyz" },
    ]);
    expect(renderDifferences(ds)).toEqual([
      "jig: locked 0.0.1, now 0.0.2",
      "modules.m/review.yaml: locked as h1, now gone",
      "plugins.mypy.hash: not in the lock (now q)",
      "plugins.mypy.version: not in the lock (now 2)",
      "plugins.ruff.hash: locked abc, now xyz",
    ]);
  });

  test("what a variant does not use is no difference", () => {
    expect(compareLock(lock, { ...lock, harnesses: {}, models: {}, images: {}, plugins: {} })).toEqual([]);
  });

  test("a value that was missing and is found is a difference", () => {
    expect(compareLock(lock, { ...lock, harnesses: { claude: { adapter: "1.0.0", agent: "2.0" } } })).toEqual([{ key: "harnesses.claude.agent", locked: "missing", now: "2.0" }]);
  });

  test("hints for what is missing", () => {
    const h = hints({ ...lock, images: { "img:1": "missing" }, plugins: { nope: { version: "missing", hash: "missing" } } });
    expect(h.some((x) => x.includes("harnesses.claude.agent is missing"))).toBe(true);
    expect(h.some((x) => x.includes("docker pull img:1"))).toBe(true);
    expect(h.some((x) => x.includes("plugins.nope"))).toBe(true);
    expect(h.some((x) => x.includes("models"))).toBe(true);
  });

  test("property: a lock differs from itself in nothing, and from any changed value in that value", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), (a, b) => {
        const [x, y] = [{ ...lock, jig: a }, { ...lock, jig: b }];
        expect(compareLock(x, x)).toEqual([]);
        expect(compareLock(x, y).length).toBe(a === b ? 0 : 1);
      }),
    );
  });
});
