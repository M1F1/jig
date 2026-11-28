// Usage: bun banned.ts <dir> <glob> <pattern>...  → prints "file:line: pattern" per occurrence.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, glob, ...patterns] = process.argv.slice(2);
const SKIP = /(^|\/)(node_modules|\.venv|venv|\.git|__pycache__|dist|build)\//;
const files = [...new Bun.Glob(glob).scanSync({ cwd: dir })].filter((f) => !SKIP.test(f));
const hits = files.flatMap((f) =>
  readFileSync(join(dir, f), "utf8")
    .split("\n")
    .flatMap((line, i) => patterns.filter((p) => line.includes(p)).map((p) => `${f}:${i + 1}: banned pattern "${p}"`)),
);
console.log(hits.join("\n"));
process.exit(hits.length ? 1 : 0);
