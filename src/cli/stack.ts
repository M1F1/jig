// `jig stack ...` (`jig flow stack ...`) and `jig context stack init` (docs/specs/stacks.md).
import { initStack } from "../context/stack-init.ts";
import { addresses, serviceUrl } from "../flow/stack-plan.ts";
import { type StackState, downStack, heldByRun, listUps, logsOf, statusOf, upStack } from "../flow/stack-run.ts";
import { JIG_HOME } from "@jig/contracts/util.ts";

export type StackFlags = { keep?: boolean; tail?: string; id?: string; name?: string; force?: boolean };

const USAGE = "usage: jig stack up|status|logs|down <project>/<stack>, or jig context stack init <project> [--name local]";

const need = <T>(v: T | undefined, why: string): T => {
  if (v === undefined) throw new Error(why);
  return v;
};

/** Edge: the ups a command speaks of: the one --id names, else all of the stack. */
function upsOf(ref: string, id?: string): StackState[] {
  const all = listUps(JIG_HOME, ref).filter((s) => id === undefined || s.id === id);
  if (!all.length) throw new Error(id === undefined ? `stack ${ref} is not up` : `stack ${ref} has no up ${id}`);
  return all;
}

function init(project: string, o: StackFlags): number {
  const name = o.name ?? "local";
  const r = initStack(JIG_HOME, project, name, o.force);
  console.log(`✓ stack ${project}/${name} at ${r.dir}`);
  const part = (title: string, lines: string[]) => lines.length && console.log(`\n${title}:\n${lines.map((l) => `  ${l}`).join("\n")}`);
  part("found", r.found);
  part("guessed", r.guessed);
  part("for you to fill in (TODO in the files)", r.todo);
  console.log(`\nnext: check the two files, then jig stack up ${project}/${name}`);
  return 0;
}

async function up(ref: string, keep?: boolean): Promise<number> {
  const r = await upStack({ home: JIG_HOME, ref, by: "hand", keepOnFail: keep });
  if (!r.ok) {
    console.error(`jig: stack ${ref} did not come up: ${r.error}`);
    if (r.logs) console.error(r.logs);
    if (r.state) console.error(`kept for inspection: jig stack down ${ref} --id ${r.state.id}`);
    return 1;
  }
  console.log(`✓ ${ref} is up in ${(r.ms / 1000).toFixed(1)}s  id=${r.state.id}  compose project ${r.state.name}`);
  addresses(r.state.def, r.state.ports).forEach((s) => console.log(`  ${s.name} (${s.kind}): ${serviceUrl(s)}`));
  console.log(`down: jig stack down ${ref}`);
  return 0;
}

/** Edge: without --id, a run that is going on keeps its own. */
async function down(ref: string, id?: string): Promise<number> {
  const ups = upsOf(ref, id).filter((s) => id !== undefined || !heldByRun(s));
  let code = 0;
  for (const s of ups) {
    const r = await downStack(s);
    if (r.ok) console.log(`✓ ${s.id} down`);
    else {
      console.error(`jig: ${s.id} did not go down: ${r.error}`);
      code = 1;
    }
  }
  if (!ups.length) console.log("every up belongs to a run that is going on (--id takes one down)");
  return code;
}

export async function stackCommand(args: string[], o: StackFlags): Promise<number> {
  const [sub, target, service] = args;
  const ref = need(target, USAGE);
  if (sub === "init") return init(ref, o);
  if (sub === "up") return up(ref, o.keep);
  if (sub === "down") return down(ref, o.id);
  if (sub === "status") {
    for (const s of upsOf(ref, o.id)) console.log(`${s.id} (${s.by === "hand" ? "by hand" : s.kept ? "kept from a run" : "of a run"})\n${(await statusOf(s)).replace(/^/gm, "  ")}`);
    return 0;
  }
  if (sub === "logs") {
    const tail = o.tail === undefined ? 100 : Number(o.tail);
    if (!Number.isInteger(tail) || tail < 1) throw new Error(`bad --tail ${o.tail}`);
    const s = upsOf(ref, o.id).at(-1)!;
    if (service !== undefined && !(service in s.original)) throw new Error(`no service ${service} (${Object.keys(s.original).join(", ")})`);
    console.log(await logsOf(s, service === undefined ? [] : [service], tail));
    return 0;
  }
  throw new Error(USAGE);
}
