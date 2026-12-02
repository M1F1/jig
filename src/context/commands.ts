// Commands a repo offers, read from its build files (docs/specs/context.md, section 2). Pure: text in, commands out.
import { parse as yaml } from "yaml";

export const KINDS = ["build", "test", "lint", "typecheck", "format", "arch", "other"] as const;
export type Kind = (typeof KINDS)[number];

/** `run` is what to type; `name` what the project calls it; `found` where (file, and line where cheap). */
export type Command = { name: string; run: string; kind: Kind; found: string };

// first match wins: the order puts the narrow kinds before the wide ones (`ruff format` is not lint)
const RULES: [Kind, RegExp][] = [
  ["arch", /\b(arch|depcruise|dependency-cruiser|tach|lint-imports|import-linter|import_linter)\b/i],
  ["typecheck", /\b(typecheck|type-check|types|tsc|mypy|pyright|pytype)\b/i],
  ["format", /\b(format|fmt|prettier|black|isort|gofmt|rustfmt)\b/i],
  ["lint", /\b(lint|ruff|eslint|flake8|pylint|biome|clippy|golangci-lint)\b/i],
  ["test", /\b(tests?|unit|pytest|jest|vitest|unittest|mocha|nose2?|rspec)\b/i],
  ["build", /\b(build|compile|bundle|webpack|rollup|package|dist)\b/i],
];

const NEVER = new Set(["clean", "distclean", "reset"]);
const JOINED = ["type-check", "lint-imports", "import-linter", "dependency-cruiser", "golangci-lint"]; // one word in two parts

// a word that says a kind: all of it matches a rule
const wordKind = (word: string): Kind | undefined => RULES.find(([, re]) => re.exec(word)?.[0].length === word.length)?.[0];

/** A name's kind by its first part (split on `-`, `_`, `:`; `check-x` is judged by `x`); nothing for an unknown word. */
function nameKind(name: string): Kind | undefined {
  const parts = name.toLowerCase().split(/[-_: ]+/).filter(Boolean);
  if (NEVER.has(parts[0])) return "other";
  const i = parts[0] === "check" && parts.length > 1 ? 1 : 0;
  const two = `${parts[i]}-${parts[i + 1]}`;
  return wordKind(JOINED.includes(two) ? two : (parts[i] ?? ""));
}

const TOOLS: [Kind, RegExp][] = [
  ["arch", /^(tach check|lint-imports|depcruise|dependency-cruiser)(\s|$)/],
  ["format", /^(ruff format|biome format|black|prettier|isort|gofmt|rustfmt|cargo fmt)(\s|$)/],
  ["lint", /^(ruff|eslint|biome (check|lint|ci)|flake8|pylint|golangci-lint|cargo clippy)(\s|$)/],
  ["typecheck", /^(mypy|pyright|pytype|tsc)(\s|$)/],
  ["test", /^(pytest|jest|vitest|mocha|rspec|go test|cargo test)(\s|$)/],
];
const RUNNER = /^((poetry|uv|pdm|hatch|pipenv) run|npx|bunx|bun x|pnpm exec|yarn exec|python3? -m|\$\((PYTHON|PY)\) -m)\s+/;

/** The kind of a command line that runs one known tool; nothing for several commands or another program. */
function toolKind(run: string): Kind | undefined {
  const line = run.trim();
  if (/&&|\|\||;|\||\n/.test(line)) return undefined;
  const bare = line.replace(/^([A-Za-z_]\w*=\S*\s+)+/, "").replace(RUNNER, "");
  return TOOLS.find(([, re]) => re.test(bare))?.[0];
}

/**
 * Pure: a command's kind. The one known tool it runs decides, else the first part of its name; `clean` and `reset`
 * are `other` whatever they run. A line without a name (a CI step) goes by the task it calls, else by its words.
 */
export function classify(name: string, run: string): Kind {
  if (name) {
    const byName = nameKind(name);
    // a name that is a command line (`ruff format`, as a pyproject's tools are named) is read as one
    return NEVER.has(name.toLowerCase().split(/[-_: ]+/)[0]) ? "other" : (toolKind(run) ?? (name.includes(" ") ? toolKind(name) : undefined) ?? byName ?? "other");
  }
  const task = /^(?:make|just|(?:npm|pnpm|yarn|bun) run|poe)\s+(\w[\w:.-]*)$/.exec(run.trim())?.[1];
  if (task) return nameKind(task) ?? "other";
  return toolKind(run) ?? RULES.find(([, re]) => re.test(run))?.[0] ?? "other";
}

const make = (name: string, run: string, found: string, text = ""): Command => ({ name, run, kind: classify(name, text), found });

// ---------- Makefile ----------

/** Pure: the targets of a Makefile (phony or not), with those of included files read through `read`. Pattern, special and variable-like targets are left out. */
export function parseMakefile(text: string, read: (path: string) => string | undefined = () => undefined, file = "Makefile", depth = 0): Command[] {
  const lines = text.split("\n");
  return lines.flatMap((line, i): Command[] => {
    const inc = /^-?(?:include|sinclude)\s+(.+)$/.exec(line);
    if (inc)
      return depth >= 3
        ? []
        : inc[1].split(/\s+/).filter((p) => p && !p.includes("$")).flatMap((p) => {
            const t = read(p);
            return t === undefined ? [] : parseMakefile(t, read, p, depth + 1);
          });
    if (line.startsWith("\t") || /^[\w.]+\s*[:?+]?=/.test(line)) return [];
    const m = /^([A-Za-z0-9][\w./-]*)\s*:(?![=:])/.exec(line);
    if (!m) return [];
    return [make(m[1], `make ${m[1]}`, `${file}:${i + 1}`, recipeOf(lines.slice(i + 1)))];
  });
}

/** The commands of the recipe that follows a target, echoes and comments aside, joined by `;`. */
function recipeOf(rest: string[]): string {
  const end = rest.findIndex((l) => l.trim() !== "" && !l.startsWith("\t") && !l.startsWith("#"));
  return rest
    .slice(0, end === -1 ? rest.length : end)
    .filter((l) => l.startsWith("\t"))
    .join("\n")
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .map((l) => l.trim().replace(/^[@+-]+\s*/, ""))
    .filter((l) => l && !/^(echo\b|#)/.test(l))
    .join(" ; ");
}

// ---------- justfile ----------

/** Pure: the recipes of a justfile. */
export function parseJustfile(text: string, file = "justfile"): Command[] {
  return text.split("\n").flatMap((line, i): Command[] => {
    const m = /^@?([A-Za-z_][\w-]*)(?:\s+[^:=]*)?:(?!=)/.exec(line);
    return m && !line.startsWith(" ") ? [make(m[1], `just ${m[1]}`, `${file}:${i + 1}`)] : [];
  });
}

// ---------- package.json ----------

export type NodeManager = "npm" | "pnpm" | "yarn" | "bun";
/** Pure: the package manager the lockfiles name (npm without one). */
export const nodeManager = (files: string[]): NodeManager =>
  files.some((f) => f === "bun.lock" || f === "bun.lockb") ? "bun" : files.includes("pnpm-lock.yaml") ? "pnpm" : files.includes("yarn.lock") ? "yarn" : "npm";

/** Pure: package.json → scripts as commands, the package's name and its dependency names. */
export function parsePackageJson(text: string, manager: NodeManager = "npm", file = "package.json") {
  try {
    const j = JSON.parse(text) as { name?: string; scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object; peerDependencies?: object };
    const commands = Object.entries(j.scripts ?? {}).flatMap(([name, body]) => (typeof body === "string" ? [make(name, `${manager} run ${name}`, file, body)] : []));
    return {
      name: typeof j.name === "string" ? j.name : undefined,
      commands,
      depends: [...Object.keys(j.dependencies ?? {}), ...Object.keys(j.devDependencies ?? {}), ...Object.keys(j.peerDependencies ?? {})],
    };
  } catch {
    return { name: undefined, commands: [] as Command[], depends: [] as string[] };
  }
}

// ---------- pyproject.toml ----------

export type PyManager = "poetry" | "uv" | "setuptools" | "hatch" | "pdm" | "other";

/** Pure: the Python package manager a parsed pyproject names (and a `uv.lock` file says). */
export function pyManager(t: Record<string, unknown>, files: string[] = []): PyManager {
  if (at(t, "tool", "poetry")) return "poetry";
  if (at(t, "tool", "uv") || files.includes("uv.lock")) return "uv";
  if (at(t, "tool", "pdm")) return "pdm";
  if (at(t, "tool", "hatch")) return "hatch";
  if (at(t, "tool", "setuptools") || strings(at(t, "build-system", "requires")).some((r) => /setuptools/i.test(r))) return "setuptools";
  return "other";
}

/** Pure: the value at a path of a parsed TOML or YAML tree, or undefined. */
export const at = (x: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((v, k) => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>)[k] : undefined), x);
const keys = (x: unknown): string[] => (x !== null && typeof x === "object" && !Array.isArray(x) ? Object.keys(x) : []);
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);

const PREFIX: Record<PyManager, string> = { poetry: "poetry run ", uv: "uv run ", pdm: "pdm run ", hatch: "hatch run ", setuptools: "", other: "" };

/** Pure: a package name as pip names it: lowercase, runs of `-_.` as one `-`. */
export const pyName = (s: string) => s.toLowerCase().replace(/[-_.]+/g, "-");

const reqName = (r: string) => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(r)?.[1];

/** Pure: a parsed pyproject → manager, package name, dependency names, and commands: the tools it configures, poe/hatch/pdm tasks and declared scripts. */
export function parsePyproject(t: Record<string, unknown>, files: string[] = [], file = "pyproject.toml") {
  const manager = pyManager(t, files);
  const pre = PREFIX[manager];
  const has = (name: string) => at(t, "tool", name) !== undefined;
  const where = (s: string) => `${file} [tool.${s}]`;
  const tools: Command[] = [
    ...(has("ruff") ? [make("ruff check", `${pre}ruff check .`, where("ruff")), make("ruff format", `${pre}ruff format --check .`, where("ruff"))] : []),
    ...(has("mypy") ? [make("mypy", `${pre}mypy .`, where("mypy"))] : []),
    ...(has("pyright") ? [make("pyright", `${pre}pyright`, where("pyright"))] : []),
    ...(has("pytest") ? [make("pytest", `${pre}pytest`, where("pytest"))] : []),
    ...(has("black") ? [make("black", `${pre}black --check .`, where("black"))] : []),
    ...(has("tach") ? [make("tach", `${pre}tach check`, where("tach"))] : []),
    ...(has("importlinter") ? [make("lint-imports", `${pre}lint-imports`, where("importlinter"))] : []),
  ];
  const tasks = (obj: unknown, runner: string, section: string): Command[] => keys(obj).map((n) => make(n, `${runner} ${n}`, `${file} ${section}`));
  const scripts = [
    ...tasks(at(t, "tool", "poe", "tasks"), "poe", "[tool.poe.tasks]"),
    ...tasks(at(t, "tool", "hatch", "envs", "default", "scripts"), "hatch run", "[tool.hatch.envs.default.scripts]"),
    ...tasks(at(t, "tool", "pdm", "scripts"), "pdm run", "[tool.pdm.scripts]"),
  ];
  const groups = keys(at(t, "tool", "poetry", "group")).flatMap((g) => keys(at(t, "tool", "poetry", "group", g, "dependencies")));
  const optional = keys(at(t, "project", "optional-dependencies")).flatMap((g) => strings(at(t, "project", "optional-dependencies", g)));
  const depends = [...strings(at(t, "project", "dependencies")), ...optional]
    .flatMap((r) => reqName(r) ?? [])
    .concat(keys(at(t, "tool", "poetry", "dependencies")), groups)
    .filter((n) => n.toLowerCase() !== "python")
    .map(pyName);
  const name = at(t, "project", "name") ?? at(t, "tool", "poetry", "name");
  return { manager, name: typeof name === "string" ? pyName(name) : undefined, depends: [...new Set(depends)], commands: [...tools, ...scripts] };
}

// ---------- CI ----------

export type Ci = { file: string; triggers: string[]; jobs: string[] };

const LINE_SKIP = /^(echo|cd|mkdir|export|set|exit|true|source|#)\b/;

const runLines = (body: string): string[] =>
  body.replace(/\\\n\s*/g, " ").split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter((l) => l && !LINE_SKIP.test(l));

const fromRuns = (runs: string[], file: string): Command[] =>
  runs.flatMap(runLines).flatMap((run): Command[] => {
    const kind = classify("", run);
    return kind === "other" ? [] : [{ name: run.length > 40 ? `${run.slice(0, 39)}…` : run, run, kind, found: file }];
  });

/** Pure: a GitHub workflow (matrix jobs included) → its triggers, jobs and the commands of its run steps; a bad file gives nothing. */
export function parseWorkflow(text: string, file: string): { ci: Ci; commands: Command[] } {
  try {
    const w: unknown = yaml(text);
    const on = at(w, "on") ?? at(w, "true"); // YAML 1.1 reads a bare `on` as true
    const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : keys(on);
    const jobs = keys(at(w, "jobs"));
    const runs = jobs.flatMap((id) => {
      const steps = at(w, "jobs", id, "steps");
      return Array.isArray(steps) ? steps.flatMap((s) => strings([at(s, "run")])) : [];
    });
    return { ci: { file, triggers, jobs }, commands: fromRuns(runs, file) };
  } catch {
    return { ci: { file, triggers: [], jobs: [] }, commands: [] };
  }
}

/** Pure: a `.gitlab-ci.yml`: the jobs with a `script:`; keys like `stages` and `variables` are not jobs. */
export function parseGitlabCi(text: string, file = ".gitlab-ci.yml"): { ci: Ci; commands: Command[] } {
  try {
    const w: unknown = yaml(text);
    const jobs = keys(w).filter((k) => !k.startsWith(".") && at(w, k, "script") !== undefined);
    const scripts = jobs.flatMap((k) => {
      const sc = at(w, k, "script");
      return strings(Array.isArray(sc) ? sc : [sc]);
    });
    return { ci: { file, triggers: [], jobs }, commands: fromRuns(scripts, file) };
  } catch {
    return { ci: { file, triggers: [], jobs: [] }, commands: [] };
  }
}
