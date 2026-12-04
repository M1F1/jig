// What a file says about how data enters and leaves a repo (docs/specs/context-flows.md, section 1): entry
// points, sinks, settings that name another service, contracts and imports. Pattern based, over file text;
// what it is unsure of is marked `confidence: low`. Pure.
import { parse, parseAllDocuments } from "yaml";
import { type Driver, driverOfLine, driversOf, storeFileOf } from "./flows-drivers.ts";

export type Confidence = "low";
export type Entry = {
  kind: "entry"; entry: "http" | "cli" | "consumer" | "schedule"; name: string; framework: string;
  file: string; line: number; source: string; method?: string; path?: string; topic?: string; confidence?: Confidence;
};
export type Sink = {
  kind: "sink"; sink: "db" | "http" | "produce" | "file" | "process"; name: string; lib?: string;
  file: string; line: number; source: string; method?: string; path?: string; url?: string; setting?: string; topic?: string; verb?: string; confidence?: Confidence;
  driver?: Driver /* a db sink's; absent when unknown */; self?: true /* a call without a host: to the repo's own service */;
};
export type Setting = { name: string; kind: "url" | "dsn"; value?: string; file: string; line: number; source: string };
export type Contract = { file: string; kind: "jsonschema" | "openapi" | "protobuf" | "avro" | "graphql"; source: string; routes?: { method: string; path: string }[]; readers: string[] };
export type ServiceDecl = {
  origin: string; name: string; image?: string; kind?: "http" | "postgres" | "tcp"; build?: boolean; repo?: string;
  env: Record<string, string>; dependsOn: string[]; mounts: string[]; source: string;
};
export type FileFacts = { entries: Entry[]; sinks: Sink[]; settings: Setting[] };

export const isPython = (p: string) => p.endsWith(".py");
export const isJs = (p: string) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(p);
export const isCodePath = (p: string) => isPython(p) || isJs(p);
/** Pure: a test, fixture, build output or vendored file: it says nothing of how the system runs. */
export const isTestPath = (p: string) =>
  /(^|\/)(tests?|__tests__|specs?|e2e|fixtures?|node_modules|vendor|dist|build|examples?|docs?)\//i.test(p) || /(^|\/)(test_[^/]*\.py|[^/]*_test\.py|conftest\.py|[^/]*\.(test|spec)\.[cm]?[jt]sx?)$/.test(p);

const lineOf = (text: string, needle: string | RegExp): number => {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => (typeof needle === "string" ? l.includes(needle) : needle.test(l)));
  return i < 0 ? 1 : i + 1;
};

// ---------- arguments and targets ----------

/** Pure: the first argument of a call, from the text after its `(` (strings and brackets respected). */
export function firstArg(s: string): string {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) return s.slice(0, i).trim();
      depth--;
    } else if (c === "," && depth === 0) return s.slice(0, i).trim();
  }
  return s.trim();
}

type Part = { lit: string } | { expr: string };
const SETTING_NAME = /(_URL|_URI|_HOST|_DSN|_ENDPOINT|_URLS|_ADDR)$/i;
const URLISH = /^[a-z][a-z0-9+.-]*:\/\//i;
const DSN_SCHEMES = /^(postgres(ql)?|mysql|mariadb|mongodb(\+srv)?|redis|rediss|amqps?|kafka|sqlite|nats)(\+\w+)?:/i;

/** Pure: an expression → the parts of the string it builds (literals and what is not one). */
function partsOf(expr: string): Part[] {
  const e = expr.trim();
  const plus = splitTop(e, "+");
  if (plus.length > 1) return plus.flatMap(partsOf);
  const py = /^f(["'])([\s\S]*)\1$/.exec(e);
  const js = /^`([\s\S]*)`$/.exec(e);
  const plain = /^[rb]?(["'])([\s\S]*)\1$/.exec(e);
  const template = (inner: string, re: RegExp): Part[] =>
    inner.split(re).map((s, i): Part => (i % 2 ? { expr: s } : { lit: s })).filter((p) => !("lit" in p) || p.lit !== "");
  if (py) return template(py[2], /\{([^{}]*)\}/);
  if (js) return template(js[1], /\$\{([^{}]*)\}/);
  if (plain) return [{ lit: plain[2] }];
  const fmt = /^(["'])([\s\S]*)\1\s*\.format\(/.exec(e);
  if (fmt) return template(fmt[2], /\{([^{}]*)\}/);
  return [{ expr: e }];
}

function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === sep && depth === 0) {
      out.push(s.slice(from, i));
      from = i + 1;
    }
  }
  return [...out, s.slice(from)];
}

/** Pure: an expression that reads a setting → the setting's name. */
export function settingOf(expr: string): string | undefined {
  const e = expr.trim();
  const env =
    /^os\.(?:environ\.get|getenv)\(\s*["'](\w+)["']/.exec(e) ??
    /^os\.environ\[\s*["'](\w+)["']\s*\]/.exec(e) ??
    /^(?:process\.env|Bun\.env|import\.meta\.env)\.(\w+)/.exec(e) ??
    /^(?:process\.env|Bun\.env)\[\s*["'](\w+)["']\s*\]/.exec(e);
  if (env) return env[1];
  const attr = /^(?:self\.|settings\.|config\.|cfg\.|conf\.|options\.|opts\.|args\.)?(\w*(?:url|uri|host|endpoint|server)\w*)$/i.exec(e);
  return attr ? attr[1].toUpperCase() : undefined;
}

export type Target = { url?: string; path?: string; setting?: string; self?: true };

/** What a browser builds the page's own address from. */
const LOCATION = /(?<![\w.])(?:window\.location|document\.location|document\.baseURI|location\.(?:origin|protocol|host|hostname|port|href|pathname))\b/;

/** Pure: an expression built from the page's address → the repo's own service, with the path if a string holds one. */
function ownTarget(expr: string): Target {
  const path = [...expr.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)]
    .map((m) => m[2].replace(/^(?:\$\{[^{}]*\})+/, "").replace(/\$\{[^{}]*\}/g, "{}").split(/[?#]/)[0])
    .find((s) => /^\/?[\w{}.:-]*\/[\w{}./:-]*$/.test(s) && s.length > 1);
  return { self: true, ...(path ? { path: path.startsWith("/") ? path : `/${path}` } : {}) };
}

/** Pure: the address a call goes to: a literal URL, a path, a setting (with the path after it). `vars` are the file's assignments. */
export function targetOf(expr: string, vars: Map<string, string>): Target {
  const expanded = expr.replace(/(?<![\w.])[A-Za-z_]\w*/g, (name) => (LOCATION.test(vars.get(name) ?? "") ? vars.get(name)! : name));
  if (LOCATION.test(expanded)) return ownTarget(expanded);
  // a variable is replaced by what it was assigned, when that says more than its name: a string or a setting
  const resolve = (parts: Part[], depth: number): Part[] =>
    parts.flatMap((p): Part[] => {
      const value = "expr" in p && depth < 2 ? vars.get(p.expr.trim()) : undefined;
      if (value === undefined) return [p];
      const inner = partsOf(value);
      return inner.some((x) => "lit" in x) || settingOf(value) ? resolve(inner, depth + 1) : [p];
    });
  const parts = resolve(partsOf(expr), 0);
  const [first] = parts;
  if (!first) return {};
  const rest = parts.slice(1).map((p) => ("lit" in p ? p.lit : "{}")).join("");
  if ("expr" in first) {
    const setting = settingOf(first.expr);
    return setting ? { setting, ...(rest.startsWith("/") ? { path: rest.split(/[?#]/)[0] } : {}) } : {};
  }
  const text = parts.map((p) => ("lit" in p ? p.lit : "{}")).join("");
  if (URLISH.test(text)) {
    const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(text);
    return { url: `${m?.[1]}://${m?.[2]}`, ...(m?.[3] ? { path: m[3] } : {}) };
  }
  const path = text.split(/[?#]/)[0];
  if (path.startsWith("//")) {
    const m = /^\/\/([^/]+)(.*)$/.exec(path);
    return m ? { url: `https://${m[1]}`, ...(m[2] ? { path: m[2] } : {}) } : {};
  }
  if (path.startsWith("/")) return { path, self: true };
  return /^[\w.-]+\/[\w{}./:-]*$/.test(path) ? { path: `/${path}`, self: true } : {};
}

/** Pure: a URL or DSN with the password removed. */
export const redact = (v: string) => v.replace(/^([a-z][a-z0-9+.-]*:\/\/[^:/@\s]+):[^@/\s]*@/i, "$1:***@");

const kindOfSetting = (name: string, value?: string): "url" | "dsn" =>
  (value && DSN_SCHEMES.test(value)) || /(DSN|DATABASE|_DB_|REDIS|POSTGRES|MYSQL|MONGO)/i.test(name) ? "dsn" : "url";
const wanted = (name: string, value?: string) => SETTING_NAME.test(name) || (value !== undefined && URLISH.test(value)) || (value !== undefined && DSN_SCHEMES.test(value));

// ---------- per-language extraction ----------

const verbOf = (s: string) => /\b(INSERT|UPDATE|DELETE|SELECT)\b/i.exec(s)?.[1].toUpperCase();

type Lib = { lib: string; imports: RegExp; calls: RegExp[] };
const DB_PY: Lib[] = [
  { lib: "sqlalchemy", imports: /\b(sqlalchemy|sqlmodel)\b/, calls: [/\b\w*[sS]ession\.(?:execute|add|add_all|commit|query|merge|delete|scalars?|get)\(/, /\bengine\.(?:execute|connect|begin)\(/] },
  { lib: "psycopg", imports: /\bpsycopg2?\b/, calls: [/\b(?:cur|cursor|conn|connection)\.(?:execute|executemany|copy)\(/, /\bpsycopg2?\.connect\(/] },
  { lib: "sqlite3", imports: /\bsqlite3\b/, calls: [/\b(?:cur|cursor|conn|connection|db)\.(?:execute|executemany|executescript)\(/, /\bsqlite3\.connect\(/] },
  { lib: "duckdb", imports: /\bduckdb\b/, calls: [/\bduckdb\.(?:connect|sql|execute)\(/] },
  { lib: "asyncpg", imports: /\basyncpg\b/, calls: [/\b(?:conn|connection|pool)\.(?:execute|executemany|fetch|fetchrow|fetchval)\(/, /\basyncpg\.(?:connect|create_pool)\(/] },
];
const DB_JS: Lib[] = [
  { lib: "better-sqlite3", imports: /["'](?:better-sqlite3|bun:sqlite|node:sqlite)["']/, calls: [/\bnew (?:Database|DatabaseSync)\(/, /\b(?:db|database)\.(?:prepare|exec|run|query)\(/] },
  { lib: "prisma", imports: /\bprisma\b/i, calls: [/\bprisma\.\w+\.(?:create|createMany|update|updateMany|upsert|delete|deleteMany|findMany|findFirst|findUnique)\(/] },
  { lib: "drizzle", imports: /drizzle-orm/, calls: [/\b(?:db|tx)\.(?:insert|update|delete|select)\(/] },
  { lib: "pg", imports: /["']pg["']|postgres["']/, calls: [/\b(?:pool|client|db)\.query\(/] },
  { lib: "knex", imports: /\bknex\b/, calls: [/\bknex\(\s*["'`]\w+["'`]\s*\)/, /\b(?:knex|db)\.(?:select|insert|update|del|delete|raw|from)\(/] },
];
const SQL_STRING = /["'`]\s*(INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|SELECT\s[^"'`]*\sFROM)\b/i;

type Bus = { client: string; imports: RegExp; consume: RegExp[]; produce: RegExp[] };
const Q = String.raw`\(\s*(?:\{\s*)?(?:topics?|queue|subject|stream|routing_key|QueueUrl)?\s*[:=]?\s*\[?\s*["'\`]([^"'\`]+)["'\`]`;
const BUSES: Bus[] = [
  { client: "kafka", imports: /\b(kafkajs|kafka|confluent_kafka|aiokafka)\b/i, consume: [/\bKafkaConsumer\(\s*["']([^"']+)/, new RegExp(String.raw`\.subscribe${Q}`)], produce: [new RegExp(String.raw`\.send${Q}`), new RegExp(String.raw`\.produce${Q}`)] },
  { client: "rabbitmq", imports: /\b(pika|amqplib|aio_pika|kombu)\b/i, consume: [new RegExp(String.raw`\bbasic_consume${Q}`), new RegExp(String.raw`\.consume${Q}`)], produce: [new RegExp(String.raw`\.sendToQueue${Q}`), /\bbasic_publish\([^)]*routing_key\s*=\s*["']([^"']+)/, new RegExp(String.raw`\.publish${Q}`)] },
  { client: "sqs", imports: /\b(boto3|@aws-sdk\/client-sqs|aws-sdk)\b/, consume: [/\breceive_message\([^)]*QueueUrl\s*=\s*([\w."']+)/, /\bReceiveMessageCommand\(\s*\{[^}]*QueueUrl:\s*([\w."']+)/], produce: [/\bsend_message\([^)]*QueueUrl\s*=\s*([\w."']+)/, /\bSendMessageCommand\(\s*\{[^}]*QueueUrl:\s*([\w."']+)/] },
  { client: "redis", imports: /\b(redis|ioredis|aioredis)\b/i, consume: [new RegExp(String.raw`\.(?:xreadgroup|xread)${Q}`), new RegExp(String.raw`\.subscribe${Q}`)], produce: [new RegExp(String.raw`\.xadd${Q}`), new RegExp(String.raw`\.publish${Q}`)] },
  { client: "nats", imports: /\b(nats|nats-py|nats\.js)\b/i, consume: [new RegExp(String.raw`\.subscribe${Q}`)], produce: [new RegExp(String.raw`\.publish${Q}`)] },
];

const FILE_PY = /\bopen\([^)]*,\s*["'](?:[wa]|x)[bt+]*["']|\.write_text\(|\.write_bytes\(|\bshutil\.(?:copy|copyfile|move)\(/;
const FILE_JS = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\(|\bBun\.write\(/;
const PROC_PY = /\bsubprocess\.(?:run|Popen|call|check_output|check_call)\(|\bos\.system\(/;
const PROC_JS = /\b(?:spawnSync|spawn|execSync|execFileSync|execFile)\(|\bBun\.spawn(?:Sync)?\(/;

const HTTP_PY = /\b(requests|httpx|aiohttp|\w*client|\w*http\w*|session)\.(get|post|put|patch|delete|head|request)\(/;
const HTTP_JS = [/\bfetch\(/, /\b(axios|got|ky|\w*[cC]lient|http|api)\.(get|post|put|patch|delete|head|request)\(/, /\baxios\(/];

const METHODS = "get|post|put|patch|delete|head|options|all";
const RECEIVER_JS = /^(app|router|server|api|fastify|hono|\w*[Rr]outer|\w*[Aa]pp|\w*[Ss]erver)$/;

const NEXT_ROUTE = /(?:^|\/)(?:src\/)?app\/(.*)\/?route\.(?:[tj]sx?)$/;
const NEXT_PAGES = /(?:^|\/)(?:src\/)?pages\/(api\/.*)\.(?:[tj]sx?)$/;
const nextPath = (p: string) =>
  `/${p.split("/").filter((s) => s && !/^\(.*\)$/.test(s)).map((s) => s.replace(/^\[\.\.\.(\w+)\]$/, "{$1}").replace(/^\[(\w+)\]$/, "{$1}")).join("/").replace(/\/index$/, "")}`;

/** Pure: assignments of a file: name → the expression's text (one line). */
export function assignments(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split("\n")) {
    const a = /^\s*(?:(?:export\s+)?(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*(?::\s*[\w.[\], |]+)?=\s*([^=].*?);?\s*$/.exec(line);
    if (a && !/^(?:def|class|import|from|return|if|for|while)\b/.test(line.trim())) m.set(a[1], a[2]);
  }
  return m;
}

/** Pure: the settings a source file reads: environment variables with their defaults, and settings classes' URL fields. */
export function settingsOfCode(repo: string, file: string, text: string): Setting[] {
  const found: Setting[] = [];
  const add = (name: string, value: string | undefined, line: number) => {
    if (wanted(name, value)) found.push({ name, kind: kindOfSetting(name, value), ...(value ? { value: redact(value) } : {}), file, line, source: `${repo}:${file}:${line}` });
  };
  text.split("\n").forEach((line, i) => {
    for (const m of line.matchAll(/os\.(?:environ\.get|getenv)\(\s*["'](\w+)["'](?:\s*,\s*["']([^"']*)["'])?/g)) add(m[1], m[2], i + 1);
    for (const m of line.matchAll(/os\.environ\[\s*["'](\w+)["']\s*\]/g)) add(m[1], undefined, i + 1);
    for (const m of line.matchAll(/(?:process\.env|Bun\.env|import\.meta\.env)\.(\w+)(?:\s*(?:\?\?|\|\|)\s*["'`]([^"'`]*)["'`])?/g)) add(m[1], m[2], i + 1);
    for (const m of line.matchAll(/(?:process\.env|Bun\.env)\[\s*["'](\w+)["']\s*\](?:\s*(?:\?\?|\|\|)\s*["'`]([^"'`]*)["'`])?/g)) add(m[1], m[2], i + 1);
    const field = isPython(file) ? /^\s{2,}(\w*(?:url|uri|host|dsn|endpoint)\w*)\s*:\s*[\w[\], |]+\s*=\s*["']([^"']*)["']/i.exec(line) : undefined;
    if (field) add(field[1].toUpperCase(), field[2], i + 1);
  });
  return found;
}

/** Pure: the entry points, sinks and settings of one source file (Python, TypeScript, JavaScript; else nothing). */
export function extractFile(repo: string, file: string, text: string): FileFacts {
  const none: FileFacts = { entries: [], sinks: [], settings: [] };
  if (!isCodePath(file) || isTestPath(file)) return none;
  const py = isPython(file);
  const lines = text.split("\n");
  const vars = assignments(text);
  const entries: Entry[] = [];
  const sinks: Sink[] = [];
  const src = (line: number) => `${repo}:${file}:${line}`;
  const entry = (e: Omit<Entry, "kind" | "file" | "source" | "line">, line: number) => entries.push({ kind: "entry", file, line, source: src(line), ...e });
  const sink = (s: Omit<Sink, "kind" | "file" | "source" | "line">, line: number) => sinks.push({ kind: "sink", file, line, source: src(line), ...s });
  const prefix = py ? (/(?:APIRouter|Blueprint)\([^)]*(?:prefix|url_prefix)\s*=\s*["']([^"']+)["']/.exec(text)?.[1] ?? "") : "";
  const dbLibs = (py ? DB_PY : DB_JS).filter((l) => l.imports.test(text));
  const bus = BUSES.find((b) => b.imports.test(text));
  const drivers = driversOf(importsOf(file, text), text);
  const storeFile = storeFileOf(text);
  const driverAt = (line: string): { driver?: Driver } => {
    const d = driverOfLine(drivers, line);
    return d ? { driver: { ...d, ...(d.embedded && storeFile ? { name: storeFile } : {}) } } : {};
  };
  const framework = (names: string[], fallback: string) => names.find((n) => new RegExp(`\\b${n}\\b`, "i").test(text)) ?? fallback;
  const hasSqlalchemy = /\b(sqlalchemy|sqlmodel)\b/.test(text);
  const bun = /\bBun\.serve\(/.test(text);
  const urlsPy = file.endsWith("urls.py");
  let inBunRoutes = false;

  const next = NEXT_ROUTE.exec(file);
  if (next) {
    const route = nextPath(next[1]);
    lines.forEach((l, i) => {
      const m = /^export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/.exec(l);
      if (m) entry({ entry: "http", framework: "next", name: `${m[1]} ${route}`, method: m[1], path: route }, i + 1);
    });
  }
  const page = NEXT_PAGES.exec(file);
  if (page) entry({ entry: "http", framework: "next", name: `ANY ${nextPath(page[1])}`, path: nextPath(page[1]) }, lineOf(text, /export\s+default/));

  lines.forEach((raw, i) => {
    const line = raw;
    const n = i + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return;
    const after = (idx: number) => (lines[i].slice(idx).trim() ? lines[i].slice(idx) : `${lines[i].slice(idx)}${lines[i + 1] ?? ""}`);

    // ----- entry points -----
    if (py) {
      const d = /^\s*@(\w+)\.(get|post|put|patch|delete|head|options|route|api_route|websocket)\(\s*(["'])(.*?)\3/.exec(line);
      if (d) {
        const flaskMethods = /methods\s*=\s*\[([^\]]*)\]/.exec(line)?.[1].match(/\w+/g);
        const method = d[2] === "route" || d[2] === "api_route" ? (flaskMethods?.[0]?.toUpperCase() ?? "ANY") : d[2] === "websocket" ? "WS" : d[2].toUpperCase();
        const path = `${d[1] === "app" ? "" : prefix}${d[4]}`;
        entry({ entry: "http", framework: framework(["fastapi", "flask", "quart", "sanic"], "python"), name: `${method} ${path}`, method, path }, n);
      }
      if (urlsPy) {
        const u = /\b(?:re_)?path\(\s*r?(["'])(.*?)\1/.exec(line);
        if (u) entry({ entry: "http", framework: "django", name: `ANY /${u[2].replace(/^\^/, "").replace(/\$$/, "")}`, path: `/${u[2].replace(/^\^/, "").replace(/\$$/, "")}`, confidence: "low" }, n);
      }
      const ap = /\.add_parser\(\s*(["'])([\w-]+)\1/.exec(line);
      if (ap) entry({ entry: "cli", framework: "argparse", name: ap[2] }, n);
      const cl = /^\s*@([\w.]+)\.(?:command|group)\(([^)]*)\)/.exec(line);
      if (cl) {
        const given = /^\s*(["'])([\w-]+)\1/.exec(cl[2])?.[2];
        const def = lines.slice(i + 1, i + 4).map((l) => /^\s*(?:async\s+)?def\s+(\w+)/.exec(l)?.[1]).find(Boolean);
        const name = given ?? def?.replace(/_/g, "-");
        if (name) entry({ entry: "cli", framework: /\btyper\b/.test(text) ? "typer" : "click", name }, n);
      }
    } else {
      for (const m of line.matchAll(new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\.(${METHODS})\(\s*(["'\`])(\/[^"'\`]*)\3`, "g"))) {
        if (!RECEIVER_JS.test(m[1])) continue;
        const method = m[2] === "all" ? "ANY" : m[2].toUpperCase();
        entry({ entry: "http", framework: framework(["express", "hono", "fastify", "koa", "elysia"], "js"), name: `${method} ${m[4]}`, method, path: m[4] }, n);
      }
      const rt = /\b(app|\w*[Rr]outer|\w*[Aa]pp)\.route\(\s*(["'`])(\/[^"'`]*)\2/.exec(line);
      if (rt) entry({ entry: "http", framework: framework(["express", "hono", "fastify"], "js"), name: `ANY ${rt[3]}`, path: rt[3] }, n);
      if (bun && /\bBun\.serve\(/.test(line)) {
        entry({ entry: "http", framework: "bun", name: "Bun.serve", confidence: "low" }, n);
        inBunRoutes = false;
      }
      if (bun) {
        if (/\broutes\s*:\s*\{/.test(line)) inBunRoutes = true;
        const key = inBunRoutes ? /^\s*["'`](\/[^"'`]*)["'`]\s*:/.exec(line) : undefined;
        if (key) entry({ entry: "http", framework: "bun", name: `ANY ${key[1]}`, path: key[1] }, n);
        const pn = /\bpathname\s*={2,3}\s*["'`](\/[^"'`]*)["'`]/.exec(line);
        if (pn) entry({ entry: "http", framework: "bun", name: `ANY ${pn[1]}`, path: pn[1] }, n);
      }
      if (/\b(commander|yargs|cac|clipanion)\b/.test(text)) {
        const c = /\.command\(\s*(["'`])([\w$<>[\]. -]+?)\1/.exec(line);
        const name = c?.[2].trim().split(/\s+/)[0];
        if (name && /^[\w-]+$/.test(name)) entry({ entry: "cli", framework: framework(["commander", "yargs", "cac", "clipanion"], "js"), name }, n);
      }
    }
    if (bus) {
      for (const re of bus.consume) {
        const m = re.exec(line);
        if (m) entry({ entry: "consumer", framework: bus.client, name: `${bus.client} ${m[1].replace(/["']/g, "")}`, topic: m[1].replace(/["']/g, "") }, n);
      }
      for (const re of bus.produce) {
        const m = re.exec(line);
        if (m) sink({ sink: "produce", name: `${bus.client} produce ${m[1].replace(/["']/g, "")}`, lib: bus.client, topic: m[1].replace(/["']/g, "") }, n);
      }
    }

    // ----- sinks -----
    const dbCalled = dbLibs.find((l) => l.calls.some((re) => re.test(line)));
    if (dbCalled) sink({ sink: "db", name: verbOf(line) ? `SQL ${verbOf(line)} (${dbCalled.lib})` : `${dbCalled.lib} ${/\.(\w+)\(/.exec(line)?.[1] ?? "call"}`, lib: dbCalled.lib, ...(verbOf(line) ? { verb: verbOf(line) } : {}), ...driverAt(line) }, n);
    else if (SQL_STRING.test(line)) {
      const verb = verbOf(SQL_STRING.exec(line)![1]);
      sink({ sink: "db", name: `SQL ${verb}`, lib: "sql", ...(verb ? { verb } : {}), ...driverAt(line) }, n);
    }

    const httpPy = py ? HTTP_PY.exec(line) : undefined;
    const httpJs = !py ? HTTP_JS.map((re) => re.exec(line)).find(Boolean) : undefined;
    const libOk = py ? /\b(requests|httpx|aiohttp)\b/.test(text) && !(httpPy?.[1] === "session" && hasSqlalchemy) : /\b(axios|got|ky)\b|\bfetch\(/.test(text) || (httpJs?.[0] ?? "").startsWith("fetch");
    const call = httpPy ?? httpJs;
    if (call && libOk) {
      const open = line.indexOf("(", call.index);
      const arg = firstArg(after(open + 1));
      const fn = (py ? httpPy?.[2] : httpJs?.[2]) ?? (call[0].startsWith("fetch") ? "fetch" : "get");
      const around = lines.slice(i, i + 5).join(" ");
      const method = fn === "fetch" ? (/method\s*:\s*["'`](\w+)/.exec(around)?.[1].toUpperCase() ?? "GET") : fn === "request" ? (/^["'](\w+)["']/.exec(arg)?.[1].toUpperCase() ?? "GET") : fn.toUpperCase();
      const t = targetOf(fn === "request" ? firstArg(after(open + 1 + arg.length + 1)) : arg, vars);
      const lib = py ? (call[1] === "requests" || call[1] === "httpx" || call[1] === "aiohttp" ? call[1] : /\bhttpx\b/.test(text) ? "httpx" : /\baiohttp\b/.test(text) ? "aiohttp" : "requests") : fn === "fetch" ? "fetch" : (/^(axios|got|ky)$/.test(call[1] ?? "") ? call[1] : /\bgot\b/.test(text) ? "got" : "axios");
      const where = t.url ?? (t.setting ? `{${t.setting}}` : "") ;
      sink({ sink: "http", name: `${method} ${where}${t.path ?? ""}`.trim(), lib, method, ...(t.path ? { path: t.path } : {}), ...(t.url ? { url: t.url } : {}), ...(t.setting ? { setting: t.setting } : {}), ...(t.self ? { self: t.self } : {}), ...(!t.url && !t.setting && !t.path && !t.self ? { confidence: "low" as const } : {}) }, n);
    } else if (py && /\burlopen\(/.test(line)) {
      const t = targetOf(firstArg(after(line.indexOf("urlopen(") + 8)), vars);
      sink({ sink: "http", name: `GET ${t.url ?? (t.setting ? `{${t.setting}}` : "")}${t.path ?? ""}`.trim(), lib: "urllib", method: "GET", ...(t.self ? { self: t.self } : {}), ...(t.path ? { path: t.path } : {}), ...(t.url ? { url: t.url } : {}), ...(t.setting ? { setting: t.setting } : {}), ...(!t.url && !t.setting && !t.path ? { confidence: "low" as const } : {}) }, n);
    }

    if ((py ? FILE_PY : FILE_JS).test(line)) sink({ sink: "file", name: "file write" }, n);
    const proc = (py ? PROC_PY : PROC_JS).test(line) && (py || /child_process|\bBun\.spawn/.test(text));
    if (proc) sink({ sink: "process", name: "subprocess" }, n);
  });

  return { entries, sinks, settings: settingsOfCode(repo, file, text) };
}

// ---------- manifests, configs and contracts ----------

/** Pure: `[project.scripts]` (and poetry's) of a pyproject.toml and the `bin` of a package.json → CLI entry points. */
export function manifestEntries(repo: string, file: string, text: string): Entry[] {
  const base = file.split("/").pop();
  const mk = (name: string, line: number, framework: string): Entry => ({ kind: "entry", entry: "cli", name, framework, file, line, source: `${repo}:${file}:${line}` });
  if (base === "pyproject.toml") {
    let inScripts = false;
    return text.split("\n").flatMap((l, i) => {
      const sec = /^\s*\[([^\]]+)\]\s*$/.exec(l);
      if (sec) inScripts = sec[1] === "project.scripts" || sec[1] === "tool.poetry.scripts";
      const m = inScripts ? /^\s*["']?([\w.-]+)["']?\s*=\s*["'][\w.]+:[\w.]+["']/.exec(l) : undefined;
      return m ? [mk(m[1], i + 1, "pyproject")] : [];
    });
  }
  if (base === "package.json") {
    try {
      const pkg = JSON.parse(text) as { name?: string; bin?: string | Record<string, string> };
      const bins = typeof pkg.bin === "string" ? [pkg.name?.replace(/^@[^/]+\//, "") ?? "bin"] : Object.keys(pkg.bin ?? {});
      return bins.map((b) => mk(b, lineOf(text, `"${b}"`) , "package.json"));
    } catch {
      return [];
    }
  }
  return [];
}

const isEnvFile = (p: string) => /(^|\/)\.env(\.(example|sample|template|dist))?$|\.env\.(example|sample|template)$/.test(p);
const isYaml = (p: string) => /\.ya?ml$/.test(p);

/** Pure: `.env.example`-style files → settings. */
export function settingsOfEnvFile(repo: string, file: string, text: string): Setting[] {
  if (!isEnvFile(file)) return [];
  return text.split("\n").flatMap((l, i) => {
    const m = /^\s*(?:export\s+)?([A-Za-z][A-Za-z0-9_]*)=(.*)$/.exec(l);
    const v = m?.[2].trim().replace(/^["']|["']$/g, "");
    return m && wanted(m[1], v || undefined) ? [{ name: m[1], kind: kindOfSetting(m[1], v), ...(v ? { value: redact(v) } : {}), file, line: i + 1, source: `${repo}:${file}:${i + 1}` }] : [];
  });
}

const envEntries = (v: unknown): [string, string][] =>
  Array.isArray(v)
    ? v.flatMap((x): [string, string][] => {
        if (typeof x === "string") {
          const [k, ...rest] = x.split("=");
          return rest.length ? [[k, rest.join("=")]] : [];
        }
        const o = x as { name?: unknown; value?: unknown };
        return typeof o?.name === "string" && (typeof o.value === "string" || typeof o.value === "number") ? [[o.name, String(o.value)]] : [];
      })
    : v && typeof v === "object"
      ? Object.entries(v).flatMap(([k, x]): [string, string][] => (typeof x === "string" || typeof x === "number" ? [[k, String(x)]] : []))
      : [];

const walk = (v: unknown, visit: (key: string, value: unknown) => void): void => {
  if (Array.isArray(v)) {
    for (const x of v) walk(x, visit);
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      visit(k, x);
      walk(x, visit);
    }
  }
};

const docsOf = (text: string): unknown[] => {
  try {
    return parseAllDocuments(text).map((d) => d.toJS());
  } catch {
    return [];
  }
};

/** Pure: settings in `environment` and `env` of compose, Kubernetes and CI files (a name with a URL, a DSN or a *_URL name). */
export function settingsOfYaml(repo: string, file: string, text: string): Setting[] {
  if (!isYaml(file)) return [];
  const found: Setting[] = [];
  for (const doc of docsOf(text))
    walk(doc, (k, v) => {
      if (k !== "environment" && k !== "env") return;
      for (const [name, value] of envEntries(v)) {
        if (value.includes("${{") || !wanted(name, value)) continue;
        const line = lineOf(text, new RegExp(`\\b${name}\\b`));
        found.push({ name, kind: kindOfSetting(name, value), value: redact(value), file, line, source: `${repo}:${file}:${line}` });
      }
    });
  return found;
}

/** Pure: cron entries of CI workflows, Kubernetes CronJobs and compose (ofelia labels). */
export function schedulesOf(repo: string, file: string, text: string): Entry[] {
  if (!isYaml(file)) return [];
  const mk = (cron: string, line: number, framework: string): Entry => ({ kind: "entry", entry: "schedule", name: `cron ${cron}`, framework, file, line, source: `${repo}:${file}:${line}` });
  const out: Entry[] = [];
  if (/^\.github\/workflows\//.test(file) || file === ".gitlab-ci.yml")
    text.split("\n").forEach((l, i) => {
      const m = /^\s*-?\s*cron:\s*["']?([^"'\n#]+?)["']?\s*(?:#.*)?$/.exec(l);
      if (m) out.push(mk(m[1], i + 1, "ci"));
    });
  if (/\bkind:\s*CronJob\b/.test(text))
    text.split("\n").forEach((l, i) => {
      const m = /^\s*schedule:\s*["']?([^"'\n#]+?)["']?\s*(?:#.*)?$/.exec(l);
      if (m) out.push(mk(m[1], i + 1, "kubernetes"));
    });
  if (/(^|\/)(docker-)?compose[\w.-]*\.ya?ml$/.test(file))
    text.split("\n").forEach((l, i) => {
      const m = /ofelia\.[\w.-]*schedule["']?\s*[:=]\s*["']?([^"'\n#]+?)["']?\s*$/.exec(l);
      if (m) out.push(mk(m[1], i + 1, "compose"));
    });
  return out;
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Pure: the services a compose file, a CI workflow's service containers or Kubernetes workloads declare. */
export function servicesOf(origin: string, file: string, text: string, source: (file: string, line: number) => string): ServiceDecl[] {
  if (!isYaml(file)) return [];
  const at = (name: string) => source(file, lineOf(text, new RegExp(`^\\s*-?\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`)));
  const out: ServiceDecl[] = [];
  for (const doc of docsOf(text)) {
    const d = asRecord(doc);
    const compose = /(^|\/)(docker-)?compose[\w.-]*\.ya?ml$/.test(file) || file.endsWith("compose.yaml");
    if (compose || (d.services && !d.jobs)) {
      for (const [name, v] of Object.entries(asRecord(d.services))) {
        const s = asRecord(v);
        const dep = s.depends_on;
        out.push({
          origin, name, image: typeof s.image === "string" ? s.image : undefined, ...(s.build ? { build: true } : {}),
          env: Object.fromEntries(envEntries(s.environment)), dependsOn: Array.isArray(dep) ? dep.map(String) : Object.keys(asRecord(dep)),
          mounts: (Array.isArray(s.volumes) ? s.volumes : []).map((x) => (typeof x === "string" ? x : JSON.stringify(x))), source: at(name),
        });
      }
    }
    for (const job of Object.values(asRecord(d.jobs)))
      for (const [name, v] of Object.entries(asRecord(asRecord(job).services))) {
        const s = asRecord(v);
        out.push({ origin: `${origin}:ci`, name, image: typeof s.image === "string" ? s.image : undefined, env: Object.fromEntries(envEntries(s.env)), dependsOn: [], mounts: [], source: at(name) });
      }
    if (/^(Deployment|StatefulSet|DaemonSet)$/.test(String(d.kind))) {
      const name = String(asRecord(d.metadata).name ?? "");
      const containers = asRecord(asRecord(asRecord(asRecord(d.spec).template).spec)).containers;
      const c = asRecord(Array.isArray(containers) ? containers[0] : undefined);
      if (name) out.push({ origin: `${origin}:k8s`, name, image: typeof c.image === "string" ? c.image : undefined, env: Object.fromEntries(envEntries(c.env)), dependsOn: [], mounts: [], source: source(file, lineOf(text, /^\s*name:/)) });
    }
  }
  return out;
}

const CONTRACT_NAME: [RegExp, Contract["kind"]][] = [
  [/\.schema\.json$/, "jsonschema"], [/(^|\/)(openapi|swagger)[\w.-]*\.(json|ya?ml)$/i, "openapi"], [/\.proto$/, "protobuf"], [/\.avsc$/, "avro"], [/\.(graphql|gql)$/, "graphql"],
];

/** Pure: whether a file is a schema or API contract (by name; a json or yaml file by an `openapi` key), with the routes an OpenAPI document lists. */
export function contractOf(repo: string, file: string, text: string): Contract | undefined {
  const named = CONTRACT_NAME.find(([re]) => re.test(file))?.[1];
  const head = text.slice(0, 4096);
  const byContent = !named && /\.(json|ya?ml)$/.test(file) && (/"(openapi|swagger)"\s*:/.test(head) || /^(openapi|swagger):/m.test(head)) ? "openapi" : undefined;
  const kind = named ?? byContent;
  if (!kind) return undefined;
  const routes: { method: string; path: string }[] = [];
  if (kind === "openapi") {
    try {
      const doc = asRecord(file.endsWith(".json") ? JSON.parse(text) : parse(text));
      for (const [path, ops] of Object.entries(asRecord(doc.paths)))
        for (const m of Object.keys(asRecord(ops))) if (/^(get|post|put|patch|delete|head|options)$/.test(m)) routes.push({ method: m.toUpperCase(), path });
    } catch {
      /* a document that does not parse still is a contract file */
    }
  }
  return { file, kind, source: `${repo}:${file}:1`, ...(routes.length ? { routes } : {}), readers: [] };
}

/** Pure: whether the path may hold a contract: a schema file by name, or a json or yaml file (its content decides). */
export const maybeContract = (file: string) => CONTRACT_NAME.some(([re]) => re.test(file)) || /\.(json|ya?ml)$/.test(file);

// ---------- imports ----------

/** Pure: the modules a source file imports: dotted Python names (leading dots for relative ones), and JS specifiers as written. */
export function importsOf(file: string, text: string): string[] {
  const out: string[] = [];
  if (isPython(file)) {
    for (const l of text.split("\n")) {
      const f = /^\s*from\s+(\.*[\w.]*)\s+import\s+(.+?)\s*(?:#.*)?$/.exec(l);
      if (f) {
        out.push(f[1]);
        const names = f[2].replace(/[()]/g, "").split(",").map((n) => n.trim().split(/\s+as\s+/)[0]).filter((n) => /^\w+$/.test(n));
        for (const n of names) out.push(f[1].endsWith(".") ? `${f[1]}${n}` : `${f[1]}.${n}`);
        continue;
      }
      const im = /^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/.exec(l);
      if (im) out.push(...im[1].split(",").map((x) => x.trim()));
    }
  } else if (isJs(file)) {
    for (const m of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\(\s*|^\s*import\s+)["'`]([^"'`]+)["'`]/gm)) out.push(m[1]);
  }
  return [...new Set(out)];
}

/** Pure: the index that resolves Python module names: every suffix of a file's module path → the files. */
export function moduleIndex(files: string[]): Map<string, string[]> {
  const idx = new Map<string, string[]>();
  for (const f of files.filter(isPython)) {
    const segs = f.replace(/\.py$/, "").replace(/\/__init__$/, "").split("/");
    for (let i = 0; i < segs.length; i++) {
      const key = segs.slice(i).join("/");
      idx.set(key, [...(idx.get(key) ?? []), f]);
    }
  }
  return idx;
}

const JS_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

/** Pure: an import of `from` → the repo file it names (relative JS imports, Python modules by their path), if there is one. */
export function resolveImport(from: string, spec: string, files: Set<string>, index: Map<string, string[]>): string | undefined {
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const join = (a: string, b: string) => {
    const out: string[] = a ? a.split("/") : [];
    for (const s of b.split("/")) {
      if (s === "..") out.pop();
      else if (s && s !== ".") out.push(s);
    }
    return out.join("/");
  };
  if (isPython(from)) {
    const dots = /^\.*/.exec(spec)![0].length;
    const name = spec.slice(dots).replace(/\./g, "/");
    if (dots) {
      const base = dir.split("/").filter(Boolean).slice(0, Math.max(0, dir.split("/").filter(Boolean).length - (dots - 1))).join("/");
      const rel = join(base, name);
      return [`${rel}.py`, `${rel}/__init__.py`].find((p) => files.has(p));
    }
    const hit = index.get(name)?.filter((f) => f !== from);
    return hit?.length ? [...hit].sort((a, b) => a.length - b.length)[0] : undefined;
  }
  if (!spec.startsWith(".")) return undefined;
  const target = join(dir, spec);
  const bare = target.replace(/\.(?:[cm]?js|jsx)$/, "");
  return [target, ...JS_EXT.map((e) => `${target}${e}`), ...JS_EXT.map((e) => `${bare}${e}`), ...JS_EXT.map((e) => `${target}/index${e}`)].find((p) => files.has(p) && isCodePath(p));
}
