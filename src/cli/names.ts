// The command namespaces (docs/specs/modules.md): `jig <module> <command>` is another name for a
// command that keeps its old one. Pure.

/** For each namespace: new command → the command it names. */
export const NAMESPACES: Record<string, Record<string, string>> = {
  flow: { init: "init", plan: "plan", check: "check", run: "run", graph: "graph", explain: "explain", lock: "lock", watch: "watch", steer: "steer", acp: "acp", plugins: "plugins", stack: "stack" },
  trace: { runs: "report", stats: "stats", show: "show", limits: "limits", outcomes: "outcomes", push: "push" },
  context: { onboard: "context-onboard", refresh: "context-refresh", show: "context-show", list: "context-list", mcp: "context-mcp", wiki: "context-wiki", stack: "context-stack", flows: "context-flows" },
  lab: { bench: "bench", experiment: "experiment", recommend: "recommend", policy: "policy", report: "report" },
};

export type Resolved =
  | { do: "run"; argv: string[] } // the arguments under the command's old name
  | { do: "help" }
  | { do: "say"; text: string }
  | { do: "fail"; why: string };

const own = <T>(o: Record<string, T>, k: string): T | undefined => (Object.hasOwn(o, k) ? o[k] : undefined);
const TABLES = ["--by-zone", "--by-variant"];

/** Pure: what a command line asks for. A namespace is the first argument; anything else passes unchanged. */
export function resolveCommand(argv: string[]): Resolved {
  const [first, second, ...rest] = argv;
  const commands = first === undefined ? undefined : own(NAMESPACES, first);
  if (!commands) return { do: "run", argv };
  if (second === undefined || second === "-h" || second === "--help") return { do: "help" };
  const old = own(commands, second);
  if (old === undefined) return { do: "fail", why: `unknown command ${first} ${second} (jig ${first}: ${Object.keys(commands).join(", ")})` };
  // `jig report` is two commands: the runs are traced, the tables per zone and variant are the lab's
  const table = rest.some((a) => TABLES.includes(a));
  const help = rest.includes("--help") || rest.includes("-h");
  if (first === "trace" && second === "runs" && table) return { do: "fail", why: `${TABLES.join(" and ")} are the lab's: jig lab report` };
  if (first === "lab" && second === "report" && !table && !help) return { do: "fail", why: `jig lab report needs ${TABLES.join(" or ")} (the runs themselves: jig trace runs)` };
  return { do: "run", argv: [old, ...rest] };
}
