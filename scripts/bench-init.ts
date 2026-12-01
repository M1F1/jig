// Creates the benchmark project as a fresh git repo (jig works on git repos):
//   bun scripts/bench-init.ts          → .bench/ts-lib from bench/ts-lib/project
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "@jig/contracts/util.ts";

const root = join(import.meta.dir, "..");
const name = process.argv[2] ?? "ts-lib";
const dest = join(root, ".bench", name);
rmSync(dest, { recursive: true, force: true });
cpSync(join(root, "bench", name, "project"), dest, { recursive: true });
git(dest, ["init", "-q", "-b", "main"]);
git(dest, ["add", "-A"]);
git(dest, ["commit", "-q", "-m", `${name} benchmark project`]);
console.log(`benchmark project ready: ${dest}`);
