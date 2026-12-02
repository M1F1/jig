// The pure rules of a running stack (docs/specs/stacks.md): the compose rewrite, placeholders, build tags,
// health, the prompt section, the tool calls and their answers, and the smoke feedback.
// `stack-run.ts` talks to docker.
import { createHash } from "node:crypto";
import type { Service, StackDef } from "../context/stack.ts";

export const HTTP_LIMIT = 64 * 1024; // bytes of a stack__http response
export const ERROR_LOG_LINES = 50;
export const SMOKE_LOG_LINES = 30;
export const SMOKE_PLUGIN = "stack-smoke";
/** The name, in the rewritten compose file, of the network a containerised agent shares with the services. */
export const AGENT_NETWORK = "jig_agent";

/** Pure: the compose project of one up: never shared between two. */
export const composeProjectName = (project: string, stack: string, id: string) => `jig-${project}-${stack}-${id}`;

/** Pure: replace `{worktree:<repo>}` and `{workspace}` in a compose file's text. */
export function fillPlaceholders(text: string, paths: { repos: Record<string, string>; workspace: string }): { text: string; problems: string[] } {
  const problems: string[] = [];
  const filled = text.replace(/\{worktree:([^}\s]*)\}|\{workspace\}/g, (all, repo: string | undefined) => {
    if (repo === undefined) return paths.workspace;
    if (Object.hasOwn(paths.repos, repo)) return paths.repos[repo];
    problems.push(`${all}: ${repo} is not a repo of the project (${Object.keys(paths.repos).join(", ")})`);
    return all;
  });
  return { text: filled, problems: [...new Set(problems)] };
}

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : {});
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/** Pure: the container side of a `ports` entry, short or long. */
export function targetOf(port: unknown): { target: string; protocol?: string } | undefined {
  if (port && typeof port === "object") {
    const p = port as Obj;
    return p.target === undefined ? undefined : { target: String(p.target), ...(p.protocol ? { protocol: String(p.protocol) } : {}) };
  }
  const m = /(\d+(?:-\d+)?|\$\{[^}]*\})(?:\/(\w+))?$/.exec(String(port));
  return m ? { target: m[1], ...(m[2] ? { protocol: m[2] } : {}) } : undefined;
}

/** Pure: one `ports` entry bound to this machine only; `published` empty: the system chooses. */
const bound = (target: string, protocol?: string, published?: number) => ({
  target: /^\d+$/.test(target) ? Number(target) : target,
  host_ip: "127.0.0.1",
  ...(published ? { published: String(published) } : {}),
  ...(protocol ? { protocol } : {}),
});

/** Pure: a volume entry, read only when its source is under one of `dirs`. */
function guarded(volume: unknown, dirs: string[]): unknown {
  if (typeof volume === "string") {
    const [src, dst, mode] = volume.split(":");
    if (!dst || !dirs.some((d) => inside(src, d))) return volume;
    return `${src}:${dst}:${[...(mode ?? "").split(",").filter((m) => m && m !== "rw" && m !== "ro"), "ro"].join(",")}`;
  }
  const v = obj(volume);
  return typeof v.source === "string" && dirs.some((d) => inside(v.source as string, d)) ? { ...v, read_only: true } : volume;
}

const sourceOf = (volume: unknown): string | undefined => (typeof volume === "string" ? volume.split(":")[0] : (obj(volume).source as string | undefined));

export type Rewritten = {
  doc: Obj;
  images: Record<string, string>; // service → image
  mounts: string[]; // services that mount the stage's worktree
  problems: string[];
};

export type RewriteOptions = {
  def: Pick<StackDef, "services" | "builds">;
  readOnly: string[]; // repo directories the stage does not work on
  worktree?: string;
  network?: { name: string }; // a network jig made for a containerised agent
};

/**
 * Pure: the compose file as jig runs it: no fixed names (the compose project isolates), ports on
 * 127.0.0.1 that the system chooses, nothing built by compose, other repos read only.
 */
export function rewriteCompose(doc: unknown, o: RewriteOptions): Rewritten {
  const root = obj(doc);
  const services = obj(root.services);
  const problems: string[] = [];
  if (!Object.keys(services).length) problems.push("compose.yaml has no services");
  if (root.include !== undefined) problems.push("include is not supported: jig rewrites one file");
  const images: Record<string, string> = {};
  const mounts: string[] = [];
  const out = Object.fromEntries(
    Object.entries(services).map(([name, value]) => {
      const { container_name: _c, build, pull_policy: _p, ...svc } = obj(value);
      if (svc.extends !== undefined) problems.push(`${name}: extends is not supported: jig rewrites one file`);
      if (svc.network_mode === "host") problems.push(`${name}: network_mode: host would escape the stack's isolation`);
      if (typeof svc.image === "string") images[name] = svc.image;
      else problems.push(`${name}: it has no image${build === undefined ? "" : " (jig builds nothing: name the image, and its build command in builds)"}`);
      const declared = list(svc.ports).flatMap((p) => {
        const t = targetOf(p);
        if (!t) problems.push(`${name}: jig cannot read the port ${JSON.stringify(p)}`);
        return t ? [t] : [];
      });
      const wanted = o.def.services[name]?.port;
      const all = wanted === undefined || declared.some((d) => d.target === String(wanted)) ? declared : [...declared, { target: String(wanted) }];
      const ports = [...new Map(all.map((p) => [`${p.target}/${p.protocol ?? "tcp"}`, bound(p.target, p.protocol)])).values()];
      const volumes = list(svc.volumes).map((v) => guarded(v, o.readOnly));
      if (o.worktree && volumes.some((v) => inside(sourceOf(v) ?? "", o.worktree!))) mounts.push(name);
      const networks = o.network && svc.network_mode === undefined ? withAgentNetwork(svc.networks) : svc.networks;
      return [name, { ...svc, ...(ports.length ? { ports } : {}), ...(volumes.length ? { volumes } : {}), ...(networks === undefined ? {} : { networks }) }];
    }),
  );
  const missing = Object.keys(o.def.services).filter((s) => !(s in services));
  problems.push(...missing.map((s) => `stack.yaml names the service ${s}, which compose.yaml does not have`));
  // names of their own would be shared between two ups
  const unnamed = (kind: "volumes" | "networks") =>
    Object.fromEntries(
      Object.entries(obj(root[kind])).map(([k, v]) => {
        if (obj(v).external) problems.push(`${kind}.${k}: external ${kind} would be shared between ups`);
        const { name: _n, ...rest } = obj(v);
        return [k, rest];
      }),
    );
  const volumes = unnamed("volumes");
  const networks = { ...unnamed("networks"), ...(o.network ? { [AGENT_NETWORK]: { name: o.network.name, external: true } } : {}) };
  const { name: _n, version: _v, ...rest } = root;
  return {
    doc: { ...rest, services: out, ...(Object.keys(volumes).length ? { volumes } : {}), ...(Object.keys(networks).length ? { networks } : {}) },
    images,
    mounts,
    problems,
  };
}

/** Pure: a service's networks with the agent's added; without any, it keeps `default`. */
function withAgentNetwork(networks: unknown): Obj {
  const own = Array.isArray(networks) ? Object.fromEntries(networks.map((n) => [String(n), {}])) : obj(networks);
  return { ...(Object.keys(own).length ? own : { default: {} }), [AGENT_NETWORK]: {} };
}

/** Pure: the compose file with each stack service's published port fixed, so that a recreate keeps its address. */
export function pinPorts(doc: Obj, def: Pick<StackDef, "services">, published: Record<string, number>): Obj {
  const services = Object.fromEntries(
    Object.entries(obj(doc.services)).map(([name, svc]) => {
      const port = def.services[name]?.port;
      if (port === undefined || published[name] === undefined) return [name, svc];
      const ports = list(obj(svc).ports).map((p) => (String(obj(p).target) === String(port) && !obj(p).protocol?.toString().startsWith("udp") ? { ...obj(p), published: String(published[name]) } : p));
      return [name, { ...obj(svc), ports }];
    }),
  );
  return { ...doc, services };
}

/** Pure: the compose file with services running other images. */
export const withImages = (doc: Obj, images: Record<string, string>): Obj => ({
  ...doc,
  services: Object.fromEntries(Object.entries(obj(doc.services)).map(([name, svc]) => [name, images[name] ? { ...obj(svc), image: images[name] } : svc])),
});

/** Pure: the tag under which jig keeps what a build command made of one tree: `app:jig` → `app:jig-<hash>`. */
export function buildTag(image: string, tree: string, command: string): string {
  const bare = image.split("@")[0];
  const colon = bare.lastIndexOf(":");
  const name = colon > bare.lastIndexOf("/") ? bare.slice(0, colon) : bare;
  return `${name}:jig-${createHash("sha256").update(`${tree}\n${command}`).digest("hex").slice(0, 12)}`;
}

/** Pure: a build runs only when no local image was made of this tree. */
export const buildNeeded = (tag: string, local: (image: string) => boolean) => !local(tag);

/** Pure: the hint for an image that is neither local nor built. */
export function missingImage(image: string, builds: StackDef["builds"]): string {
  const b = builds.find((x) => x.image === image);
  return b ? `image ${image} is not local after its build: check that \`${b.command}\` (repo ${b.repo}) makes it` : `image ${image} is not local; hint: docker pull ${image} (jig never pulls or builds; or add the command that builds it to builds in stack.yaml)`;
}

export type Address = Service & { name: string; published?: number };

/** Pure: the address of a service: on this machine, or (`internal`) by its name on the stack's network. */
export function serviceUrl(s: Address, internal = false): string {
  const at = internal ? `${s.name}:${s.port}` : `127.0.0.1:${s.published ?? s.port}`;
  if (s.kind === "postgres") return `postgres://${s.user ?? "postgres"}@${at}/${s.database ?? "postgres"}`;
  return `${s.kind === "http" ? "http" : "tcp"}://${at}`;
}

/** Pure: the services of a stack with their published ports. */
export const addresses = (def: Pick<StackDef, "services">, ports: Record<string, number>): Address[] =>
  Object.entries(def.services).map(([name, s]) => ({ name, ...s, ...(ports[name] === undefined ? {} : { published: ports[name] }) }));

export const envName = (service: string) => `JIG_STACK_${service.toUpperCase().replaceAll("-", "_")}_URL`;

/** Pure: what a smoke command gets: each service's address. */
export const smokeEnv = (services: Address[]): Record<string, string> => Object.fromEntries(services.map((s) => [envName(s.name), serviceUrl(s)]));

export const STACK_TOOL_PREFIX = "stack__";
const str = { type: "string" };

/** The stack__* tools of a stage with a stack. */
export const STACK_TOOLS = [
  { name: "stack__status", description: "The running system's services: state, address and health.", inputSchema: { type: "object", properties: {} } },
  { name: "stack__logs", description: "The logs of one service. `tail`: the last lines (default 100); `since`: such as 5m.", inputSchema: { type: "object", properties: { service: str, tail: { type: "integer", minimum: 1 }, since: str }, required: ["service"] } },
  { name: "stack__http", description: "Send an HTTP request to an http service. The response is cut at 64 KB.", inputSchema: { type: "object", properties: { service: str, method: str, path: str, body: str, headers: { type: "object", additionalProperties: str } }, required: ["service", "method", "path"] } },
  { name: "stack__sql", description: "Run SQL (psql) in a postgres service. The system is disposable: writes are allowed.", inputSchema: { type: "object", properties: { service: str, query: str }, required: ["service", "query"] } },
  { name: "stack__restart", description: "Restart a service. With `rebuild`, its build command runs first, so that your latest change runs.", inputSchema: { type: "object", properties: { service: str, rebuild: { type: "boolean" } }, required: ["service"] } },
];
export const stackToolNames = () => STACK_TOOLS.map((t) => t.name);

export type StackCall =
  | { tool: "status" }
  | { tool: "logs"; service: string; tail: number; since?: string }
  | { tool: "http"; service: string; method: string; path: string; body?: string; headers: Record<string, string> }
  | { tool: "sql"; service: string; query: string }
  | { tool: "restart"; service: string; rebuild: boolean };

/** Pure: the arguments of a stack tool, checked: only this stack's services, and only what each tool may reach. */
export function parseCall(def: Pick<StackDef, "services">, composeServices: string[], tool: string, args: unknown): { call: StackCall; problem?: undefined } | { call?: undefined; problem: string } {
  const a = obj(args);
  if (tool === "status") return { call: { tool } };
  const service = typeof a.service === "string" ? a.service : "";
  const of = (kind: Service["kind"]) => Object.keys(def.services).filter((s) => def.services[s].kind === kind);
  const need = (allowed: string[]) => (allowed.includes(service) ? undefined : { problem: allowed.length ? `service must be one of: ${allowed.join(", ")}` : "this stack has no service for that tool" });
  switch (tool) {
    case "logs": {
      const tail = a.tail === undefined ? 100 : a.tail;
      if (typeof tail !== "number" || !Number.isInteger(tail) || tail < 1) return { problem: "tail must be a whole number, at least 1" };
      if (a.since !== undefined && !(typeof a.since === "string" && /^[\w:.+-]+$/.test(a.since) && !a.since.startsWith("-"))) return { problem: "since must be a duration such as 5m, or a time" };
      return need(composeServices) ?? { call: { tool, service, tail: Math.min(tail, 2000), ...(a.since ? { since: a.since as string } : {}) } };
    }
    case "http": {
      const method = typeof a.method === "string" ? a.method.toUpperCase() : "";
      if (!/^[A-Z]+$/.test(method)) return { problem: "method must be an HTTP method" };
      if (typeof a.path !== "string" || !a.path.startsWith("/")) return { problem: "path must start with /" };
      const headers = Object.fromEntries(Object.entries(obj(a.headers)).map(([k, v]) => [k, String(v)]));
      const body = a.body === undefined ? undefined : typeof a.body === "string" ? a.body : JSON.stringify(a.body);
      return need(of("http")) ?? { call: { tool, service, method, path: a.path, headers, ...(body === undefined ? {} : { body }) } };
    }
    case "sql":
      if (typeof a.query !== "string" || !a.query.trim()) return { problem: "query must be SQL" };
      return need(of("postgres")) ?? { call: { tool, service, query: a.query } };
    case "restart":
      return need(composeServices) ?? { call: { tool, service, rebuild: a.rebuild === true } };
    default:
      return { problem: `unknown stack tool ${tool}` };
  }
}

/** Pure: a text cut at `limit` bytes. */
export function cutText(text: string, limit = HTTP_LIMIT): string {
  const b = Buffer.from(text, "utf8");
  return b.length <= limit ? text : `${b.subarray(0, limit).toString("utf8").replace(/�$/, "")}\n[cut at ${limit / 1024} KB]`;
}

export const httpAnswer = (status: number, headers: [string, string][], body: string) =>
  cutText(`HTTP ${status}\n${headers.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${body}`);

export const lastLines = (text: string, n: number) => text.trimEnd().split("\n").slice(-n).join("\n");

export type ServiceState = { service: string; state: string; health?: string };

/** Pure: `docker compose ps --format json`: one object per line, or an array. */
export function parsePs(out: string): ServiceState[] {
  const parse = (s: string): Obj[] => {
    try {
      const v = JSON.parse(s);
      return Array.isArray(v) ? v : [v];
    } catch {
      return [];
    }
  };
  const rows = out.trim().startsWith("[") ? parse(out) : out.split("\n").filter((l) => l.trim()).flatMap(parse);
  return rows.map((r) => ({ service: String(r.Service), state: String(r.State), ...(r.Health ? { health: String(r.Health) } : {}) }));
}

export type Health = { service: string; ok: boolean; detail: string };

/** Pure: one line per service: its state, its address and the last health result. */
export function statusText(states: ServiceState[], services: Address[], health: Health[], internal = false): string {
  const names = [...new Set([...states.map((s) => s.service), ...services.map((s) => s.name)])];
  return names
    .map((name) => {
      const state = states.find((s) => s.service === name);
      const at = services.find((s) => s.name === name);
      const h = health.find((x) => x.service === name);
      return `${name}: ${state ? `${state.state}${state.health ? ` (${state.health})` : ""}` : "not running"}${at ? `  ${serviceUrl(at, internal)}` : ""}${h ? `  health: ${h.ok ? "ok" : "failing"} (${h.detail})` : ""}`;
    })
    .join("\n");
}

/** Pure: the services that did not come up: not running, unhealthy or failing their health check; all, if none stands out. */
export function failing(states: ServiceState[], health: Health[], all: string[]): string[] {
  const bad = [...states.filter((s) => s.state !== "running" || s.health === "unhealthy" || s.health === "starting").map((s) => s.service), ...health.filter((h) => !h.ok).map((h) => h.service)];
  return bad.length ? [...new Set(bad)] : all;
}

/** Pure: the section of a stage's first prompt about the running system. */
export function stackSection(services: Address[], internal: boolean): string {
  const lines = services.map((s) => `- \`${s.name}\` (${s.kind}): ${serviceUrl(s, internal)}`);
  return `## Running system\n\nThe system runs locally for this stage, built from the code as it was when the stage started.\n\n${lines.join("\n") || "No service is reachable by address."}\n\nTools: ${stackToolNames().join(", ")}. After a change, stack__restart with \`rebuild\` runs your new code.`;
}

/** Pure: what the agent is told when a smoke command fails: its output and each service's last lines. */
export function smokeFeedback(failed: { command: string; code: number | null; output: string }, logs: { service: string; text: string }[]): string {
  return [
    `smoke command \`${failed.command}\` failed (exit ${failed.code ?? "none"}):`,
    cutText(lastLines(failed.output, 100), 8 * 1024),
    ...logs.map((l) => `--- logs of ${l.service} (last ${SMOKE_LOG_LINES} lines) ---\n${lastLines(l.text, SMOKE_LOG_LINES).slice(-4096)}`),
  ].join("\n");
}
