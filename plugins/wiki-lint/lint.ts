// Usage: bun lint.ts <worktree> <workspace> [page...]  → prints one error of the wiki per line; warnings to stderr.
import { findingText } from "../../src/context/wiki.ts";
import { lintAt } from "../../src/context/wiki-run.ts";

const [worktree, workspace, ...scope] = process.argv.slice(2);
// an empty list param stays as one empty or unexpanded argument
const pages = scope.filter((p) => p.endsWith(".md"));
const { errors, warnings } = lintAt(workspace, worktree, pages.length ? pages : undefined);
console.log(errors.map(findingText).join("\n"));
console.error(warnings.map((w) => `warning: ${findingText(w)}`).join("\n"));
process.exit(errors.length ? 1 : 0);
