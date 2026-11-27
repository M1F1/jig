// Usage: bun banned.ts <dir> <pattern>...  → prints "file:line: pattern" per occurrence.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, ...patterns] = process.argv.slice(2);
const files = [...new Bun.Glob("**/*.{ts,tsx,js,jsx,mjs,cjs}").scanSync({ cwd: dir })].filter((f) => !f.includes("node_modules/"));
const hits = files.flatMap((f) =>
  readFileSync(join(dir, f), "utf8")
    .split("\n")
    .flatMap((line, i) => patterns.filter((p) => line.includes(p)).map((p) => `${f}:${i + 1}: banned pattern "${p}"`)),
);
console.log(hits.join("\n"));
process.exit(hits.length ? 1 : 0);
