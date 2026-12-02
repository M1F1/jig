// A draft of a stack from the scan (docs/specs/stacks.md, section 2): compose.yaml and stack.yaml from the
// repos' compose files, Dockerfiles, CI service containers and smoke commands. Pure: the kernel
// passes the files in. What cannot be told is a TODO for a person.
import { posix } from "node:path";
import { parse, stringify } from "yaml";
import { type Command, at } from "./commands.ts";
import type { StackDef } from "./stack.ts";

export type DetectRepo = { id: string; files: string[]; read: (path: string) => string | undefined; commands: Command[] };
export type Draft = { compose: string; stack: string; found: string[]; guessed: string[]; todo: string[] };

type Obj = Record<string, unknown>;
type Svc = Obj & { image?: string; environment?: Record<string, string>; ports?: string[]; volumes?: unknown[]; healthcheck?: Obj };
type Build = StackDef["builds"][number];

const SECRET = /TOKEN|SECRET|PASSWORD|KEY/i;
const COMPOSE_FILE = /^(deploy\/|docker\/)?(docker-)?compose\.ya?ml$/;
const DOCKERFILE = /(^|\/)(Dockerfile(\.[\w-]+)?|[\w-]+\.Dockerfile)$/;
const SMOKE_NAMES = ["smoke", "e2e-smoke"];
const SMOKE_SCRIPT = /^deploy\/(.*\/)?smoke(\.(sh|bash|py|ts|js))?$/;

const obj = (x: unknown): Obj => (x && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : {});
const yamlOf = (text: string): Obj => {
  try {
    return obj(parse(text, { merge: true }));
  } catch {
    return {};
  }
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "") || "service";

/** Pure: environment values, with those that look like secrets (by name) as `${NAME}` references. */
export function envRefs(env: unknown): Record<string, string> {
  const pairs: [string, string][] = Array.isArray(env)
    ? env.map((e) => {
        const [k, ...v] = String(e).split("=");
        return [k, v.length ? v.join("=") : `\${${k}}`];
      })
    : Object.entries(obj(env)).map(([k, v]) => [k, v === null || v === undefined ? `\${${k}}` : String(v)]);
  return Object.fromEntries(pairs.map(([k, v]) => [k, SECRET.test(k) || /\$\{\{\s*secrets\./.test(v) ? `\${${k}}` : v]));
}

const containerPort = (p: unknown): number | undefined => {
  const target = typeof p === "object" && p !== null ? String((p as Obj).target) : String(p);
  const m = /(\d+)(\/\w+)?$/.exec(target);
  return m ? Number(m[1]) : undefined;
};

/** Pure: the first port a Dockerfile exposes and the path its HEALTHCHECK asks. */
export function dockerfileFacts(text: string): { port?: number; health?: string } {
  const joined = text.replace(/\\\n/g, " ");
  const port = /^\s*EXPOSE\s+(\d+)/im.exec(joined)?.[1];
  const check = /^\s*HEALTHCHECK\b.*$/im.exec(joined)?.[0];
  return { ...(port ? { port: Number(port) } : {}), ...healthPath(check) };
}

const healthPath = (text: string | undefined): { health?: string } => {
  const path = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(\/[\w./-]*)/.exec(text ?? "")?.[1];
  return path ? { health: path } : {};
};

/** Pure: `docker build` calls in a line: the tag after -t and the Dockerfile after -f. */
function dockerBuild(line: string): { tag?: string; file?: string } | undefined {
  if (!/\bdocker\s+(buildx\s+)?build\b/.test(line)) return undefined;
  // a CI expression (`${{ ... }}`) holds spaces and is still one tag
  const tag = /(?:^|\s)(?:-t|--tag)[ =]+("[^"]*"|'[^']*'|(?:\$\{\{[^}]*\}\}|\S)+)/.exec(line)?.[1]?.replace(/^["']|["']$/g, "");
  const file = /(?:^|\s)(?:-f|--file)[ =]+(\S+)/.exec(line)?.[1]?.replace(/^\.\//, "");
  return { tag, file };
}

type Recipe = { image: string; command: string; file: string; from: string };

/** Pure: how a repo's Makefile and CI build its images. */
export function buildRecipes(repo: DetectRepo): Recipe[] {
  const fallback = `${slug(repo.id)}:jig`;
  const makefile = ["Makefile", "makefile", "GNUmakefile"].find((f) => repo.files.includes(f));
  const lines = ((makefile && repo.read(makefile)) || "").replace(/\\\n\s*/g, " ").split("\n");
  const make = lines.reduce<{ target?: string; found: Recipe[] }>(
    (a, line) => {
      const target = /^([A-Za-z0-9][\w./-]*)\s*:(?![=:])/.exec(line)?.[1];
      if (target) return { ...a, target };
      const b = line.startsWith("\t") && a.target ? dockerBuild(line) : undefined;
      if (!b?.tag) return a;
      const variable = /^\$[({](\w+)[)}]$/.exec(b.tag)?.[1];
      if (!variable && b.tag.includes("$")) return a;
      const image = variable ? fallback : b.tag;
      const command = `make ${a.target}${variable ? ` ${variable}=${image}` : ""}`;
      return { ...a, found: [...a.found, { image, command, file: b.file ?? "Dockerfile", from: makefile! }] };
    },
    { found: [] },
  ).found;
  const ci = repo.commands
    .filter((c) => c.found.startsWith(".github/") || c.found === ".gitlab-ci.yml")
    .flatMap((c) => ciRecipe(c.run, c.found, fallback));
  // the scan keeps only the CI lines it can classify: read the workflows' steps too
  const steps = repo.files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).flatMap((f) =>
    Object.values(obj(at(yamlOf(repo.read(f) ?? ""), "jobs"))).flatMap((job) =>
      (Array.isArray(obj(job).steps) ? (obj(job).steps as unknown[]) : []).flatMap((s) =>
        String(obj(s).run ?? "").replace(/\\\n\s*/g, " ").split("\n").flatMap((l) => ciRecipe(l.trim(), f, fallback)),
      ),
    ),
  );
  return [...make, ...ci, ...steps];
}

function ciRecipe(line: string, from: string, fallback: string): Recipe[] {
  const b = dockerBuild(line);
  if (!b?.tag) return [];
  const image = b.tag.includes("$") ? fallback : b.tag;
  return [{ image, command: line.replace(b.tag, image), file: b.file ?? "Dockerfile", from }];
}

type Found = { compose: Record<string, Svc>; services: StackDef["services"]; builds: Build[]; found: string[]; guessed: string[]; todo: string[] };
const empty = (): Found => ({ compose: {}, services: {}, builds: [], found: [], guessed: [], todo: [] });

const unique = (name: string, repo: string, taken: Record<string, unknown>) => {
  const free = (n: number): string => {
    const id = n === 0 ? name : n === 1 ? `${slug(repo)}-${name}` : `${slug(repo)}-${name}-${n}`;
    return id in taken ? free(n + 1) : id;
  };
  return free(0);
};

/** Pure: what stack.yaml says about a service, as far as its image, environment and port tell. */
function describeService(out: Found, name: string, svc: Svc, port: number | undefined, health: string | undefined): Found {
  const env = svc.environment ?? {};
  Object.entries(env).filter(([, v]) => /^\$\{\w+\}$/.test(v)).forEach(([k]) => out.todo.push(`${name}: set ${k} in the environment (a secret: jig writes only the reference)`));
  if (/(^|\/)postgres(:|@|$)/.test(svc.image ?? "")) {
    const user = env.POSTGRES_USER && !env.POSTGRES_USER.includes("$") ? env.POSTGRES_USER : "postgres";
    const database = env.POSTGRES_DB && !env.POSTGRES_DB.includes("$") ? env.POSTGRES_DB : user;
    return { ...out, services: { ...out.services, [name]: { port: port ?? 5432, kind: "postgres", user, database } } };
  }
  if (port === undefined) {
    out.todo.push(`${name}: which port does it listen on? Add it to services in stack.yaml`);
    return out;
  }
  out.guessed.push(`${name}: an http service on port ${port}${health ? `, health ${health}` : " (no health path found)"}`);
  return { ...out, services: { ...out.services, [name]: { port, kind: "http", ...(health ? { health } : {}) } } };
}

/** Pure: a path of a compose file, relative to it, as a path under the repo's placeholder. */
const placed = (repo: string, dir: string, path: string) => (path.startsWith(".") ? posix.join(`{worktree:${repo}}`, dir, path) : path);

function composeBase(out: Found, repo: DetectRepo, file: string, recipes: Recipe[], covered: Set<string>): Found {
  const dir = posix.dirname(file);
  const doc = yamlOf(repo.read(file) ?? "");
  out.found.push(`${repo.id}: compose file ${file}`);
  return Object.entries(obj(doc.services)).reduce((acc, [raw, value]) => {
    const name = unique(slug(raw), repo.id, acc.compose);
    const { build, container_name: _c, extends: _e, ...rest } = obj(value) as Svc;
    const svc: Svc = { ...rest };
    if (rest.environment !== undefined) svc.environment = envRefs(rest.environment);
    if (Array.isArray(rest.volumes))
      svc.volumes = rest.volumes.map((v) => (typeof v === "string" ? placed(repo.id, dir, v) : typeof obj(v).source === "string" ? { ...obj(v), source: placed(repo.id, dir, obj(v).source as string) } : v));
    delete svc.env_file;
    if (rest.env_file !== undefined) acc.todo.push(`${name}: its env_file was left out: add what it needs under environment`);
    let dockerfile: string | undefined;
    if (build !== undefined) {
      const context = posix.join(dir, typeof build === "string" ? build : String(obj(build).context ?? "."));
      dockerfile = posix.join(context, String(obj(build).dockerfile ?? "Dockerfile"));
      covered.add(dockerfile);
      const recipe = recipes.find((r) => r.file === dockerfile);
      svc.image = recipe?.image ?? (typeof rest.image === "string" ? rest.image : `${slug(repo.id)}-${name}:jig`);
      if (recipe) acc.builds.push({ repo: repo.id, image: recipe.image, command: recipe.command });
      else acc.todo.push(`${name}: no command that builds ${svc.image} was found: add it to builds in stack.yaml`);
    }
    acc.compose[name] = svc;
    const facts = dockerfile === undefined ? {} : dockerfileFacts(repo.read(dockerfile) ?? "");
    const port = (Array.isArray(svc.ports) ? containerPort(svc.ports[0]) : undefined) ?? facts.port;
    const health = healthPath(JSON.stringify(svc.healthcheck ?? {})).health ?? facts.health;
    return describeService(acc, name, svc, port, health);
  }, out);
}

function dockerfiles(out: Found, repo: DetectRepo, recipes: Recipe[], covered: Set<string>): Found {
  return repo.files.filter((f) => DOCKERFILE.test(f) && !covered.has(f) && !f.includes("node_modules/")).sort().reduce((acc, file) => {
    const dir = posix.dirname(file);
    const suffix = /Dockerfile\.([\w-]+)$/.exec(file)?.[1] ?? /([\w-]+)\.Dockerfile$/.exec(file)?.[1];
    const name = unique(slug(suffix ?? (dir === "." ? repo.id : posix.basename(dir))), repo.id, acc.compose);
    const recipe = recipes.find((r) => r.file === file);
    const image = recipe?.image ?? `${name}:jig`;
    const facts = dockerfileFacts(repo.read(file) ?? "");
    acc.found.push(`${repo.id}: ${file} → service ${name}, image ${image}${recipe ? ` (built by \`${recipe.command}\`, from ${recipe.from})` : ""}`);
    if (recipe) acc.builds.push({ repo: repo.id, image, command: recipe.command });
    else acc.todo.push(`${name}: no command that builds an image from ${file} was found: add it to builds in stack.yaml`);
    const svc: Svc = { image };
    acc.compose[name] = svc;
    return describeService(acc, name, svc, facts.port, facts.health);
  }, out);
}

/** Pure: the `services:` of a repo's GitHub workflows: the dependencies CI starts. */
function ciServices(out: Found, repo: DetectRepo): Found {
  const entries = repo.files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).sort().flatMap((file) =>
    Object.values(obj(yamlOf(repo.read(file) ?? "").jobs)).flatMap((job) => Object.entries(obj(obj(job).services)).map(([name, s]) => ({ file, name: slug(name), s: obj(s) }))),
  );
  return entries.reduce((acc, { file, name, s }) => {
    const image = typeof s.image === "string" ? s.image : undefined;
    if (!image || name in acc.compose) return acc;
    const health = /--health-cmd[ =]+("([^"]*)"|'([^']*)'|(\S+))/.exec(String(s.options ?? ""));
    const test = health?.[2] ?? health?.[3] ?? health?.[4];
    const environment = envRefs(s.env);
    const svc: Svc = { image, ...(Object.keys(environment).length ? { environment } : {}), ...(test ? { healthcheck: { test: ["CMD-SHELL", test], interval: "2s", retries: 30 } } : {}) };
    acc.compose[name] = svc;
    acc.found.push(`${repo.id}: CI service ${name} (${image}) in ${file}`);
    return describeService(acc, name, svc, Array.isArray(s.ports) ? containerPort(s.ports[0]) : undefined, healthPath(test).health);
  }, out);
}

/** Pure: the smoke commands of a repo: commands named so, else scripts named `smoke` in a deploy directory. */
export function smokeCommands(repo: DetectRepo): StackDef["smoke"] {
  const named = repo.commands.filter((c) => SMOKE_NAMES.includes(c.name)).map((c) => c.run);
  const scripts = repo.files
    .filter((f) => SMOKE_SCRIPT.test(f) && !named.some((n) => n.includes(f)))
    .map((f) => (f.endsWith(".py") ? `python3 ${f}` : /\.(ts|js)$/.test(f) ? `bun ${f}` : `sh ${f}`));
  return [...new Set(named.length ? named : scripts)].map((command) => ({ repo: repo.id, command }));
}

const header = (what: string, todo: string[]) => `${[`# ${what}: a draft by jig context stack init. Check it before use.`, ...todo.map((t) => `# TODO: ${t}`)].join("\n")}\n`;

/** Pure: the draft of a stack for the project's repos. */
export function detectStack(repos: DetectRepo[]): Draft {
  const covered = new Map(repos.map((r) => [r.id, new Set<string>()]));
  const recipes = new Map(repos.map((r) => [r.id, buildRecipes(r)]));
  // compose files first (they are the base), then Dockerfiles they do not cover, then what only CI starts
  const based = repos.reduce((out, repo) => {
    const file = repo.files.filter((f) => COMPOSE_FILE.test(f)).sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
    return file ? composeBase(out, repo, file, recipes.get(repo.id)!, covered.get(repo.id)!) : out;
  }, empty());
  const built = repos.reduce((out, repo) => dockerfiles(out, repo, recipes.get(repo.id)!, covered.get(repo.id)!), based);
  const all = repos.reduce(ciServices, built);
  const smoke = repos.flatMap(smokeCommands);
  smoke.forEach((s) => all.found.push(`${s.repo}: smoke command \`${s.command}\``));
  if (!smoke.length) all.todo.push("no smoke command was found: add one to smoke in stack.yaml");
  if (!Object.keys(all.compose).length) all.todo.push("no service was found: write the services of compose.yaml");
  const builds = [...new Map(all.builds.map((b) => [b.image, b])).values()];
  const todo = [...new Set(all.todo)];
  const def = { backend: "compose", services: all.services, builds, smoke, up_timeout: "120s" };
  return {
    compose: `${header("compose.yaml", todo)}${stringify({ services: all.compose }, { lineWidth: 0 })}`,
    stack: `${header("stack.yaml", todo)}${stringify(def, { lineWidth: 0 })}`,
    found: all.found,
    guessed: all.guessed,
    todo,
  };
}
