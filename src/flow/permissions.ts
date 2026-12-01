// Per-command / per-path permission rules. Pure functions only.
//
// A stage refines `allow_kinds` with rules per tool kind. For paths, `allow` is the scope: nothing
// outside it (`deny` wins inside it). For commands, `allow` adds to the kind and `deny` takes away.
// Writes outside the stage's worktree are always rejected.
//   permissions:
//     execute: { allow: ["git diff", "bun test"], deny: ["rm", "git push"] }   # command prefixes
//     edit:    { allow: ["src/**", "PLAN.md"],   deny: ["src/generated/**"] }  # path globs
//
// The kernel decides every permission request with these rules (and records only the rule id).
// `deny` command prefixes are also rendered natively for each harness as a hard wall
// (formats verified in spike/permissions.ts, PRD 11.4).
import type { Permissions, ToolKind } from "./config.ts";

export type Decision = { allow: boolean; rule: string };

const PATH_KINDS: ToolKind[] = ["read", "edit", "delete", "move"];

/** "git diff*" / "git diff" → ["git", "diff"]; "*" → [] (matches everything). */
export const prefixTokens = (pattern: string) =>
  pattern.trim().replace(/\*$/, "").trim().split(/\s+/).filter(Boolean);

const SHELL_WRAPPER = /^(?:\/\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/;
const UNANALYZABLE = /\$\(|`|<\(|>\(/;

/**
 * Split a shell command into simple commands. Unwraps `sh -c '...'`, drops leading
 * `VAR=value` assignments. Returns null when the command cannot be analyzed safely
 * (command substitution etc.), so no allow rule can match it.
 */
export function segments(command: string): string[][] | null {
  const unwrapped = command.trim().match(SHELL_WRAPPER)?.[2] ?? command.trim();
  if (UNANALYZABLE.test(unwrapped)) return null;
  return unwrapped
    .split(/&&|\|\||;|\||\n/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean))
    .map((toks) => toks.slice(toks.findIndex((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t))))
    .filter((toks) => toks.length > 0 && !(toks[0] === "cd" && toks.length <= 2)); // `cd dir` alone changes nothing
}

const matchesPrefix = (seg: string[], pattern: string) => {
  const p = prefixTokens(pattern);
  return p.every((t, i) => seg[i] === t);
};

/** Glob over relative paths: `**` any depth, `*` within a segment, `?` one char. */
export const globToRegex = (glob: string) =>
  new RegExp(
    `^${glob
      .split(/(\*\*\/?|\*|\?)/)
      .map((part) => (part === "**/" || part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
      .join("")}$`,
  );

/** Pure: whether some simple command of `command` starts with one of the prefixes ("bun test"). */
export const runsOneOf = (command: string, prefixes: string[]) =>
  (segments(command) ?? [command.trim().split(/\s+/)]).some((s) => prefixes.some((p) => matchesPrefix(s, p)));

/**
 * The path relative to the worktree, normalized (`.` and `..` resolved), or null when it is outside:
 * an absolute path under none of `roots` (the worktree, and its real path), `~`, or `..` past the root.
 */
export function relativePath(path: string, roots: string | string[]): string | null {
  const rs = [roots].flat().map((r) => r.replace(/\/+$/, ""));
  const root = rs.find((r) => path === r || path.startsWith(`${r}/`));
  const rel = root !== undefined ? path.slice(root.length + 1) : /^[/~]/.test(path) ? null : path;
  if (rel === null) return null;
  const parts = rel
    .split("/")
    .reduce<string[] | null>((acc, p) => (acc === null ? null : p === "" || p === "." ? acc : p === ".." ? (acc.length ? acc.slice(0, -1) : null) : [...acc, p]), []);
  return parts === null ? null : parts.join("/");
}

const WRITE_KINDS: ToolKind[] = ["edit", "delete", "move"];

const firstIndex = (patterns: string[], pred: (p: string) => boolean) => patterns.findIndex(pred);

/**
 * Decide a permission request. `subject` is the command (execute) or path (path kinds),
 * when the harness provides it. Rules refine `allow_kinds`; without a matching rule the kind decides.
 */
export function decide(perms: Permissions, allowKinds: ToolKind[], kind: string, subject: string | undefined, cwd: string | string[]): Decision {
  const byKind = { allow: allowKinds.includes(kind as ToolKind), rule: "kind" };
  const isPath = PATH_KINDS.includes(kind as ToolKind);
  // a stage changes its own worktree only, whatever its rules say
  if (WRITE_KINDS.includes(kind as ToolKind) && subject !== undefined && relativePath(subject, cwd) === null) return { allow: false, rule: "outside_worktree" };
  const rules = perms[kind as ToolKind];
  if (!rules || (rules.allow.length === 0 && rules.deny.length === 0)) return byKind;
  // a path allowlist is a scope: without a path, the request cannot be shown to be inside it
  if (subject === undefined) return rules.deny.length || (isPath && rules.allow.length) ? { allow: false, rule: "no_subject" } : byKind;

  if (kind === "execute") {
    const segs = segments(subject);
    if (segs === null) return { allow: false, rule: "unanalyzable" };
    if (segs.length === 0) return byKind;
    const deny = segs.map((s) => firstIndex(rules.deny, (p) => matchesPrefix(s, p))).find((i) => i >= 0);
    if (deny !== undefined) return { allow: false, rule: `deny.${deny}` };
    const allowed = segs.map((s) => firstIndex(rules.allow, (p) => matchesPrefix(s, p)));
    if (allowed.every((i) => i >= 0)) return { allow: true, rule: `allow.${allowed[0]}` };
    return byKind;
  }

  if (isPath) {
    const rel = relativePath(subject, cwd);
    const test = (g: string) => rel !== null && globToRegex(g).test(rel);
    const deny = firstIndex(rules.deny, test);
    if (deny >= 0) return { allow: false, rule: `deny.${deny}` };
    const allow = firstIndex(rules.allow, test);
    if (allow >= 0) return { allow: true, rule: `allow.${allow}` };
    // paths: `allow` is the whole scope, so a path outside it is denied (commands: the kind decides)
    if (rules.allow.length) return { allow: false, rule: "not_allowed" };
  }
  return byKind;
}

const str = (v: unknown) => (typeof v === "string" ? v : Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(" ") : undefined);
const GENERIC_TITLES = new Set(["shell", "terminal", "bash", "run command", "execute"]);

/**
 * What the request is about: the command for execute, the path for path kinds.
 * Harnesses differ: rawInput.command (OpenCode, Codex, Claude), rawInput.cmd, or only the
 * title wrapped in backticks (Cursor). Read in memory only; never recorded.
 */
export function subjectOf(toolCall: any): string | undefined {
  const kind = toolCall?.kind;
  const raw = toolCall?.rawInput ?? {};
  if (kind === "execute") {
    const fromRaw = str(raw.command) ?? str(raw.cmd);
    if (fromRaw) return fromRaw;
    const title = typeof toolCall?.title === "string" ? toolCall.title.trim().replace(/^`([\s\S]*)`$/, "$1") : undefined;
    return title && !GENERIC_TITLES.has(title.toLowerCase()) ? title : undefined;
  }
  return str(raw.path) ?? str(raw.file_path) ?? str(raw.filePath) ?? str(toolCall?.locations?.[0]?.path);
}

/** Deny prefixes for execute, normalized ("rm *" → "rm"); "" means everything. */
export const denyPrefixes = (perms: Permissions) => (perms.execute?.deny ?? []).map((p) => prefixTokens(p).join(" "));

/** Native renderings of execute deny prefixes (formats from PRD 11.4). Codex has no wildcard. */
export const native = {
  opencode: (prefixes: string[]) => Object.fromEntries(prefixes.map((p) => [p ? `${p}*` : "*", "deny"])),
  claude: (prefixes: string[]) => prefixes.map((p) => (p ? `Bash(${p}:*)` : "Bash")),
  codex: (prefixes: string[]) =>
    prefixes.filter(Boolean).map((p) => `prefix_rule(pattern=${JSON.stringify(p.split(" "))}, decision="forbidden")`).join("\n"),
  antigravity: (prefixes: string[]) => prefixes.map((p) => `command(${p || "*"})`),
  cursor: (prefixes: string[]) => prefixes.map((p) => `Shell(${p || "*"})`),
};

/** Pure: the stage's rules as prose for the agent, so it knows the walls before it hits them. */
export function permissionsProse(allowKinds: ToolKind[], perms: Permissions): string {
  const list = (xs: string[]) => xs.map((x) => `\`${x}\``).join(", ");
  const kindLine = (kind: ToolKind, what: string) => {
    const r = perms[kind];
    const base = allowKinds.includes(kind);
    if (!r || (!r.allow.length && !r.deny.length)) return base ? [] : [`- ${what}: not allowed in this stage.`];
    return [
      `- ${what}: ${r.allow.length ? `allowed ${kind === "execute" ? "commands" : "paths"}: ${list(r.allow)}` : base ? "allowed" : "not allowed"}` +
        `${r.allow.length && (!base || kind !== "execute") ? ", nothing else" : ""}${r.deny.length ? `; never: ${list(r.deny)}` : ""}.`,
    ];
  };
  const lines = [...kindLine("execute", "Shell"), ...kindLine("edit", "File edits"), ...kindLine("delete", "Deleting files")];
  return lines.length
    ? `## Permissions\nRequests outside these rules are rejected. You may change files in your working directory only.\n${lines.join("\n")}`
    : "";
}
