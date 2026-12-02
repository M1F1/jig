// The scan's kernel (docs/specs/context.md): reads a repo through git and its working tree, and pull
// request reviews through `gh`. The repos are only read: nothing here writes into them. The rules are in map.ts and insights.ts.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Commit } from "./analysis.ts";
import { LOG_ARGS, REVIEW_LIMIT, REVIEW_PRS, VERSION_LOG_ARGS, VERSION_PATHSPECS, parseLog, parseLsFiles, parseLsTree, parseReviewComments, parseVersionLog } from "./gitlog.ts";
import type { ReviewComment } from "./insights.ts";
import { AGENT_DOC_PATTERNS, type Facts } from "./map.ts";
import { which } from "@jig/contracts/util.ts";

const MAX_BYTES = 1 << 29;
export const MAX_COMMITS = 50_000;

/** Edge: run git in a repo (read only); undefined when it fails. */
export function gitOut(repo: string, args: string[]): string | undefined {
  const r = spawnSync("git", ["-c", "core.quotePath=false", "-C", repo, ...args], { encoding: "utf8", maxBuffer: MAX_BYTES });
  return r.status === 0 ? r.stdout : undefined;
}

/** Edge: whether a path is a git repo with a commit; else why not. */
export function repoProblem(path: string): string | undefined {
  if (!existsSync(path)) return `${path} does not exist`;
  if (gitOut(path, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") return `${path} is not a git repo`;
  return gitOut(path, ["rev-parse", "--verify", "HEAD"]) === undefined ? `${path} has no commit yet` : undefined;
}

/** Edge: the repo's top-level directory, resolved (symlinks too), as the project records it. */
export const repoRoot = (path: string): string => realpathSync(gitOut(path, ["rev-parse", "--show-toplevel"])!.trim());

export const headOf = (repo: string) => gitOut(repo, ["rev-parse", "HEAD"])!.trim();

/** Edge: a repo's tracked files with their blob hashes. */
export const trackedFiles = (repo: string) => parseLsFiles(gitOut(repo, ["ls-files", "-s", "-z"]) ?? "");

/** Edge: the files of HEAD's tree with their blob hashes. */
export const headFiles = (repo: string) => parseLsTree(gitOut(repo, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"]) ?? "");

/** Edge: every commit of HEAD (at most 50,000), newest first, with the version-only changes of each. */
export function commitsOf(repo: string): Commit[] {
  const versions = parseVersionLog(gitOut(repo, [...VERSION_LOG_ARGS, `--max-count=${MAX_COMMITS}`, "--", ...VERSION_PATHSPECS]) ?? "");
  return parseLog(gitOut(repo, [...LOG_ARGS, `--max-count=${MAX_COMMITS}`]) ?? "").map((c) => {
    const versionOnly = versions.get(c.hash);
    return versionOnly ? { ...c, versionOnly } : c;
  });
}

/** Edge: the configured remotes: name and URL (the first URL of each). */
export const remotesOf = (repo: string): { name: string; url: string }[] =>
  (gitOut(repo, ["config", "--get-regexp", "^remote\\..*\\.url$"]) ?? "").split("\n").reduce<{ name: string; url: string }[]>((all, line) => {
    const m = /^remote\.(.+)\.url (.+)$/.exec(line);
    return m && !all.some((r) => r.name === m[1]) ? [...all, { name: m[1], url: m[2].trim() }] : all;
  }, []);

/** Edge: a tracked text file of the working tree; nothing for a missing, linked, large or binary one. */
export function readText(repo: string, path: string): string | undefined {
  try {
    const file = join(repo, path);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 1 << 20) return undefined;
    const text = readFileSync(file, "utf8");
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Edge: everything the map and the insights need of one repo. */
export function factsOf(repo: string): Facts {
  const files = [...trackedFiles(repo).keys()];
  return {
    head: headOf(repo),
    branch: gitOut(repo, ["symbolic-ref", "--short", "-q", "HEAD"])?.trim() || undefined,
    files,
    read: (p) => readText(repo, p),
    toml: (t) => {
      try {
        return Bun.TOML.parse(t) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    },
    remotes: remotesOf(repo),
    commits: commitsOf(repo),
  };
}

/** Edge: the texts of a repo that may name another repo: its README, agent docs, CI files and compose files. */
export function mentionTexts(repo: string, files: string[]): string[] {
  const want = files.filter(
    (f) => /^readme(\.[a-z]+)?$/i.test(f) || AGENT_DOC_PATTERNS.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p)) || /^\.github\/workflows\/.+\.ya?ml$/.test(f) || f === ".gitlab-ci.yml" || /(^|\/)(docker-)?compose[\w.-]*\.ya?ml$/.test(f),
  );
  return want.flatMap((f) => readText(repo, f) ?? []);
}

/** Edge: the review comments of the last 50 merged pull requests, through `gh`. `hint` says why there are none. */
export function reviewComments(repo: string, id: string): { comments: ReviewComment[]; hint?: string } {
  if (!which("gh")) return { comments: [], hint: "gh is not installed: jig never installs it (https://cli.github.com); the review comments were left out" };
  const gh = (args: string[]) => spawnSync("gh", args, { cwd: repo, encoding: "utf8", maxBuffer: MAX_BYTES, timeout: 60_000 });
  const list = gh(["pr", "list", "--state", "merged", "--limit", String(REVIEW_PRS), "--json", "number"]);
  if (list.status !== 0) return { comments: [], hint: `gh could not list pull requests of ${id}: ${(list.stderr || "").trim().split("\n").pop()}` };
  const prs = (JSON.parse(list.stdout || "[]") as { number: number }[]).map((p) => p.number);
  const comments = prs.flatMap((n) => {
    const r = gh(["api", `repos/{owner}/{repo}/pulls/${n}/comments?per_page=100`]);
    try {
      return r.status === 0 ? parseReviewComments(JSON.parse(r.stdout || "[]"), n, id) : [];
    } catch {
      return [];
    }
  });
  return { comments: comments.slice(0, REVIEW_LIMIT) };
}
