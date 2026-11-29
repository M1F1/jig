// `jig bench mine`: benchmark tasks from a repo's history (docs/specs/mine.md). Which commits make a
// task, the task's text, its id, the split and the generated files are pure functions of data parsed
// from git; bench-mine.ts runs git and the validation.
import { stringify } from "yaml";
import { isTestFile } from "../plugins/overlay-test/overlay.ts";
import { canonical, sha } from "./util.ts";

export const DEFAULT_SRC_GLOBS = ["src/**"];
export const DEFAULT_TEST_GLOBS = ["test/**", "tests/**", "**/*.test.*", "**/test_*.py"];
export const DEFAULT_TEST_CMD = ["bun", "test", "--reporter=junit", "--reporter-outfile={out}/junit.xml", "{files}"];
export const DEFAULT_MAX_TASKS = 30;
export const MAX_LINES = 600;
export const MAX_TEST_LINES = 300;
export const MIN_TEXT = 40;
export const MAX_ID = 48;

export const TASK_SOURCES = ["auto", "message", "spec", "run"] as const;
export type TaskSource = (typeof TASK_SOURCES)[number];

// ---------- git log ----------

export type FileStat = { path: string; added: number; deleted: number };
export type Commit = { sha: string; parents: string[]; subject: string; body: string; files: FileStat[] };

/** The `git log` arguments whose output `parseLog` reads; a merge lists its diff to its first parent. */
export const LOG_ARGS = ["log", "--date-order", "--numstat", "-z", "--no-renames", "--diff-merges=first-parent", "--format=%x01%H%x02%P%x02%s%x02%b%x02"];

/** Pure: the commits of that output, in its order. A binary file counts no lines. */
export function parseLog(out: string): Commit[] {
  return out.split("\x01").flatMap((chunk) => {
    const [id, parents, subject, body, ...rest] = chunk.split("\x02");
    if (body === undefined) return [];
    const files = rest.join("\x02").split("\0").flatMap((entry) => {
      const m = /^\n*(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      return m ? [{ path: m[3], added: Number(m[1]) || 0, deleted: Number(m[2]) || 0 }] : [];
    });
    return [{ sha: id, parents: parents.split(" ").filter(Boolean), subject, body: body.trim(), files }];
  });
}

// ---------- which commits ----------

/** Pure: `**` spans directories (`**\/` also none), `*` and `?` stay inside one name. */
export const pathGlob = (glob: string) =>
  new RegExp(
    `^${glob
      .split(/(\*\*\/|\*\*|\*|\?)/)
      .map((p) => (p === "**/" ? "(?:.*/)?" : p === "**" ? ".*" : p === "*" ? "[^/]*" : p === "?" ? "[^/]" : p.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
      .join("")}$`,
  );

const matcher = (globs: string[]) => {
  const res = globs.map(pathGlob);
  return (path: string) => res.some((r) => r.test(path));
};

export type Globs = { src: string[]; test: string[] };
export type Selection = { ok: true; tests: string[]; others: string[] } | { ok: false; reason: string };

const lines = (files: FileStat[]) => files.reduce((n, f) => n + f.added + f.deleted, 0);
const skip = (reason: string) => ({ ok: false as const, reason });

/**
 * Pure: whether a commit's shape makes a task (rules 1 and 2): its test files, and every other file
 * (the solution). A file matching the test globs is a test, even under the source globs.
 */
export function selectCommit(c: Pick<Commit, "parents" | "files">, globs: Globs): Selection {
  if (c.parents.length > 1) return skip("a merge commit");
  if (!c.parents.length) return skip("no parent commit");
  const isTest = matcher(globs.test);
  const isSrc = matcher(globs.src);
  const tests = c.files.filter((f) => isTest(f.path));
  const others = c.files.filter((f) => !isTest(f.path));
  if (!others.some((f) => isSrc(f.path))) return skip("no source change");
  if (!tests.length) return skip("no test change");
  const all = lines(c.files);
  if (all > MAX_LINES) return skip(`too large (${all} changed lines, at most ${MAX_LINES})`);
  const tested = lines(tests);
  if (tested > MAX_TEST_LINES) return skip(`tests too large (${tested} changed lines, at most ${MAX_TEST_LINES})`);
  return { ok: true, tests: tests.map((f) => f.path), others: others.map((f) => f.path) };
}

/** Pure: why the test command cannot take these test files, if it cannot. */
export const noRunnableTest = (cmd: string[], tests: string[]) =>
  cmd.some((a) => a.includes("{files}")) && !tests.some(isTestFile) ? "no runnable test file among the changed tests" : undefined;

/**
 * Pure: for every commit that a merge brought in, that merge: the oldest one that reaches it through
 * a parent other than its first. `commits` are newest first.
 */
export function mergesOf(commits: Pick<Commit, "sha" | "parents">[]): Map<string, string> {
  const parents = new Map(commits.map((c) => [c.sha, c.parents]));
  const reach = (from: string[], stop: (id: string) => boolean) => {
    const seen = new Set<string>();
    const todo = [...from];
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      const up = parents.get(id);
      if (!up || seen.has(id) || stop(id)) continue;
      seen.add(id);
      todo.push(...up);
    }
    return seen;
  };
  return [...commits].reverse().filter((c) => c.parents.length > 1).reduce((found, merge) => {
    const mainline = reach(merge.parents.slice(0, 1), () => false);
    reach(merge.parents.slice(1), (id) => mainline.has(id) || found.has(id)).forEach((id) => found.set(id, merge.sha));
    return found;
  }, new Map<string, string>());
}

// ---------- the task text ----------

/** Pure: the spec files a commit adds or changes, the one with the most added lines first. */
export const specPaths = (files: FileStat[]) =>
  files
    .filter((f) => f.path.startsWith("docs/specs/"))
    .sort((a, b) => b.added - a.added || a.path.localeCompare(b.path))
    .map((f) => f.path);

/** Pure: the run named by the subject of a commit jig made. */
export const runOf = (subject: string) => /^jig: implement \((r[a-z0-9]+)\)$/.exec(subject)?.[1];

const KNOWN_TRAILER = /^(co-authored-by|co-developed-by|signed-off-by|reviewed-by|acked-by|tested-by|reported-by|suggested-by|helped-by|change-id|claude-session|reviewed-on|pr-url):\s/i;
const TRAILER = /^[A-Za-z][A-Za-z0-9-]*:\s+\S/;
const GENERATED = /^(🤖\s*)?Generated with \[/;

/** Pure: without trailers: the known ones anywhere, and a last paragraph that is a trailer block. */
function withoutTrailers(text: string): string {
  const paragraphs = text.split(/\n\s*\n/);
  const last = paragraphs.at(-1)!.split("\n").filter((l) => l.trim());
  // a block has a hyphenated key ("Reviewed-by"): "Note: ..." alone is ordinary text
  const block = paragraphs.length > 1 && last.every((l) => TRAILER.test(l)) && last.some((l) => /^[A-Za-z0-9]+-[A-Za-z0-9-]*:/.test(l));
  return (block ? paragraphs.slice(0, -1) : paragraphs)
    .join("\n\n")
    .split("\n")
    .filter((l) => !KNOWN_TRAILER.test(l) && !GENERATED.test(l))
    .join("\n");
}

/** Pure: without diffs: fenced diff blocks, file and hunk headers, and the lines of a hunk. */
function withoutDiffs(text: string): string {
  type State = { kept: string[]; hunk: boolean; fence: boolean };
  return text.split("\n").reduce<State>(
    (s, line) => {
      if (s.fence) return { ...s, fence: !/^\s*```\s*$/.test(line) };
      if (/^\s*```(diff|patch)\b/.test(line)) return { ...s, fence: true, hunk: false };
      if (line.startsWith("@@")) return { ...s, hunk: true };
      if (/^(\+\+\+|---|diff --git |index [0-9a-f]+\.\.[0-9a-f]+)/.test(line)) return s;
      if (s.hunk && /^[+\- ]/.test(line)) return s;
      s.kept.push(line);
      return { ...s, hunk: false };
    },
    { kept: [], hunk: false, fence: false },
  ).kept.join("\n");
}

/** Pure: a spec without what its implementer wrote into it: the status, and where the build differs. */
function withoutOutcome(spec: string): string {
  type State = { kept: string[]; dropping: boolean };
  return spec.split("\n").reduce<State>(
    (s, line) => {
      if (/^(Where the build differs|#+\s*Deviations\b)/i.test(line)) return { ...s, dropping: true };
      if (s.dropping && !line.startsWith("#")) return s;
      if (!/^Status:/.test(line)) s.kept.push(line);
      return { ...s, dropping: false };
    },
    { kept: [], dropping: false },
  ).kept.join("\n");
}

export type Source = Exclude<TaskSource, "auto">;

/** Pure: a task text that does not give away more of the solution than its author had. */
export function cleanText(text: string, source: Source): string {
  const unix = text.replaceAll("\r\n", "\n");
  const own = source === "spec" ? withoutOutcome(unix) : unix;
  return withoutTrailers(withoutDiffs(own).trim()).replace(/\n{3,}/g, "\n\n").trim();
}

/** Pure: the commit message as a task text. */
export const messageText = (c: Pick<Commit, "subject" | "body">) => (c.body ? `${c.subject}\n\n${c.body}` : c.subject);

export type TaskTextChoice = { ok: true; source: Source; text: string } | { ok: false; reason: string };

/**
 * Pure: the task text from the raw texts a commit has. `auto` takes the first of run, spec and
 * message that is long enough once cleaned.
 */
export function chooseText(from: TaskSource, raw: Partial<Record<Source, string>>): TaskTextChoice {
  const order: Source[] = from === "auto" ? ["run", "spec", "message"] : [from];
  const found = order.flatMap((source) => {
    const text = raw[source];
    return text === undefined ? [] : [{ source, text: cleanText(text, source) }];
  });
  const long = found.find((f) => f.text.length >= MIN_TEXT);
  if (long) return { ok: true, ...long };
  return skip(found.length ? `task text shorter than ${MIN_TEXT} characters` : `no task text from ${from}`);
}

// ---------- ids and the split ----------

/** Pure: `<short sha>-<slug of the subject>`, at most 48 characters. */
export function taskId(commit: string, subject: string): string {
  const slug = subject.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return `${commit.slice(0, 7)}-${slug.replace(/^-/, "")}`.slice(0, MAX_ID).replace(/-+$/, "");
}

/** Pure: a seeded share `p` of the ids, rounded to whole tasks; their order does not matter. */
export const holdoutIds = (ids: string[], p: number, seed: number): Set<string> =>
  new Set(
    ids
      .map((id) => ({ id, h: sha(canonical([seed, id])) }))
      .sort((a, b) => a.h.localeCompare(b.h))
      .slice(0, Math.round(p * ids.length))
      .map((x) => x.id),
  );

// ---------- the generated files ----------

/** Pure: a command line as arguments: spaces separate, single or double quotes group. No shell. */
export function splitCommand(line: string): string[] {
  if ((line.replace(/"[^"]*"|'[^']*'/g, "").match(/["']/g) ?? []).length) throw new Error(`unclosed quote in command: ${line}`);
  return (line.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_, d, s) => d ?? s));
}

const FACTORY_HEAD = `# A starting factory for a mined suite: edit it. The hidden check lays the task's tests over a copy
# of the stage's worktree and runs them there.
`;

/** Pure: the factory.yaml of a mined suite. */
export const factoryText = (cmd: string[]) =>
  FACTORY_HEAD +
  stringify({
    version: 1,
    skeleton: "sdlc@1",
    workspace: { link: ["node_modules", ".venv"] }, // linked when the project has them
    slots: { verification: { acceptance: { plugin: "overlay-test", visibility: "hidden", params: { files: "{factory_dir}/hidden/{task_id}", cmd } } } },
    workflow: {
      implement: {
        harness: "claude",
        options: { model: "sonnet" },
        prompt: "{task}",
        allow_kinds: ["read", "search", "edit", "execute"],
        permissions: { execute: { deny: ["rm", "git push", "bun add", "bun install", "npm", "pip"] } },
        gate: ["verification.acceptance"],
        timeout_s: 1800,
      },
    },
    experiments: { baseline: { repeats: 1, variants: { sonnet: {} } } },
  });

export type MinedTask = { id: string; base: string };

/** Pure: the suite.yaml of the mined tasks; `project` is relative to the suite's directory. */
export const suiteText = (project: string, tasks: MinedTask[], holdout: Set<string>) =>
  `# Mined from git history by jig bench mine. Read the tasks and drop the unclear ones.\n${stringify({
    version: 1,
    project,
    snapshot: true,
    tasks: tasks.map(({ id, base }) => ({
      id, base, file: `tasks/${id}.md`, solution: `solutions/${id}.patch`, ...(holdout.has(id) ? { split: "holdout" } : {}),
    })),
  })}`;

export type Row = { sha: string; subject: string } & ({ taken: { id: string; source: Source } } | { skipped: string });

/** Pure: the table of what was taken, and why each other commit was skipped. */
export function renderMined(rows: Row[], holdout: Set<string>): string {
  const cells = rows.map((r) => [
    r.sha.slice(0, 7),
    "taken" in r ? "taken" : "skipped",
    "taken" in r ? `${r.taken.id}  (text: ${r.taken.source}${holdout.has(r.taken.id) ? ", holdout" : ""})` : `${r.skipped}: ${r.subject.slice(0, 60)}`,
  ]);
  const width = Math.max(0, ...cells.map((c) => c[1].length));
  const taken = rows.filter((r) => "taken" in r).length;
  return [...cells.map(([id, what, why]) => `  ${id}  ${what.padEnd(width)}  ${why}`), `${taken} task(s) taken, ${rows.length - taken} commit(s) skipped, ${holdout.size} in holdout`].join("\n");
}
