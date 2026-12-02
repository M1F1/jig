// The compose backend (docs/specs/stacks.md): builds, up, status, logs, down and exec, and the host's
// end of the stack__* tools. jig never pulls or builds anything of its own: builds are the project's
// commands, compose runs with `--pull never --no-build`. The rules are in stack-plan.ts.
//
// An up's files (the compose file jig runs and its state) are in `$JIG_HOME/stacks/<compose project>/`,
// outside every stage directory, so that an agent cannot change what the host runs.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { type StackDef, parseStack, seconds, stackPaths } from "../context/stack.ts";
import { readProject } from "../context/workspace-run.ts";
import { addArgs, which } from "@jig/contracts/util.ts";
import {
  ERROR_LOG_LINES, type Health, type ServiceState, type StackCall, addresses, buildNeeded, buildTag, composeProjectName, cutText, failing, fillPlaceholders,
  httpAnswer, lastLines, missingImage, parseCall, parsePs, pinPorts, rewriteCompose, statusText, withImages,
} from "./stack-plan.ts";

type Run = { code: number | null; out: string; stdout: string };
const MAX_OUTPUT = 4 * 1024 * 1024;

/** Edge: run a command without blocking the kernel; `out` is stdout and stderr as they came. */
function sh(cmd: string, args: string[], o: { cwd?: string; timeout_ms?: number; env?: Record<string, string | undefined> } = {}): Promise<Run> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    let stdout = "";
    const keep = (s: string, more: string) => (s + more).slice(-MAX_OUTPUT);
    child.stdout.on("data", (d) => {
      out = keep(out, String(d));
      stdout = keep(stdout, String(d));
    });
    child.stderr.on("data", (d) => (out = keep(out, String(d))));
    // the whole group: a build command's children go with it
    const timer = setTimeout(() => {
      out += `\ntimed out after ${(o.timeout_ms ?? 0) / 1000} s`;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, o.timeout_ms ?? 600_000);
    const end = (code: number | null) => {
      clearTimeout(timer);
      done({ code, out, stdout });
    };
    child.on("error", (e) => {
      out += e.message;
      end(null);
    });
    child.on("close", end);
  });
}

export type StackState = {
  id: string;
  project: string;
  stack: string;
  name: string; // the compose project
  dir: string; // this up's own directory
  by: "hand" | "flow";
  pid: number; // the jig process that made it
  kept: boolean;
  def: StackDef;
  projectDirectory: string; // what relative paths of the compose file start from
  workspace: string;
  repos: Record<string, string>; // repo id → the directory this up reads it from
  stageRepo?: string;
  worktree?: string;
  linked: string[];
  network?: string; // for a containerised agent
  doc: Record<string, unknown>; // the compose file as jig runs it
  original: Record<string, string>; // service → the image compose.yaml names
  mounts: string[]; // services that mount the stage's worktree
  tree?: string; // of the worktree, when the mounting services last started
  ports: Record<string, number>;
  error?: string; // why the last refresh failed
};

const composeFileOf = (s: Pick<StackState, "dir">) => join(s.dir, "compose.yaml");
const stateFileOf = (s: Pick<StackState, "dir">) => join(s.dir, "state.json");
const stacksRoot = (home: string) => join(home, "stacks");

/** Edge: the state and the compose file appear whole. */
function save(s: StackState) {
  mkdirSync(s.dir, { recursive: true });
  const put = (file: string, text: string) => {
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
  };
  put(composeFileOf(s), stringify(s.doc, { lineWidth: 0 }));
  put(stateFileOf(s), JSON.stringify(s, null, 2));
}

export const readState = (file: string): StackState => JSON.parse(readFileSync(file, "utf8")) as StackState;
export const stateFile = stateFileOf;

const compose = (s: StackState, args: string[], timeout_ms = 120_000) =>
  sh("docker", ["compose", "-p", s.name, "--project-directory", s.projectDirectory, "-f", composeFileOf(s), ...args], { timeout_ms });

const imageIsLocal = (image: string) => spawnSync("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 20_000 }).status === 0;

const gitDirOf = (path: string): string | undefined => {
  const r = spawnSync("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
  return r.status === 0 ? realpathSync(r.stdout.trim()) : undefined;
};

/** Edge: the tree of a directory as it is now, made with an index of its own; its own index stays untouched. */
function treeOf(dir: string, index: string, linked: string[]): string {
  const run = (args: string[]) => spawnSync("git", args, { cwd: dir, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: "utf8", maxBuffer: 1 << 28 });
  rmSync(index, { force: true });
  const done = [["read-tree", "HEAD"], addArgs(linked)].every((args) => run(args).status === 0);
  const tree = done ? run(["write-tree"]) : undefined;
  rmSync(index, { force: true });
  if (tree?.status !== 0) throw new Error(`could not read the tree of ${dir}`);
  return tree.stdout.trim();
}

export type LoadedStack = { def: StackDef; composeText: string; composeDir: string; workspace: string; repos: Record<string, string>; project: string; stack: string };

/** Edge: a stack's files and its project's repos; `repos` may point a repo at a stage's worktree. */
export function loadStack(home: string, ref: string, replace: (id: string, path: string) => string = (_, p) => p): LoadedStack {
  const p = stackPaths(home, ref);
  if (!existsSync(p.def)) throw new Error(`no stack ${ref}: ${p.def} does not exist (jig context stack init ${p.project} --name ${p.stack})`);
  const project = readProject(p.workspace);
  const repos = Object.fromEntries(project.repos.map((r) => [r.id, replace(r.id, r.path)]));
  const r = parseStack(readFileSync(p.def, "utf8"), Object.keys(repos));
  if (!r.def) throw new Error(`${p.def}: ${r.problems.join("; ")}`);
  const file = r.def.compose ? join(repos[r.def.compose.repo], r.def.compose.path) : p.compose;
  if (!existsSync(file)) throw new Error(`stack ${ref}: ${file} does not exist`);
  return { def: r.def, composeText: readFileSync(file, "utf8"), composeDir: dirname(file), workspace: p.workspace, repos, project: p.project, stack: p.stack };
}

/** Edge: the images a stack takes as they are (not those it builds): what the lock records. */
export function stackImages(home: string, ref: string): string[] {
  const l = loadStack(home, ref);
  const r = rewriteCompose(parse(fillPlaceholders(l.composeText, l).text, { merge: true }), { def: l.def, readOnly: [] });
  const built = new Set(l.def.builds.map((b) => b.image));
  return [...new Set(Object.values(r.images))].filter((i) => !built.has(i) && !i.includes("${")).sort();
}

const need = (ok: boolean, why: string) => {
  if (!ok) throw new Error(why);
};

/** Edge: whether docker and compose answer; jig installs neither. */
export function dockerProblem(): string | undefined {
  if (!which("docker")) return "docker not found (install Docker Desktop or Docker Engine)";
  if (spawnSync("docker", ["info"], { stdio: "ignore", timeout: 20_000 }).status !== 0) return "docker info did not answer (start the daemon)";
  return spawnSync("docker", ["compose", "version"], { stdio: "ignore", timeout: 20_000 }).status === 0 ? undefined : "docker compose not found (install the Compose plugin)";
}

/** Edge: run the build whose image `image` is, unless one was made of this tree; the tag compose runs. */
async function build(s: StackState, image: string): Promise<string> {
  const b = s.def.builds.find((x) => x.image === image)!;
  const dir = s.repos[b.repo];
  const tag = buildTag(b.image, treeOf(dir, join(s.dir, "tree.index"), b.repo === s.stageRepo ? s.linked : []), b.command);
  if (!buildNeeded(tag, imageIsLocal)) return tag;
  const r = await sh("sh", ["-c", b.command], { cwd: dir, timeout_ms: 30 * 60_000 });
  need(r.code === 0, `build \`${b.command}\` (repo ${b.repo}) failed:\n${lastLines(r.out, ERROR_LOG_LINES)}`);
  need(imageIsLocal(b.image), missingImage(b.image, s.def.builds));
  need((await sh("docker", ["tag", b.image, tag])).code === 0, `docker tag ${b.image} ${tag} failed`);
  return tag;
}

/** Edge: the compose file with the images of the builds that `services` run, built as needed. */
async function built(s: StackState, services: string[]): Promise<Record<string, string>> {
  const wanted = new Set(s.def.builds.map((b) => b.image));
  const images = [...new Set(services.flatMap((n) => (wanted.has(s.original[n]) ? [s.original[n]] : [])))];
  const tags = await images.reduce<Promise<Record<string, string>>>(async (acc, image) => ({ ...(await acc), [image]: await build(s, image) }), Promise.resolve({}));
  return Object.fromEntries(services.flatMap((n) => (tags[s.original[n]] ? [[n, tags[s.original[n]]]] : [])));
}

const states = async (s: StackState): Promise<ServiceState[]> => parsePs((await compose(s, ["ps", "-a", "--format", "json"])).stdout);

async function publishedPorts(s: StackState): Promise<Record<string, number>> {
  const entries = await Promise.all(
    Object.entries(s.def.services).map(async ([name, svc]) => {
      const r = await compose(s, ["port", name, String(svc.port)]);
      const port = Number(/:(\d+)\s*$/.exec(r.stdout.trim())?.[1]);
      return r.code === 0 && port ? [[name, port] as const] : [];
    }),
  );
  return Object.fromEntries(entries.flat());
}

/** Edge: one health probe of each service that has one: an HTTP path, or a postgres connection. */
export async function health(s: StackState, only?: string[]): Promise<Health[]> {
  const checked = Object.entries(s.def.services).filter(([name, v]) => (!only || only.includes(name)) && (v.kind === "postgres" || v.health !== undefined));
  return Promise.all(
    checked.map(async ([service, v]) => {
      if (v.kind === "postgres") {
        const r = await compose(s, ["exec", "-T", service, "pg_isready", "-h", "127.0.0.1", "-U", v.user ?? "postgres", "-d", v.database ?? "postgres"], 20_000);
        return { service, ok: r.code === 0, detail: r.out.trim().split("\n").pop() ?? "" };
      }
      try {
        const r = await fetch(`http://127.0.0.1:${s.ports[service]}${v.health}`, { signal: AbortSignal.timeout(5000), redirect: "manual" });
        return { service, ok: r.status < 400, detail: `${v.health} → ${r.status}` };
      } catch (e) {
        return { service, ok: false, detail: `${v.health}: ${(e as Error).message}` };
      }
    }),
  );
}

/** Edge: wait until every health check passes, or the deadline. */
async function ready(s: StackState, deadline: number, only?: string[]): Promise<void> {
  for (;;) {
    const bad = (await health(s, only)).filter((h) => !h.ok);
    if (!bad.length) return;
    need(Date.now() < deadline, `not ready in time: ${bad.map((h) => `${h.service} (${h.detail})`).join(", ")}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const upArgs = (wait: number) => ["up", "-d", "--pull", "never", "--no-build", "--wait", "--wait-timeout", String(wait)];

/** Edge: recreate services from the compose file, and wait for them. */
async function recreate(s: StackState, services: string[]): Promise<void> {
  const wait = seconds(s.def.up_timeout);
  const deadline = Date.now() + wait * 1000;
  save(s);
  const r = await compose(s, [...upArgs(wait), "--no-deps", "--force-recreate", ...services], (wait + 60) * 1000);
  need(r.code === 0, `${services.join(", ")} did not come up:\n${lastLines(r.out, 20)}\n${await logsOf(s, services, ERROR_LOG_LINES)}`);
  s.ports = await publishedPorts(s);
  save(s);
  await ready(s, deadline, services);
}

export type UpOptions = {
  home: string;
  ref: string;
  by: "hand" | "flow";
  worktree?: string; // a stage's worktree: it stands in for the repo it is a copy of
  source?: string; // the repo the worktree was made from (a benchmark's snapshot: its origin)
  linked?: string[];
  agentNetwork?: "internal" | "open"; // a containerised agent: the network jig makes for it
  keepOnFail?: boolean;
};

export type UpResult = { ok: true; state: StackState; ms: number } | { ok: false; error: string; logs: string; ms: number; state?: StackState };

/** Edge: build what needs building and bring the stack up as a compose project of its own. */
export async function upStack(o: UpOptions): Promise<UpResult> {
  const t0 = Date.now();
  let state: StackState | undefined;
  try {
    const problem = dockerProblem();
    need(!problem, problem ?? "");
    const common = o.source ? gitDirOf(o.source) : undefined;
    let stageRepo: string | undefined;
    const l = loadStack(o.home, o.ref, (id, path) => {
      if (!o.worktree || !common || gitDirOf(path) !== common) return path;
      stageRepo = id;
      return o.worktree;
    });
    const filled = fillPlaceholders(l.composeText, l);
    need(!filled.problems.length, filled.problems.join("; "));
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const name = composeProjectName(l.project, l.stack, id);
    const network = o.agentNetwork ? `${name}-agent` : undefined;
    const rewritten = rewriteCompose(parse(filled.text, { merge: true }), {
      def: l.def,
      readOnly: Object.entries(l.repos).filter(([repo]) => repo !== stageRepo).map(([, path]) => path),
      worktree: stageRepo ? o.worktree : undefined,
      network: network ? { name: network } : undefined,
    });
    need(!rewritten.problems.length, rewritten.problems.join("; "));
    state = {
      id, project: l.project, stack: l.stack, name, dir: join(stacksRoot(o.home), name), by: o.by, pid: process.pid, kept: o.by === "hand",
      def: l.def, projectDirectory: l.composeDir, workspace: l.workspace, repos: l.repos, ...(stageRepo ? { stageRepo, worktree: o.worktree } : {}), linked: o.linked ?? [],
      ...(network ? { network } : {}), doc: rewritten.doc, original: rewritten.images, mounts: rewritten.mounts, ports: {},
    };
    save(state);
    const services = Object.keys(rewritten.images);
    state.doc = withImages(state.doc, await built(state, services));
    const missing = services
      .map((n) => String((state!.doc.services as Record<string, { image: string }>)[n].image))
      .filter((i) => !i.includes("${") && !imageIsLocal(i));
    need(!missing.length, [...new Set(missing)].map((i) => missingImage(i, l.def.builds)).join("; "));
    if (state.worktree) state.tree = treeOf(state.worktree, join(state.dir, "tree.index"), state.linked);
    save(state);
    if (network) {
      const made = await sh("docker", ["network", "create", ...(o.agentNetwork === "internal" ? ["--internal"] : []), network]);
      need(made.code === 0, `docker network create failed: ${made.out.trim()}`);
    }
    const wait = seconds(l.def.up_timeout);
    const deadline = Date.now() + wait * 1000;
    const up = await compose(state, upArgs(wait), (wait + 60) * 1000);
    state.ports = await publishedPorts(state);
    // fixed from here on: a recreated service keeps its address
    state.doc = pinPorts(state.doc, state.def, state.ports);
    save(state);
    need(up.code === 0, `docker compose up failed:\n${lastLines(up.out, 20)}`);
    const silent = Object.keys(l.def.services).filter((n) => state!.ports[n] === undefined);
    need(!silent.length, `no published port for ${silent.join(", ")}`);
    await ready(state, deadline);
    return { ok: true, state, ms: Date.now() - t0 };
  } catch (e) {
    let logs = "";
    if (state && existsSync(composeFileOf(state))) {
      const now = await states(state);
      const bad = failing(now, now.length ? await health(state) : [], Object.keys(state.original));
      logs = now.length ? await logsOf(state, bad, ERROR_LOG_LINES) : "";
      if (!o.keepOnFail) await downStack(state);
    }
    return { ok: false, error: (e as Error).message, logs, ms: Date.now() - t0, ...(state && o.keepOnFail ? { state } : {}) };
  }
}

/** Edge: remove the containers, networks and volumes of an up. */
export async function downStack(s: StackState): Promise<{ ok: boolean; ms: number; error?: string }> {
  const t0 = Date.now();
  const r = existsSync(composeFileOf(s)) ? await compose(s, ["down", "-v", "--remove-orphans", "--timeout", "5"], 180_000) : undefined;
  if (s.network) await sh("docker", ["network", "rm", s.network]);
  if (r && r.code !== 0) return { ok: false, ms: Date.now() - t0, error: lastLines(r.out, 10) };
  rmSync(s.dir, { recursive: true, force: true });
  return { ok: true, ms: Date.now() - t0 };
}

export async function logsOf(s: StackState, services: string[], tail: number, since?: string): Promise<string> {
  const r = await compose(s, ["logs", "--no-color", "--tail", String(tail), ...(since ? ["--since", since] : []), ...services]);
  return r.out.trimEnd();
}

/** Edge: the ups of a stack on this machine, the oldest first. */
export function listUps(home: string, ref: string): StackState[] {
  const { project, stack } = stackPaths(home, ref);
  const root = stacksRoot(home);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .flatMap((d) => {
      const file = join(root, d, "state.json");
      return existsSync(file) ? [readState(file)] : [];
    })
    .filter((s) => s.project === project && s.stack === stack)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Edge: whether an up still belongs to a run that is going on. */
export function heldByRun(s: StackState): boolean {
  if (s.by !== "flow" || s.kept) return false;
  try {
    process.kill(s.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export const keepStack = (s: StackState) => {
  s.kept = true;
  save(s);
};

export const statusOf = async (s: StackState, internal = false) => statusText(await states(s), addresses(s.def, s.ports), await health(s), internal);

/**
 * Edge: before a gate looks at the running system, make it run the stage's code: rebuild what changed and
 * recreate the services that run it or mount the worktree. A failure stays in the state for the gate.
 */
export async function refreshStack(file: string): Promise<void> {
  const s = readState(file);
  delete s.error;
  try {
    const images = await built(s, Object.keys(s.original));
    const current = s.doc.services as Record<string, { image: string }>;
    const rebuilt = Object.keys(images).filter((n) => current[n].image !== images[n]);
    const tree = s.worktree && s.mounts.length ? treeOf(s.worktree, join(s.dir, "tree.index"), s.linked) : undefined;
    const changed = [...new Set([...rebuilt, ...(tree !== undefined && tree !== s.tree ? s.mounts : [])])];
    if (!changed.length) return save(s);
    s.doc = withImages(s.doc, images);
    await recreate(s, changed);
    if (tree !== undefined) s.tree = tree;
  } catch (e) {
    s.error = (e as Error).message;
  }
  save(s);
}

/** Edge: do what a stack__* tool asks, on this up only. */
async function perform(s: StackState, call: StackCall, internal: boolean): Promise<{ ok: boolean; text: string }> {
  switch (call.tool) {
    case "status":
      return { ok: true, text: await statusOf(s, internal) };
    case "logs":
      return { ok: true, text: cutText((await logsOf(s, [call.service], call.tail, call.since)) || "no logs") };
    case "http": {
      const r = await fetch(`http://127.0.0.1:${s.ports[call.service]}${call.path}`, { method: call.method, headers: call.headers, body: call.body, redirect: "manual", signal: AbortSignal.timeout(30_000) });
      return { ok: true, text: httpAnswer(r.status, [...r.headers], await r.text()) };
    }
    case "sql": {
      const v = s.def.services[call.service];
      const r = await compose(s, ["exec", "-T", call.service, "psql", "-v", "ON_ERROR_STOP=1", "-U", v.user ?? "postgres", "-d", v.database ?? "postgres", "-c", call.query]);
      return { ok: r.code === 0, text: cutText(r.out.trim() || "done") };
    }
    case "restart": {
      const image = s.original[call.service];
      if (call.rebuild && !s.def.builds.some((b) => b.image === image)) return { ok: false, text: `${call.service} has no build in stack.yaml: restart it without rebuild` };
      if (call.rebuild) s.doc = withImages(s.doc, await built(s, [call.service]));
      await recreate(s, [call.service]);
      return { ok: true, text: `${call.service} restarted${call.rebuild ? " from a build of the current code" : ""}` };
    }
  }
}

export async function answerStack(file: string, tool: string, args: unknown, internal = false): Promise<{ ok: boolean; text: string }> {
  try {
    const s = readState(file);
    const r = parseCall(s.def, Object.keys(s.original), tool, args);
    return r.call ? await perform(s, r.call, internal) : { ok: false, text: `${r.problem}. Call the tool again.` };
  } catch (e) {
    return { ok: false, text: (e as Error).message };
  }
}

/**
 * Edge: the host's end of the stack__* tools. The proxy, which may run in a container without docker,
 * writes `<id>.req` into `dir`; the answer appears as `<id>.res`. The directory is the agent's to
 * write: a request is only read from a plain file, an answer only replaces a name.
 */
export function serveStack(dir: string, file: string, internal: boolean): () => void {
  mkdirSync(dir, { recursive: true });
  // what an earlier visit left is nobody's question any more
  readdirSync(dir).forEach((f) => rmSync(join(dir, f), { recursive: true, force: true }));
  let queue: Promise<void> = Promise.resolve(); // one at a time: a restart changes the state
  const seen = new Set<string>();
  const answer = async (name: string) => {
    const req = join(dir, name);
    if (!lstatSync(dir).isDirectory() || !lstatSync(req).isFile()) return;
    const { tool, args } = JSON.parse(readFileSync(req, "utf8")) as { tool: string; args: unknown };
    const out = await answerStack(file, String(tool), args, internal);
    const res = req.replace(/\.req$/, ".res");
    const tmp = `${res}.${Math.random().toString(36).slice(2)}`;
    writeFileSync(tmp, JSON.stringify(out), { flag: "wx" });
    renameSync(tmp, res);
  };
  const timer = setInterval(() => {
    if (!existsSync(dir)) return;
    readdirSync(dir).filter((f) => f.endsWith(".req") && !seen.has(f)).forEach((f) => {
      seen.add(f);
      queue = queue.then(() => answer(f)).catch(() => {});
    });
  }, 50);
  return () => clearInterval(timer);
}
