// Swarm: an orchestrator stage writes subtasks, a swarm stage runs one agent per subtask (each with
// its role's harness, model, permissions and gates, in its own worktree) and merges their branches.
//
//   analyze (orchestrator) ──▶ build (swarm: N agents, `parallel` at a time) ──▶ integrate ...
//
// The orchestrator's output is checked like any other gate (a bad subtask file goes back to it as
// feedback), so the swarm only ever starts from valid subtasks. Pure functions here; the kernel
// (run.ts) runs the agents and the merge.
import { z } from "zod";
import type { Factory, Stage, Swarm } from "./config.ts";
import type { Check } from "./plugins.ts";
import { JIG_ROOT } from "./root.ts";
import { join } from "node:path";

export const Subtask = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "id: lowercase letters, digits and dashes, at most 32"),
    role: z.string(),
    task: z.string().min(1),
    files: z.array(z.string().min(1)).optional(), // the paths this agent may edit (globs)
    model: z.string().optional(), // one of the role's `models`
  })
  .strict();
export type Subtask = z.infer<typeof Subtask>;

/** Pure: subtasks from the orchestrator's file, or what is wrong with it (feedback for the orchestrator). */
export function parseSubtasks(text: string | null, sw: Swarm): { subtasks: Subtask[]; problems: [] } | { subtasks?: undefined; problems: string[] } {
  if (text === null) return { problems: [`${sw.file} is missing: write it before you finish.`] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { problems: [`${sw.file} is not valid JSON: ${(e as Error).message}`] };
  }
  const parsed = z.object({ subtasks: z.array(z.unknown()) }).strict().safeParse(raw);
  if (!parsed.success) return { problems: [`${sw.file} must be {"subtasks": [...]}`] };
  const items = parsed.data.subtasks.map((x) => Subtask.safeParse(x));
  const subtasks = items.flatMap((r) => (r.success ? [r.data] : []));
  const ids = subtasks.map((s) => s.id);
  const problems = [
    ...(items.length === 0 ? ["there are no subtasks"] : []),
    ...(items.length > sw.max_agents ? [`${items.length} subtasks, at most ${sw.max_agents}`] : []),
    ...items.flatMap((r, i) => (r.success ? [] : r.error.issues.map((x) => `subtask ${i + 1}: ${x.path.join(".") || "item"}: ${x.message}`))),
    ...ids.filter((id, i) => ids.indexOf(id) !== i).map((id) => `subtask id ${id} is used twice`),
    ...subtasks.filter((s) => !sw.roles[s.role]).map((s) => `subtask ${s.id}: role ${s.role} does not exist (roles: ${Object.keys(sw.roles).join(", ")})`),
    ...subtasks
      .filter((s) => s.model !== undefined && sw.roles[s.role] && !(sw.roles[s.role].models ?? []).includes(s.model))
      .map((s) => `subtask ${s.id}: model ${s.model} is not allowed for role ${s.role}${sw.roles[s.role].models?.length ? ` (allowed: ${sw.roles[s.role].models!.join(", ")})` : " (it picks no model)"}`),
  ];
  return problems.length ? { problems } : { subtasks, problems: [] };
}

/** Pure: what the orchestrator is told about the swarm it plans for (added to its prompt). */
export function orchestratorBrief(swarmId: string, sw: Swarm): string {
  const roles = Object.entries(sw.roles).map(
    ([name, r]) => `- \`${name}\`${r.description ? `: ${r.description}` : ""}${r.models?.length ? ` (model: one of ${r.models.map((m) => `\`${m}\``).join(", ")}, optional)` : ""}`,
  );
  return [
    `## Plan the work for the swarm (stage ${swarmId})`,
    `Split the task into at most ${sw.max_agents} subtasks that agents can do in parallel, each in its own copy of the repository. Their changes are merged with git afterwards, so subtasks should not edit the same files.`,
    `Write the plan to \`${sw.file}\`:`,
    "```json",
    `{"subtasks": [{"id": "api", "role": "${Object.keys(sw.roles)[0]}", "task": "what this agent must do, with enough context to work alone", "files": ["src/api/**"]}]}`,
    "```",
    "`id`: short, lowercase, unique. `files` (optional): the paths the agent may edit. `model` (optional): only where a role lists models.",
    "Roles:",
    ...roles,
  ].join("\n");
}

/** Pure: the check jig adds to an orchestrator stage (a bad plan goes back to it as gate feedback). */
export const subtasksCheck = (swarmId: string, factoryPath: string, variant: string): Check => ({
  slot: `swarm.${swarmId}`,
  plugin: "subtasks",
  role: "block",
  visibility: "gate",
  renderer: "raw",
  cmd: [process.execPath, join(JIG_ROOT, "src/flow/subtasks-check.ts"), "{cwd}", factoryPath, variant, swarmId],
  env: {},
  output: { format: "lines" },
  timeout_ms: 30_000,
  pluginDir: "",
  params: {},
  requires: [],
});

/** Pure: an agent's stage: the role over the swarm stage's defaults, narrowed by the subtask. */
export function agentStage(cfg: Factory, swarmStage: Stage & { swarm: Swarm }, sub: Subtask, all: Subtask[]): Stage {
  const role = swarmStage.swarm.roles[sub.role];
  const tools = role.tools ?? swarmStage.tools;
  const mcp = tools
    .flatMap((t) => Object.entries(cfg.toolsets[t] ?? {}))
    .reduce((m, [server, ts]) => ({ ...m, [server]: [...new Set([...(m[server] ?? []), ...ts])] }), role.mcp ?? swarmStage.mcp);
  const permissions = role.permissions ?? swarmStage.permissions;
  const others = all.filter((x) => x.id !== sub.id).map((x) => `- \`${x.id}\` (${x.role}): ${x.task.split("\n")[0].slice(0, 160)}`);
  const part = [
    `## Your part: subtask \`${sub.id}\` (role ${sub.role})`,
    sub.task,
    ...(sub.files?.length ? [`You may edit only: ${sub.files.map((f) => `\`${f}\``).join(", ")}.`] : []),
    ...(others.length ? ["", "Other agents work on these at the same time, in separate copies; do not do their part:", ...others] : []),
  ].join("\n");
  return {
    ...swarmStage,
    swarm: undefined,
    harness: role.harness ?? swarmStage.harness,
    options: { ...swarmStage.options, ...role.options, ...(sub.model ? { model: sub.model } : {}) },
    prose: role.prose ?? swarmStage.prose,
    prompt: `${swarmStage.prompt}\n\n${part}`,
    mcp,
    tools: [],
    allow_kinds: role.allow_kinds ?? swarmStage.allow_kinds,
    // the orchestrator's file scope narrows what the agent may edit
    permissions: sub.files?.length ? { ...permissions, edit: { allow: sub.files, deny: permissions.edit?.deny ?? [] } } : permissions,
    gate: role.gate,
    require: role.require ?? swarmStage.require,
    budget: role.budget ?? swarmStage.budget,
    max_rounds: role.max_rounds ?? swarmStage.max_rounds,
    timeout_s: role.timeout_s ?? swarmStage.timeout_s,
    next: undefined,
    max_visits: 1,
  };
}

/** Pure: the swarm stage's status from its agents and the merge. */
export const swarmStatus = (agents: { status: string }[], conflicts: number, gate: string) =>
  agents.some((a) => a.status === "stopped")
    ? "stopped"
    : conflicts
      ? "fail_merge"
      : agents.some((a) => a.status !== "pass")
        ? "fail_agent"
        : gate;

/** Pure: what the next stage is told about the swarm (handoff, from jig). */
export function swarmHandoff(swarmId: string, agents: { sub: Subtask; status: string; branch: string }[], merged: string[], conflicts: string[]): string {
  const line = (a: { sub: Subtask; status: string; branch: string }) =>
    `- \`${a.sub.id}\` (${a.sub.role}): ${a.status}${merged.includes(a.sub.id) ? ", merged" : conflicts.includes(a.sub.id) ? `, NOT merged (conflict): branch \`${a.branch}\`` : `, not merged: branch \`${a.branch}\``}`;
  return [`## From the swarm (stage ${swarmId})`, "Agents worked in parallel; their branches were merged into this working tree:", ...agents.map(line)].join("\n");
}

/** Run `f` over `items`, at most `n` at a time, keeping order. */
export async function pool<T, R>(items: T[], n: number, f: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await f(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}
