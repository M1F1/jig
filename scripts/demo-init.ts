// Creates a fresh git repo from an example project (jig works on git repos):
//   bun scripts/demo-init.ts          → .demo/project from examples/demo/project
//   bun scripts/demo-init.ts python   → .demo/python  from examples/python/project
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "@jig/contracts/util.ts";

const root = join(import.meta.dir, "..");
const which = process.argv[2] === "python" ? { src: "examples/python/project", dest: ".demo/python" } : { src: "examples/demo/project", dest: ".demo/project" };
const dest = join(root, which.dest);
rmSync(dest, { recursive: true, force: true });
cpSync(join(root, which.src), dest, { recursive: true });
git(dest, ["init", "-q", "-b", "main"]);
git(dest, ["add", "-A"]);
git(dest, ["commit", "-q", "-m", "demo project"]);
console.log(`demo project ready: ${dest}`);
