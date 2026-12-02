// A project workspace's own file, project.yaml (docs/specs/context.md): its name, repos and MCP servers. Pure.
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";

export const NAME = /^[a-z][a-z0-9_-]*$/;
export const validName = (name: string) => NAME.test(name);

const McpServer = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a variable name, never a value")).default([]), // names only
  })
  .strict();

export const Project = z
  .object({
    name: z.string().regex(NAME),
    repos: z.array(z.object({ id: z.string().regex(NAME), path: z.string(), commit: z.string().optional() }).strict()).default([]),
    mcp: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/), McpServer).default({}),
  })
  .strict();
export type Project = z.infer<typeof Project>;
export type ProjectServer = { name: string; command: string; args: string[]; env: string[] };

/** Pure: where a project's workspace is. */
export const workspaceDir = (home: string, name: string) => join(home, "projects", name);

/** Pure: project.yaml text → the project, or what is wrong with it. */
export function parseProject(text: string): { project: Project; problems: [] } | { project?: undefined; problems: string[] } {
  try {
    const r = Project.safeParse(parse(text) ?? {});
    return r.success ? { project: r.data, problems: [] } : { problems: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  } catch (e) {
    return { problems: [(e as Error).message] };
  }
}

export const renderProject = (p: Project) => stringify(p);

/** Pure: a short id for a repo from its path's last part, unique among `taken`. */
export function repoIdFor(path: string, taken: string[]): string {
  const base =
    (path.replace(/\/+$/, "").split("/").pop() ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "") || "repo";
  const free = (n: number): string => {
    const id = n === 1 ? base : `${base}-${n}`;
    return taken.includes(id) ? free(n + 1) : id;
  };
  return free(1);
}

/** Pure: the MCP servers of a project, as the proxy's upstreams need them (env: names). */
export const serversOf = (p: Project): ProjectServer[] => Object.entries(p.mcp).map(([name, s]) => ({ name, ...s }));
