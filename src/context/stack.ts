// A stack's definition, stack.yaml (docs/specs/stacks.md): parsing and validating it, and where it lives. Pure.
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { NAME, workspaceDir } from "./project.ts";

/** `<project>/<stack>`, as a factory and the commands name a stack. */
export const STACK_REF = /^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*$/;
const SERVICE = /^[a-z0-9][a-z0-9_-]*$/;
const DURATION = /^(\d+)(s|m)?$/;

const repo = z.string().regex(NAME, "a repo id");

const Service = z
  .object({
    port: z.number().int().min(1).max(65535),
    kind: z.enum(["http", "postgres", "tcp"]),
    health: z.string().startsWith("/").optional(), // http only
    user: z.string().min(1).optional(), // postgres only
    database: z.string().min(1).optional(), // postgres only
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.health !== undefined && s.kind !== "http") ctx.addIssue({ code: "custom", message: "health is a path of an http service" });
    if ((s.user !== undefined || s.database !== undefined) && s.kind !== "postgres") ctx.addIssue({ code: "custom", message: "user and database belong to a postgres service" });
  });
export type Service = z.infer<typeof Service>;

export const StackDef = z
  .object({
    backend: z.literal("compose").default("compose"),
    compose: z.object({ repo, path: z.string().regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$)).+$/, "a path inside the repo") }).strict().optional(),
    services: z.record(z.string().regex(SERVICE, "a service name"), Service).default({}),
    builds: z.array(z.object({ repo, image: z.string().regex(/^\S+$/, "an image name"), command: z.string().min(1) }).strict()).default([]),
    smoke: z.array(z.object({ repo, command: z.string().min(1) }).strict()).default([]),
    up_timeout: z.union([z.number().int().positive(), z.string().regex(DURATION, "seconds, or such as 120s or 2m")]).default("120s"),
  })
  .strict();
export type StackDef = z.infer<typeof StackDef>;

/** Pure: `120s`, `2m` or a number of seconds → seconds. */
export function seconds(v: StackDef["up_timeout"]): number {
  if (typeof v === "number") return v;
  const [, n, unit] = DURATION.exec(v)!;
  return Number(n) * (unit === "m" ? 60 : 1);
}

/** Pure: stack.yaml text → the definition, or what is wrong with it. `repos`: the project's repo ids. */
export function parseStack(text: string, repos?: string[]): { def: StackDef; problems: [] } | { def?: undefined; problems: string[] } {
  try {
    const r = StackDef.safeParse(parse(text) ?? {});
    if (!r.success) return { problems: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
    const named = [
      ...(r.data.compose ? [["compose", r.data.compose.repo]] : []),
      ...r.data.builds.map((b, i) => [`builds.${i}`, b.repo]),
      ...r.data.smoke.map((s, i) => [`smoke.${i}`, s.repo]),
    ];
    const unknown = repos ? named.filter(([, id]) => !repos.includes(id)).map(([at, id]) => `${at}: ${id} is not a repo of the project (${repos.join(", ")})`) : [];
    return unknown.length ? { problems: unknown } : { def: r.data, problems: [] };
  } catch (e) {
    return { problems: [(e as Error).message] };
  }
}

/** Pure: `<project>/<stack>` → its two names. */
export function splitRef(ref: string): { project: string; stack: string } {
  if (!STACK_REF.test(ref)) throw new Error(`bad stack ${ref}: name it <project>/<stack>`);
  const [project, stack] = ref.split("/");
  return { project, stack };
}

/** Pure: where a stack's files are, in its project's workspace. */
export function stackPaths(home: string, ref: string) {
  const { project, stack } = splitRef(ref);
  const workspace = workspaceDir(home, project);
  const dir = join(workspace, "stacks", stack);
  return { project, stack, workspace, dir, def: join(dir, "stack.yaml"), compose: join(dir, "compose.yaml") };
}
