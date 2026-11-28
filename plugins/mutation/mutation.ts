// Runs Stryker with the project's config, its report and sandbox in jig's scratch dir (never in the
// worktree), and prints one line per surviving mutant when the score is below `break`.
//   bun mutation.ts <cwd> <out> <break> [files...]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Mutant = { status: string; mutatorName: string; replacement?: string; location: { start: { line: number; column: number } } };
type Report = { files: Record<string, { mutants: Mutant[] }> };

const [cwd, out, brk, ...mutate] = process.argv.slice(2);
const base = existsSync(join(cwd, "stryker.config.json")) ? JSON.parse(readFileSync(join(cwd, "stryker.config.json"), "utf8")) : {};
const reportFile = join(out, "mutation.json");
const config = {
  ...base,
  ...(mutate.length ? { mutate } : {}),
  reporters: ["json"],
  jsonReporter: { fileName: reportFile },
  tempDirName: join(out, "stryker-tmp"),
  cleanTempDir: true,
  // The sandbox lives outside the worktree, and a worktree's node_modules is itself a symlink,
  // which Stryker does not link into the sandbox. Link the dependencies before each test run.
  commandRunner: { ...base.commandRunner, command: `ln -sfn ${JSON.stringify(join(cwd, "node_modules"))} node_modules && ${base.commandRunner?.command ?? "bun test"}` },
  thresholds: { ...base.thresholds, break: null },
};
writeFileSync(join(out, "stryker.config.json"), JSON.stringify(config));
const bin = [join(cwd, "node_modules/.bin/stryker")].find(existsSync) ?? "stryker";
const r = spawnSync(bin, ["run", join(out, "stryker.config.json")], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
if (!existsSync(reportFile)) {
  console.log(`stryker did not produce a report (exit ${r.status}): ${(r.stderr || r.stdout).split("\n").filter(Boolean).slice(-3).join(" | ")}`);
  process.exit(2);
}

const report: Report = JSON.parse(readFileSync(reportFile, "utf8"));
const mutants = Object.entries(report.files).flatMap(([file, f]) => f.mutants.map((m) => ({ file, ...m })));
const detected = mutants.filter((m) => m.status === "Killed" || m.status === "Timeout").length;
const valid = mutants.filter((m) => m.status !== "CompileError" && m.status !== "RuntimeError" && m.status !== "Ignored").length;
const score = valid ? (100 * detected) / valid : 100;
const wanted = Number(brk);
if (score >= wanted) {
  console.error(`mutation score ${score.toFixed(1)}% (>= ${wanted}%)`);
  process.exit(0);
}
console.log(`mutation score ${score.toFixed(1)}%, below ${wanted}%: ${valid - detected} mutant(s) survived; add tests that fail on these changes:`);
mutants
  .filter((m) => m.status === "Survived" || m.status === "NoCoverage")
  .forEach((m) => console.log(`${m.file}:${m.location.start.line}:${m.location.start.column} ${m.mutatorName}${m.status === "NoCoverage" ? " (no test runs this code)" : ""}: ${(m.replacement ?? "").replace(/\s+/g, " ").slice(0, 120)}`));
process.exit(1);
