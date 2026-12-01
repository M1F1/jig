// The gate jig adds to an orchestrator stage: is the subtask file valid for the swarm it feeds?
// Prints one problem per line (the orchestrator's feedback) and exits 1 when there are any.
//   bun src/flow/subtasks-check.ts <worktree> <factory.yaml> <variant> <swarm stage id>
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadFactory } from "./config.ts";
import { parseSubtasks } from "./swarm.ts";

const [cwd, factory, variant, swarmId] = process.argv.slice(2);
const sw = loadFactory(factory, variant).cfg.workflow[swarmId]?.swarm;
if (!sw) {
  console.log(`stage ${swarmId} is not a swarm`);
  process.exit(1);
}
const file = join(cwd, sw.file);
const r = parseSubtasks(existsSync(file) ? readFileSync(file, "utf8") : null, sw);
r.problems.forEach((p) => console.log(p));
process.exit(r.problems.length ? 1 : 0);
