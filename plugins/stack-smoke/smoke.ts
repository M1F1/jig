// Usage: bun smoke.ts <worktree>, with JIG_STACK_STATE naming the running stack (jig sets it).
// Runs the stack's smoke commands against it; on a failure prints the output and the services' logs.
import { spawnSync } from "node:child_process";
import { SMOKE_LOG_LINES, addresses, smokeEnv, smokeFeedback } from "../../src/flow/stack-plan.ts";
import { logsOf, readState } from "../../src/flow/stack-run.ts";

const [worktree] = process.argv.slice(2);
const file = process.env.JIG_STACK_STATE;
const fail = (text: string): never => {
  console.log(text);
  process.exit(1);
};
if (!file) fail("this stage has no running stack (stack: <project>/<stack>)");
const state = readState(file!);
if (state.error) fail(`the running system could not take the new code:\n${state.error}`);
if (!state.def.smoke.length) fail(`stack ${state.project}/${state.stack} has no smoke commands (smoke in stack.yaml)`);
const env = { ...process.env, ...smokeEnv(addresses(state.def, state.ports)) };

for (const { repo, command } of state.def.smoke) {
  const r = spawnSync("sh", ["-c", `${command} 2>&1`], { cwd: repo === state.stageRepo ? worktree : state.repos[repo], env, encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status === 0) continue;
  const logs = await Promise.all(Object.keys(state.original).map(async (service) => ({ service, text: await logsOf(state, [service], SMOKE_LOG_LINES) })));
  fail(smokeFeedback({ command, code: r.status, output: `${r.stdout ?? ""}${r.error?.message ?? ""}` }, logs));
}
