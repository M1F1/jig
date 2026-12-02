import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { benchRunIds } from "@jig/contracts/bench-state.ts";
import { NAMESPACES, resolveCommand } from "../../src/cli/names.ts";

const run = (...argv: string[]) => ({ do: "run" as const, argv });
const OLD = ["init", "plan", "check", "run", "graph", "explain", "lock", "watch", "steer", "acp", "plugins", "report", "stats", "show", "limits", "outcomes", "push", "bench", "experiment", "recommend", "policy", "stack", "ui"];

describe("command namespaces", () => {
  test("a new name is the old command with the same arguments", () => {
    expect(resolveCommand(["flow", "graph", "stage", "add", "f.yaml", "x", "--harness", "h"])).toEqual(run("graph", "stage", "add", "f.yaml", "x", "--harness", "h"));
    expect(resolveCommand(["trace", "runs", "--last", "3"])).toEqual(run("report", "--last", "3"));
    expect(resolveCommand(["lab", "policy", "check", "--project", "."])).toEqual(run("policy", "check", "--project", "."));
    expect(resolveCommand(["lab", "recommend", "--plan", "p.md"])).toEqual(run("recommend", "--plan", "p.md"));
    expect(resolveCommand(["lab", "report", "--by-zone"])).toEqual(run("report", "--by-zone"));
    expect(resolveCommand(["lab", "report", "--by-variant", "--run", "r1"])).toEqual(run("report", "--by-variant", "--run", "r1"));
  });

  test("the namespaces name every old command but ui, each once", () => {
    // the context namespace is new: its commands have no older name
    const named = Object.entries(NAMESPACES).filter(([ns]) => ns !== "context").flatMap(([, n]) => Object.values(n));
    expect(new Set(named)).toEqual(new Set(OLD.filter((c) => c !== "ui")));
    // report is the one command two namespaces share
    expect(named.filter((c) => c === "report")).toHaveLength(2);
    expect(named).toHaveLength(OLD.length);
  });

  test("property: an old command line, or anything else, passes unchanged", () => {
    const first = fc.oneof(fc.constantFrom(...OLD, "--help", "toString", "constructor"), fc.string().filter((s) => !["flow", "trace", "lab", "context"].includes(s)));
    fc.assert(fc.property(first, fc.array(fc.string()), (f, rest) => {
      expect(resolveCommand([f, ...rest])).toEqual(run(f, ...rest));
    }));
    expect(resolveCommand([])).toEqual(run());
  });

  test("a namespace alone asks for help; the context commands have internal names", () => {
    for (const argv of [["flow"], ["trace", "--help"], ["lab", "-h"], ["context"]]) expect(resolveCommand(argv)).toEqual({ do: "help" });
    expect(resolveCommand(["context", "onboard", "p", "/repo", "--gh"])).toEqual(run("context-onboard", "p", "/repo", "--gh"));
    expect(resolveCommand(["context", "show", "p", "--json"])).toEqual(run("context-show", "p", "--json"));
    expect(resolveCommand(["context", "wiki", "status", "p"])).toEqual(run("context-wiki", "status", "p"));
    expect(resolveCommand(["context", "ask"])).toMatchObject({ do: "fail" });
  });

  test("an unknown command of a namespace fails, a command of another one too", () => {
    expect(resolveCommand(["flow", "bench"])).toMatchObject({ do: "fail", why: expect.stringContaining("unknown command flow bench") });
    expect(resolveCommand(["trace", "toString"])).toMatchObject({ do: "fail" });
  });

  test("the two reports are told apart", () => {
    expect(resolveCommand(["trace", "runs", "--by-zone"])).toMatchObject({ do: "fail", why: expect.stringContaining("jig lab report") });
    expect(resolveCommand(["trace", "runs", "--by-variant"])).toMatchObject({ do: "fail" });
    expect(resolveCommand(["lab", "report"])).toMatchObject({ do: "fail", why: expect.stringContaining("jig trace runs") });
    expect(resolveCommand(["lab", "report", "--help"])).toEqual(run("report", "--help"));
    expect(resolveCommand(["lab", "report", "-h"])).toEqual(run("report", "-h"));
  });
});

describe("benchmark state: its runs", () => {
  test("the last attempt of every cell and the failed ones", () => {
    expect(benchRunIds([{ fp: {}, cells: [{ run: "a", failed: ["b"] }, { failed: [] }, {}] }, { fp: {}, cells: [{ run: "c" }] }])).toEqual(new Set(["a", "b", "c"]));
  });
});
