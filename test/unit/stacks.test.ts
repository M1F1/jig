// biome-ignore-all lint/suspicious/noTemplateCurlyInString: compose and CI references are what is tested
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { parseCommandsFor } from "../support/stack-fixtures.ts";
import { parseStack, seconds, splitRef, stackPaths } from "../../src/context/stack.ts";
import { type DetectRepo, buildRecipes, detectStack, dockerfileFacts, envRefs, smokeCommands } from "../../src/context/stack-detect.ts";
import { resolveFactory, topology } from "../../src/flow/config.ts";
import {
  AGENT_NETWORK, buildNeeded, buildTag, composeProjectName, cutText, envName, failing, fillPlaceholders, missingImage, parseCall, parsePs, pinPorts,
  rewriteCompose, serviceUrl, smokeEnv, smokeFeedback, stackSection, statusText, targetOf, withImages,
} from "../../src/flow/stack-plan.ts";
import { isHarnessFailure } from "../../src/flow/metrics.ts";

const DEF = parseStack(`
services:
  server: {port: 8000, kind: http, health: /healthz}
  postgres: {port: 5432, kind: postgres, user: aart, database: aart}
builds:
  - {repo: server, image: "server:jig", command: "make image IMAGE=server:jig"}
smoke:
  - {repo: server, command: "make smoke"}
`).def!;

describe("stack.yaml", () => {
  test("reads a definition, with defaults", () => {
    expect(DEF.backend).toBe("compose");
    expect(seconds(DEF.up_timeout)).toBe(120);
    expect(seconds("2m")).toBe(120);
    expect(seconds(7)).toBe(7);
  });

  test("says what is wrong", () => {
    expect(parseStack("services: {a: {port: 80, kind: tcp, health: /x}}").problems[0]).toContain("health");
    expect(parseStack("services: {a: {port: 80, kind: http, user: u}}").problems[0]).toContain("postgres");
    expect(parseStack("backend: kind").problems[0]).toContain("backend");
    expect(parseStack("nope: 1").problems.length).toBe(1);
    expect(parseStack("up_timeout: soon").problems[0]).toContain("up_timeout");
    expect(parseStack('smoke: [{repo: other, command: "x"}]', ["server"]).problems).toEqual(["smoke.0: other is not a repo of the project (server)"]);
    expect(parseStack(": :").problems.length).toBeGreaterThan(0);
  });

  test("names and paths", () => {
    expect(splitRef("aart/local")).toEqual({ project: "aart", stack: "local" });
    expect(() => splitRef("../x")).toThrow("<project>/<stack>");
    expect(stackPaths("/h", "aart/local").def).toBe("/h/projects/aart/stacks/local/stack.yaml");
    expect(composeProjectName("aart", "local", "x1")).toBe("jig-aart-local-x1");
  });
});

const repo = (id: string, files: Record<string, string>): DetectRepo => ({ id, files: Object.keys(files), read: (f) => files[f], commands: parseCommandsFor(files) });

describe("detection", () => {
  const server = repo("server", {
    Dockerfile: "FROM python:3.12\nEXPOSE 8000\nHEALTHCHECK CMD curl -f http://localhost:8000/healthz || exit 1\n",
    Makefile: "image:\n\tdocker build -t $(IMAGE) .\nsmoke:\n\t./deploy/check.sh\n",
    ".github/workflows/ci.yml": `
jobs:
  test:
    services:
      postgres:
        image: postgres:16
        env: {POSTGRES_USER: aart, POSTGRES_DB: aart, POSTGRES_PASSWORD: hunter2}
        ports: ["5432:5432"]
        options: --health-cmd "pg_isready -U aart" --health-interval 5s
    steps:
      - run: echo hi
`,
  });

  test("a Dockerfile, a Makefile image target, a CI postgres service and a make smoke target", () => {
    const d = detectStack([server]);
    const compose = parse(d.compose);
    const stack = parseStack(d.stack, ["server"]).def!;
    expect(compose.services.server).toEqual({ image: "server:jig" });
    expect(stack.builds).toEqual([{ repo: "server", image: "server:jig", command: "make image IMAGE=server:jig" }]);
    expect(stack.services.server).toEqual({ port: 8000, kind: "http", health: "/healthz" });
    expect(stack.services.postgres).toEqual({ port: 5432, kind: "postgres", user: "aart", database: "aart" });
    expect(compose.services.postgres.environment.POSTGRES_PASSWORD).toBe("${POSTGRES_PASSWORD}");
    expect(compose.services.postgres.healthcheck.test).toEqual(["CMD-SHELL", "pg_isready -U aart"]);
    expect(stack.smoke).toEqual([{ repo: "server", command: "make smoke" }]);
    expect(d.compose + d.stack).not.toContain("hunter2");
    expect(d.compose).toContain("# TODO: postgres: set POSTGRES_PASSWORD");
  });

  test("a repo's compose file is the base: paths become placeholders, builds become builds", () => {
    const app = repo("app", {
      "deploy/compose.yaml": `
services:
  api:
    build: ..
    container_name: api
    ports: ["8080:80"]
    volumes: ["./conf:/conf", "data:/data"]
    environment: ["API_TOKEN=abc", "MODE=dev"]
volumes: {data: {}}
`,
      Dockerfile: "FROM x\n",
      Makefile: "docker:\n\tdocker build -t app/api:dev .\n",
      "deploy/smoke.sh": "true\n",
    });
    const d = detectStack([app]);
    const api = parse(d.compose).services.api;
    expect(api).toEqual({ image: "app/api:dev", ports: ["8080:80"], volumes: ["{worktree:app}/deploy/conf:/conf", "data:/data"], environment: { API_TOKEN: "${API_TOKEN}", MODE: "dev" } });
    const stack = parseStack(d.stack).def!;
    expect(stack.services.api).toEqual({ port: 80, kind: "http" });
    expect(stack.builds).toEqual([{ repo: "app", image: "app/api:dev", command: "make docker" }]);
    expect(stack.smoke).toEqual([{ repo: "app", command: "sh deploy/smoke.sh" }]);
  });

  test("what cannot be told is a TODO", () => {
    const d = detectStack([repo("lib", { Dockerfile: "FROM x\n" })]);
    expect(d.todo.join("\n")).toContain("which port");
    expect(d.todo.join("\n")).toContain("no command that builds");
    expect(d.todo.join("\n")).toContain("no smoke command");
    expect(detectStack([repo("empty", {})]).todo.join("\n")).toContain("no service was found");
  });

  test("build commands from CI, EXPOSE, secrets and smoke names", () => {
    const ci = repo("c", { ".github/workflows/b.yml": "jobs: {b: {steps: [{run: 'docker build -t ghcr.io/x:${{ github.sha }} -f api/Dockerfile .'}]}}" });
    expect(buildRecipes(ci)[0]).toMatchObject({ image: "c:jig", command: "docker build -t c:jig -f api/Dockerfile .", file: "api/Dockerfile" });
    expect(dockerfileFacts("EXPOSE 9000/tcp")).toEqual({ port: 9000 });
    expect(envRefs({ A_SECRET: "v", SSH_KEY: "k", PORT: 1, EMPTY: null })).toEqual({ A_SECRET: "${A_SECRET}", SSH_KEY: "${SSH_KEY}", PORT: "1", EMPTY: "${EMPTY}" });
    expect(smokeCommands(repo("s", { Makefile: "e2e-smoke:\n\ttrue\n" }))).toEqual([{ repo: "s", command: "make e2e-smoke" }]);
  });
});

describe("the compose rewrite", () => {
  const doc = parse(`
name: mine
services:
  server:
    image: server:jig
    container_name: srv
    build: .
    ports: ["8000:8000", "127.0.0.1:9000:9000/udp"]
    volumes: ["/repos/lib:/lib", "/wt:/app", {type: bind, source: /repos/lib/x, target: /x}]
  postgres:
    image: postgres:16
    networks: [back]
volumes: {data: {name: shared}}
networks: {back: {name: fixed}}
`);

  test("no fixed names, ports on 127.0.0.1, no builds, other repos read only", () => {
    const r = rewriteCompose(doc, { def: DEF, readOnly: ["/repos/lib"], worktree: "/wt", network: { name: "n1" } });
    expect(r.problems).toEqual([]);
    const s = (r.doc.services as Record<string, Record<string, unknown>>).server;
    expect(s.container_name).toBeUndefined();
    expect(s.build).toBeUndefined();
    expect(s.ports).toEqual([{ target: 8000, host_ip: "127.0.0.1" }, { target: 9000, host_ip: "127.0.0.1", protocol: "udp" }]);
    expect(s.volumes).toEqual(["/repos/lib:/lib:ro", "/wt:/app", { type: "bind", source: "/repos/lib/x", target: "/x", read_only: true }]);
    expect(s.networks).toEqual({ default: {}, [AGENT_NETWORK]: {} });
    const pg = (r.doc.services as Record<string, Record<string, unknown>>).postgres;
    expect(pg.ports).toEqual([{ target: 5432, host_ip: "127.0.0.1" }]); // added: jig must reach it
    expect(pg.networks).toEqual({ back: {}, [AGENT_NETWORK]: {} });
    expect(r.doc.name).toBeUndefined();
    expect(r.doc.volumes).toEqual({ data: {} });
    expect(r.doc.networks).toEqual({ back: {}, [AGENT_NETWORK]: { name: "n1", external: true } });
    expect(r.images).toEqual({ server: "server:jig", postgres: "postgres:16" });
    expect(r.mounts).toEqual(["server"]);
  });

  test("what would break isolation is a problem", () => {
    const bad = { include: ["x"], services: { server: { build: "." }, postgres: { image: "p", network_mode: "host", extends: "y" } }, volumes: { v: { external: true } } };
    const p = rewriteCompose(bad, { def: DEF, readOnly: [] }).problems.join("\n");
    for (const part of ["include", "jig builds nothing", "network_mode: host", "extends", "external volumes"]) expect(p).toContain(part);
    expect(rewriteCompose({}, { def: DEF, readOnly: [] }).problems.join()).toContain("no services");
  });

  test("ports, pins and images", () => {
    expect(targetOf("${PORT:-80}:${TARGET}")).toEqual({ target: "${TARGET}" });
    expect(targetOf(3000)).toEqual({ target: "3000" });
    expect(targetOf({ target: 80, published: 8080 })).toEqual({ target: "80" });
    const r = rewriteCompose({ services: { server: { image: "a" }, postgres: { image: "b" } } }, { def: DEF, readOnly: [] });
    const pinned = pinPorts(r.doc, DEF, { server: 40000 });
    expect((pinned.services as Record<string, { ports: unknown[] }>).server.ports).toEqual([{ target: 8000, host_ip: "127.0.0.1", published: "40000" }]);
    expect((withImages(pinned, { server: "c" }).services as Record<string, { image: string }>).server.image).toBe("c");
  });

  test("placeholders", () => {
    const r = fillPlaceholders("{worktree:server}/src:{workspace}/x {worktree:nope}", { repos: { server: "/wt" }, workspace: "/ws" });
    expect(r.text).toBe("/wt/src:/ws/x {worktree:nope}");
    expect(r.problems).toEqual(["{worktree:nope}: nope is not a repo of the project (server)"]);
  });

  test("a build is skipped when an image of the same tree exists", () => {
    const tag = buildTag("reg:5000/app:jig", "tree1", "make image");
    expect(tag).toMatch(/^reg:5000\/app:jig-[0-9a-f]{12}$/);
    expect(buildTag("reg:5000/app", "tree1", "make image")).toBe(tag);
    expect(buildTag("reg:5000/app:jig", "tree2", "make image")).not.toBe(tag);
    expect(buildNeeded(tag, (i) => i === tag)).toBe(false);
    expect(buildNeeded(tag, () => false)).toBe(true);
    expect(missingImage("postgres:16", [])).toContain("docker pull postgres:16");
    expect(missingImage("server:jig", DEF.builds)).toContain("make image IMAGE=server:jig");
  });
});

const services = [
  { name: "server", ...DEF.services.server, published: 4001 },
  { name: "postgres", ...DEF.services.postgres, published: 4002 },
];

describe("what the agent and the gate see", () => {
  test("addresses, the environment and the prompt section", () => {
    expect(smokeEnv(services)).toEqual({ JIG_STACK_SERVER_URL: "http://127.0.0.1:4001", JIG_STACK_POSTGRES_URL: "postgres://aart@127.0.0.1:4002/aart" });
    expect(envName("my-api")).toBe("JIG_STACK_MY_API_URL");
    expect(serviceUrl(services[0], true)).toBe("http://server:8000");
    const s = stackSection(services, false);
    expect(s).toStartWith("## Running system\n");
    expect(s).toContain("- `server` (http): http://127.0.0.1:4001");
    expect(s).toContain("stack__sql");
  });

  test("tool calls reach only this stack's services", () => {
    const call = (tool: string, args: unknown) => parseCall(DEF, ["server", "postgres", "worker"], tool, args);
    expect(call("status", undefined).call).toEqual({ tool: "status" });
    expect(call("logs", { service: "worker" }).call).toEqual({ tool: "logs", service: "worker", tail: 100 });
    expect(call("logs", { service: "other" }).problem).toContain("server, postgres, worker");
    expect(call("logs", { service: "server", since: "--x" }).problem).toContain("since");
    expect(call("logs", { service: "server", tail: 0 }).problem).toContain("tail");
    expect(call("http", { service: "server", method: "post", path: "/a", body: { x: 1 } }).call).toMatchObject({ method: "POST", body: '{"x":1}' });
    expect(call("http", { service: "server", method: "GET", path: "http://evil" }).problem).toContain("path");
    expect(call("http", { service: "postgres", method: "GET", path: "/" }).problem).toContain("server");
    expect(call("sql", { service: "server", query: "select 1" }).problem).toContain("postgres");
    expect(call("sql", { service: "postgres", query: " " }).problem).toContain("query");
    expect(call("restart", { service: "server", rebuild: true }).call).toEqual({ tool: "restart", service: "server", rebuild: true });
    expect(call("nuke", {}).problem).toContain("unknown");
  });

  test("answers are cut", () => {
    expect(cutText("a".repeat(70_000))).toEndWith("[cut at 64 KB]");
    expect(cutText("short")).toBe("short");
  });

  test("status, health and who failed", () => {
    const states = parsePs('{"Service":"server","State":"running","Health":""}\n{"Service":"postgres","State":"exited"}\n');
    expect(parsePs('[{"Service":"server","State":"running"}]')).toHaveLength(1);
    const health = [{ service: "server", ok: false, detail: "/healthz → 500" }];
    expect(statusText(states, services, health)).toBe(
      "server: running  http://127.0.0.1:4001  health: failing (/healthz → 500)\npostgres: exited  postgres://aart@127.0.0.1:4002/aart",
    );
    expect(failing(states, health, ["server", "postgres"])).toEqual(["postgres", "server"]);
    expect(failing([], [], ["server"])).toEqual(["server"]);
  });

  test("smoke feedback holds the output and each service's last 30 lines", () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    const f = smokeFeedback({ command: "make smoke", code: 2, output: "boom" }, [{ service: "server", text }]);
    expect(f).toContain("`make smoke` failed (exit 2)");
    expect(f).toContain("boom");
    expect(f).toContain("--- logs of server");
    expect(f).toContain("line 70");
    expect(f).not.toContain("line 69\n");
  });
});

describe("a stack in a factory", () => {
  const base = { version: 1, slots: { stack: { smoke: { plugin: "stack-smoke" } } }, workflow: { implement: { harness: "claude", prompt: "p", gate: ["stack.smoke"] } } };

  test("the factory's stack reaches agent stages and is not part of the topology", () => {
    const r = resolveFactory({ ...base, stack: "aart/local" });
    expect(r.problems).toEqual([]);
    expect(r.cfg!.workflow.implement.stack).toBe("aart/local");
    const without = resolveFactory({ ...base, workflow: { implement: { ...base.workflow.implement } }, stack: "aart/other" });
    expect(topology(r.cfg!)).toBe(topology(without.cfg!));
  });

  test("what a stack rules out", () => {
    expect(resolveFactory(base).problems.join()).toContain("needs a running stack");
    expect(resolveFactory({ ...base, stack: "nope" }).problems.join()).toContain("<project>/<stack>");
    const resumed = { ...base, runner: { docker: { image: "x" } }, workflow: { implement: { ...base.workflow.implement, stack: "a/b", session: "resume" } } };
    expect(resolveFactory(resumed).problems.join()).toContain("cannot resume");
  });

  test("a stack that does not come up is not the agent's failure", () => {
    expect(isHarnessFailure("stack_error")).toBe(true);
  });
});
