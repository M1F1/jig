// Per-command / per-path permission rules. Pure functions only.
//
// A stage refines `allow_kinds` with rules per tool kind:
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

/** Absolute paths inside the worktree become relative; anything else stays as is (and matches no relative glob). */
export const relativePath = (path: string, cwd: string) =>
  path.startsWith(cwd.endsWith("/") ? cwd : `${cwd}/`) ? path.slice(cwd.replace(/\/$/, "").length + 1) : path.replace(/^\.\//, "");

const firstIndex = (patterns: string[], pred: (p: string) => boolean) => patterns.findIndex(pred);

/**
 * Decide a permission request. `subject` is the command (execute) or path (path kinds),
 * when the harness provides it. Rules refine `allow_kinds`; without a matching rule the kind decides.
 */
export function decide(perms: Permissions, allowKinds: ToolKind[], kind: string, subject: string | undefined, cwd: string): Decision {
  const byKind = { allow: allowKinds.includes(kind as ToolKind), rule: "kind" };
  const rules = perms[kind as ToolKind];
  if (!rules || (rules.allow.length === 0 && rules.deny.length === 0)) return byKind;
  if (subject === undefined) return rules.deny.length ? { allow: false, rule: "no_subject" } : byKind;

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

  if (PATH_KINDS.includes(kind as ToolKind)) {
    const rel = relativePath(subject, cwd);
    const deny = firstIndex(rules.deny, (g) => globToRegex(g).test(rel));
    if (deny >= 0) return { allow: false, rule: `deny.${deny}` };
    const allow = firstIndex(rules.allow, (g) => globToRegex(g).test(rel));
    if (allow >= 0) return { allow: true, rule: `allow.${allow}` };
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
        `${r.allow.length && !base ? ", nothing else" : ""}${r.deny.length ? `; never: ${list(r.deny)}` : ""}.`,
    ];
  };
  const lines = [...kindLine("execute", "Shell"), ...kindLine("edit", "File edits"), ...kindLine("delete", "Deleting files")];
  return lines.length ? `## Permissions\nRequests outside these rules are rejected.\n${lines.join("\n")}` : "";
}
