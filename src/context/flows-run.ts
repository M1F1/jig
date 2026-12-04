// The flow facts in the workspace (docs/specs/context-flows.md): reading a repo's files into facts, the stacks'
// services, and writing flows.json and the diagrams next to MAP.md. The repos are only read.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Flows, type RepoFlows, type StackInput, repoFlows, systemGraph } from "./flows.ts";
import { servicesOf } from "./flows-extract.ts";
import { renderRepo, renderSystem } from "./flows-render.ts";
import { remotesFrom, sameOrigin } from "./relations.ts";
import type { FlowSection } from "./render.ts";
import { readText, remotesOf, trackedFiles } from "./scan-run.ts";
import { parseStack } from "./stack.ts";
import { parsePage } from "./wiki.ts";

export const FLOWS_FILE = "flows.json";

/** Edge: a repo's flow facts, from its tracked files at the working tree. */
export const flowsOfRepo = (id: string, path: string): RepoFlows => repoFlows(id, [...trackedFiles(path).keys()], (p) => readText(path, p));

/** Edge: the stored flows, or nothing when the workspace has none (or of another shape). */
export function readFlows(dir: string): Flows | undefined {
  try {
    const f = JSON.parse(readFileSync(join(dir, FLOWS_FILE), "utf8")) as Flows;
    return f.v === 1 && Array.isArray(f.repos) && f.system ? f : undefined;
  } catch {
    return undefined;
  }
}

/** Edge: the services each stack of the workspace declares, with the kinds its stack.yaml gives them. */
export function stackInputs(dir: string, repos: { id: string; path: string }[]): StackInput[] {
  const root = join(dir, "stacks");
  if (!existsSync(root)) return [];
  return readdirSync(root).sort().flatMap((name) => {
    const defFile = join(root, name, "stack.yaml");
    if (!existsSync(defFile)) return [];
    const { def } = parseStack(readFileSync(defFile, "utf8"));
    const own = def?.compose ? repos.find((r) => r.id === def.compose!.repo) : undefined;
    const composeText = own ? readText(own.path, def!.compose!.path) : existsSync(join(root, name, "compose.yaml")) ? readFileSync(join(root, name, "compose.yaml"), "utf8") : undefined;
    if (composeText === undefined) return [];
    const file = own ? def!.compose!.path : "compose.yaml";
    const services = servicesOf(`stack:${name}`, file, composeText, (f, line) => `stack:${name}/${f}:${line}`).map((s) => ({ ...s, ...(def?.services[s.name] ? { kind: def.services[s.name].kind } : {}) }));
    return [{ name, services }];
  });
}

/** Edge: the pairs of repos that are clones of one remote, as the scan's map finds them. */
export function clonesOf(repos: { id: string; path: string }[]): [string, string][] {
  const remotes = repos.map((r) => ({ id: r.id, remotes: remotesFrom(remotesOf(r.path)).remotes, hashes: new Set<string>() }));
  return sameOrigin(remotes).map((s) => [s.a, s.b]);
}

/** Edge: the flow pages of the wiki (flows/*.md): path and title. */
export function flowPages(dir: string): { path: string; title: string }[] {
  const root = join(dir, "wiki", "flows");
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((f) => f.endsWith(".md")).sort().map((f) => ({ path: `flows/${f}`, title: parsePage(readFileSync(join(root, f), "utf8")).front?.title ?? f.slice(0, -3) }));
}

/** Edge: what MAP.md says of the data flow; nothing when there is no node and no entry point. */
export function flowSection(dir: string, flows: Flows | undefined): FlowSection | undefined {
  if (!flows || (!flows.system.nodes.length && !flows.repos.some((r) => r.entries.length || r.sinks.length))) return undefined;
  return { system: renderSystem(flows), repos: flows.repos.filter((r) => r.entries.length || r.sinks.length).map((r) => r.id), pages: flowPages(dir) };
}

/** Edge: the system graph from the repos' flows and the stacks, written with the diagrams (flows.json, flows/system.mmd, flows/<repo>.mmd). */
export function writeFlows(dir: string, repos: { id: string; path: string }[], flows: RepoFlows[]): Flows {
  const all: Flows = { v: 1, repos: flows, system: systemGraph(flows, stackInputs(dir, repos), clonesOf(repos)) };
  writeFileSync(join(dir, FLOWS_FILE), `${JSON.stringify(all, null, 2)}\n`);
  const out = join(dir, "flows");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "system.mmd"), renderSystem(all));
  for (const r of flows.filter((x) => x.entries.length || x.sinks.length)) writeFileSync(join(out, `${r.id}.mmd`), renderRepo(r));
  return all;
}
