// `jig flow init --from-context` (docs/specs/context.md, section 6): which of a repo's commands become gates, and the factory
// that holds them. Pure.
import type { Command, Kind } from "./commands.ts";

/** The gates, in the order they run, and the kind of command each takes. */
export const GATE_KINDS = ["lint", "typecheck", "arch", "test"] as const satisfies readonly Kind[];
export type GateKind = (typeof GATE_KINDS)[number];

// commands that watch, rewrite files, need services or are not the quick check of the kind
const UNFIT = /(^|[\s:_./-])(watch|fix|write|e2e|integration|coverage|cov|docker|deploy|release|publish|serve|dev|install|clean|update|snapshot|bench|slow|ui)([\s:_./-]|$)|--(fix|write|watch)\b|\s-w\b/i;
// where a command was found: the project's own task files before CI
const sourceRank = (c: Command) => (/^(justfile|Justfile|\.justfile)/.test(c.found) ? 0 : /^(Makefile|makefile|GNUmakefile)/.test(c.found) ? 1 : c.found.startsWith("package.json") ? 2 : c.found.startsWith("pyproject.toml") ? 3 : 4);

export type Choice = { gate: GateKind; command: Command; why: string };
export type Left = { command: Command; why: string };

/** Pure: the command a gate takes: the one named like its kind, else the shortest; project task files before CI. Nothing for a kind none fits. */
function pick(gate: GateKind, commands: Command[]): { chosen?: Command; unfit: Command[] } {
  const ofKind = commands.filter((c) => c.kind === gate);
  const fit = ofKind.filter((c) => !UNFIT.test(c.name) && !UNFIT.test(c.run));
  const exact = (c: Command) => (c.name === gate || c.name === (gate === "typecheck" ? "types" : gate) ? 0 : 1);
  const best = [...fit].sort((a, b) => sourceRank(a) - sourceRank(b) || exact(a) - exact(b) || a.run.length - b.run.length)[0];
  return { chosen: best, unfit: ofKind.filter((c) => !fit.includes(c)) };
}

/** Pure: the gates from a repo's commands, and what was found and left out, each with the reason. */
export function chooseGates(commands: Command[]): { chosen: Choice[]; left: Left[] } {
  const per = GATE_KINDS.map((gate) => ({ gate, ...pick(gate, commands) }));
  const chosen = per.flatMap(({ gate, chosen }): Choice[] => (chosen ? [{ gate, command: chosen, why: `the ${gate} command found in ${chosen.found}` }] : []));
  const used = new Set(chosen.map((c) => c.command));
  const left: Left[] = [
    ...per.flatMap((p) => p.unfit.map((command) => ({ command, why: `a ${p.gate} command, but it watches, rewrites or needs services` }))),
    ...commands.filter((c) => !used.has(c) && GATE_KINDS.includes(c.kind as GateKind) && !per.some((p) => p.unfit.includes(c))).map((command) => ({ command, why: `another ${command.kind} command: the ${command.kind} gate took ${chosen.find((x) => x.gate === command.kind)?.command.found ?? "none"}` })),
    ...commands.filter((c) => c.kind === "build" || c.kind === "format").map((command) => ({ command, why: `${command.kind} is not a gate` })),
  ];
  return { chosen, left };
}

/** Pure: a command line as an argument list: split on spaces, or run by the shell when it needs one. */
export const argvOf = (run: string): string[] => (/[|&;<>$`()\\"'*?[\]{}]/.test(run) ? ["sh", "-c", run] : run.trim().split(/\s+/));

/** Pure: the factory (as a plain object to write as YAML) for one repo: one implement stage with `context` and the gates. */
export function contextFactory(o: { project: string; harness: string; chosen: Choice[]; prose?: string }) {
  const slot = (c: Choice) => `quality.${c.gate}`;
  return {
    version: 1,
    slots: {
      ...(o.chosen.length
        ? { quality: Object.fromEntries(o.chosen.map((c) => [c.gate, { plugin: "command", params: { cmd: argvOf(c.command.run) }, visibility: "agent" }])) }
        : {}),
    },
    workflow: {
      implement: {
        harness: o.harness,
        context: o.project,
        ...(o.prose ? { prose: o.prose } : {}),
        prompt: "{task}",
        allow_kinds: ["read", "search", "edit"],
        permissions: { execute: { deny: ["rm", "git push"] } },
        gate: o.chosen.map(slot),
        max_rounds: 3,
      },
    },
  };
}

/** Pure: the prose that points at the repo's agent docs. */
export function proseFor(project: string, repo: string, docs: string[]): string {
  return [
    `# Working on ${repo} (project ${project})`,
    "",
    docs.length ? `Read these first, they hold the rules of the code: ${docs.map((d) => `\`${d}\``).join(", ")}.` : "The repo has no agent or contributor docs: read the README and follow the style of the code around your change.",
    "Use the context tools (`context__overview`, `context__insights`, `context__search`) to learn what the project's people knew: warnings in comments, files that change together, past reverts.",
    "",
  ].join("\n");
}
