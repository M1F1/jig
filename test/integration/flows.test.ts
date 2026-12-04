// Data flow diagrams (docs/specs/context-flows.md): a CLI and a server made here, onboarded with a stack, asked
// over MCP, and a flow page the scripted agent writes.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { workspaceDir } from "../../src/context/project.ts";
import type { Flows } from "../../src/context/flows.ts";
import { mapStacks, onboard, promptSection, wsGit } from "../../src/context/workspace-run.ts";
import { JIG_ROOT } from "../../src/flow/root.ts";
import { spawnRpc } from "@jig/contracts/rpc.ts";
import { readEvents, TELEMETRY } from "@jig/contracts/telemetry.ts";
import { JIG_HOME, git } from "@jig/contracts/util.ts";

const tmp = mkdtempSync(join(tmpdir(), "jig-flows-test-"));
const NAME = "flowsdemo";
const dir = workspaceDir(JIG_HOME, NAME);

const write = (root: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([f, text]) => {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  });
const repo = (name: string, files: Record<string, string>) => {
  const path = join(tmp, name);
  mkdirSync(path);
  git(path, ["init", "-q", "-b", "main"]);
  write(path, files);
  git(path, ["add", "-A"]);
  git(path, ["commit", "-q", "-m", "init"]);
  return path;
};
const cli = (...args: string[]) => spawnSync(process.execPath, [join(JIG_ROOT, "src/cli/cli.ts"), "context", ...args], { encoding: "utf8", env: process.env });
const read = (p: string) => readFileSync(join(dir, p), "utf8");

const CONTRACT = '{"openapi":"3.0.0","paths":{"/api/v1/events/batch":{"post":{}}}}\n';
const flowPage = (cite: boolean) =>
  `---\ntitle: An event from the CLI to the server\nkind: flow\nsources:\n  - {repo: cli, path: cli/send.py}\n---\n\n## Steps\n\n\`\`\`mermaid\nsequenceDiagram\n  CLI->>Server: post /api/v1/events/batch\n${cite ? "  %% [cli:cli/send.py:4]\n" : ""}\`\`\`\n`;
const INDEX = "# Index\n\n- [An event](flows/cli-to-server.md)\n";

const cliRepo = repo("cli", {
  "cli/main.py": "import click\nfrom cli import send\n\n@click.command()\ndef push():\n    send.post()\n",
  "cli/paths.py": 'BATCH_PATH = "/api/v1/events/batch"\n',
  // the request goes through an injected transport: no known HTTP call holds it
  "cli/send.py": "from cli.paths import BATCH_PATH\nfrom cli import store\ndef post(self):\n    self.post(self.endpoint + BATCH_PATH, json={})\n",
  "cli/store.py": 'import sqlite3\nconn = sqlite3.connect("failures.sqlite3")\ndef clear():\n    conn.execute("DELETE FROM failures")\n',
  "contract/telemetry-api-v1.json": CONTRACT,
  "fake-wiki.json": JSON.stringify({ log: join(tmp, "tries.log"), rounds: [{ files: { "flows/cli-to-server.md": flowPage(false), "index.md": INDEX } }, { files: { "flows/cli-to-server.md": flowPage(true) } }] }),
});
const SERVER_FILES = {
  "app/main.py": 'from fastapi import FastAPI\nfrom app import db\napp = FastAPI()\n@app.post("/api/v1/events/batch")\ndef events(e):\n    db.save(e)\n@app.get("/api/v1/stats")\ndef stats():\n    pass\n',
  "static/dashboard.js": 'fetch("/api/v1/stats");\n',
  "app/db.py": 'import os, psycopg\nDSN = os.environ.get("DATABASE_URL", "postgresql://app@db:5432/app")\ndef save(e):\n    conn = psycopg.connect(DSN)\n    conn.execute("INSERT INTO events VALUES (%s)", (e,))\n',
  "contract/telemetry-api-v1.json": CONTRACT,
};
// two clones of one remote
const [serverRepo, cloneRepo] = ["server", "private"].map((name) => {
  const path = repo(name, SERVER_FILES);
  git(path, ["remote", "add", "origin", "git@example.com:acme/server.git"]);
  return path;
});

describe("data flow diagrams", () => {
  test("a stack, a CLI and a server give CLI → server → postgres, and each repo its entry points and sinks", () => {
    onboard(JIG_HOME, NAME, [cliRepo, serverRepo, cloneRepo]);
    write(join(dir, "stacks", "local"), {
      "compose.yaml": "services:\n  server:\n    image: app:dev\n    depends_on: [db]\n  db:\n    image: postgres:16\n",
      "stack.yaml": "services:\n  server: {port: 8000, kind: http}\n  db: {port: 5432, kind: postgres}\n",
    });
    mapStacks(dir);
    wsGit(dir, ["add", "-A"]);
    wsGit(dir, ["commit", "-q", "-m", "stack"]);

    const flows = JSON.parse(read("flows.json")) as Flows;
    const cliStore = "store:embedded:cli:sqlite:failures.sqlite3";
    expect(flows.system.nodes.map((n) => [n.id, n.label])).toEqual([
      ["repo:cli", "cli"],
      ["repo:server", "server (+ clone: private)"],
      ["store:db", "db (postgres:16)"],
      [cliStore, "sqlite: failures.sqlite3"],
    ]);
    expect(flows.system.edges.map((e) => [e.from, e.to, e.label, e.contract])).toEqual([
      ["repo:cli", "repo:server", "HTTP POST /api/v1/events/batch", "contract/telemetry-api-v1.json"],
      ["repo:cli", cliStore, "SQL DELETE", undefined],
      ["repo:server", "store:db", "SQL INSERT", undefined],
    ]);
    expect(flows.system.edges.every((e) => e.sources.length > 0 && !e.dashed)).toBe(true);
    expect(flows.system.edges[0].sources).toEqual(["cli:cli/paths.py:1", "cli:cli/send.py:4", "server:app/main.py:4", "private:app/main.py:4"]);
    expect(read("flows/server.mmd")).toContain('-.->|"own service"|');
    expect(read("flows/system.mmd")).toContain('|"HTTP POST /api/v1/events/batch (contract/telemetry-api-v1.json)"|');
    expect(read("flows/cli.mmd")).toContain('(["push"])');
    expect(read("flows/server.mmd")).toContain('(["POST /api/v1/events/batch"])');
    expect(read("flows/server.mmd")).toContain("SQL INSERT");
    expect(read("MAP.md")).toContain("## Data flow\n");
    expect(read("MAP.md")).toContain("[server](flows/server.mmd)");

    expect(cli("flows", NAME, "--level", "system").stdout).toStartWith("flowchart LR");
    expect((JSON.parse(cli("flows", NAME, "--repo", "cli", "--json").stdout) as Flows).repos.map((r) => r.id)).toEqual(["cli"]);
    expect(cli("flows", NAME, "--repo", "nope").status).toBe(2);
    expect(promptSection(dir, NAME, "check what /api/v1/events/batch stores")).toContain("server: POST /api/v1/events/batch");
    expect(promptSection(dir, NAME, "check what /api/v1/events/batch stores")).toContain("context__flows");
  }, 60_000);

  test("context_flows answers with the paths between two points over MCP", async () => {
    const mcp = spawnRpc(process.execPath, [join(JIG_ROOT, "src/cli/cli.ts"), "context", "mcp", NAME], { env: { ...(process.env as Record<string, string>) } });
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
      const r = (await mcp.request("tools/call", { name: "context_flows", arguments: { from: "POST /api/v1/events/batch", to: "app/db.py" } })) as { content: { text: string }[] };
      expect(r.content[0].text).toContain("via app/main.py → app/db.py [reach: imports]");
    } finally {
      await mcp.close();
    }
  }, 60_000);

  test("a flow page with an uncited step fails the lint; cited, it passes and MAP.md links it", () => {
    expect(cli("wiki", NAME, "--plan", "--harness", "fake").stdout).toContain("flows/cli-to-server.md");
    const out = cli("wiki", NAME, "--only", "flows/cli-to-server", "--harness", "fake");
    expect(out.stdout + out.stderr).toContain("added");
    expect(out.status).toBe(0);
    const run = /Jig-Run: (\S+)/.exec(git(dir, ["log", "--grep=^Jig-Run: ", "-1", "--format=%B"]))![1];
    expect(readEvents(TELEMETRY).flatMap((e) => (e.run === run && e.span === "gate" ? [e.status] : []))).toEqual(["fail", "pass"]);
    expect(read("wiki/flows/cli-to-server.md")).toContain("%% [cli:cli/send.py:4]");
    expect(read("MAP.md")).toContain("[An event from the CLI to the server](wiki/flows/cli-to-server.md)");
    expect(git(dir, ["status", "--porcelain"])).toBe("");
    expect(cli("wiki", "lint", NAME).status).toBe(0);
  }, 120_000);
});
