// Creates .demo/project: a fresh git repo from examples/demo/project (jig works on git repos).
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../src/util.ts";

const root = join(import.meta.dir, "..");
const dest = join(root, ".demo/project");
rmSync(dest, { recursive: true, force: true });
cpSync(join(root, "examples/demo/project"), dest, { recursive: true });
git(dest, ["init", "-q", "-b", "main"]);
git(dest, ["add", "-A"]);
git(dest, ["commit", "-q", "-m", "demo project"]);
console.log(`demo project ready: ${dest}`);
