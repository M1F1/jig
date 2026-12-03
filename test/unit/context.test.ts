// The context module's pure rules (docs/specs/context.md): parsers, classification, markers, analyses,
// relations, the tool answers and flow init's gates.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { OVERVIEW_LIMIT, answerContext, contextSection, contextToolNames } from "../../src/context/answers.ts";
import { type Commit, cochange, fixes, hotspots, people, staleDocs } from "../../src/context/analysis.ts";
import { type Command, classify, nodeManager, parseGitlabCi, parseJustfile, parseMakefile, parsePackageJson, parsePyproject, parseWorkflow } from "../../src/context/commands.ts";
import { argvOf, chooseGates, contextFactory } from "../../src/context/gates.ts";
import { authorId, parseLog, parseLsFiles, parseReviewComments } from "../../src/context/gitlog.ts";
import { buildInsights, itemsOf } from "../../src/context/insights.ts";
import { type Facts, buildRepoMap, languages } from "../../src/context/map.ts";
import { markersOf } from "../../src/context/markers.ts";
import { parseProject, repoIdFor, validName } from "../../src/context/project.ts";
import { mentions, packageDeps, parseRemote, sameOrigin, sharedDirs } from "../../src/context/relations.ts";
import { type ProjectMap, insightsDiff, renderInsights, renderMap, renderMermaid } from "../../src/context/render.ts";

const DAY = 86_400;
const NOW = 1_800_000_000;

describe("command parsers", () => {
  test("a Makefile: phony and plain targets, includes, and what is not a target", () => {
    const text = [
      ".PHONY: lint test",
      "include common.mk",
      "-include missing.mk",
      "CC := gcc",
      "VERSION ?= 1",
      "%.o: %.c",
      "\t$(CC) -c $<",
      "lint:",
      "\truff check .",
      "test: build",
      "\t@pytest -q",
      "build:",
      "\tpython -m build",
      "all: lint test",
      "\techo done",
    ].join("\n");
    const cs = parseMakefile(text, (p) => (p === "common.mk" ? "typecheck:\n\tmypy .\n" : undefined));
    expect(cs.map((c) => [c.name, c.kind])).toEqual([["typecheck", "typecheck"], ["lint", "lint"], ["test", "test"], ["build", "build"], ["all", "other"]]);
    expect(cs.find((c) => c.name === "lint")).toMatchObject({ run: "make lint", found: "Makefile:8" });
    expect(cs.find((c) => c.name === "typecheck")?.found).toBe("common.mk:1");
  });

  test("a Makefile's include cycle ends", () => {
    expect(parseMakefile("include a.mk\nx:\n", () => "include a.mk\ny:\n").map((c) => c.name)).toContain("x");
  });

  test("package.json scripts get the lockfile's manager; the name and dependencies are read", () => {
    const text = JSON.stringify({ name: "@acme/web", scripts: { test: "vitest run", lint: "eslint .", "typecheck": "tsc --noEmit", ci: "npm run lint && npm test", dev: "vite", notstring: 3 }, dependencies: { react: "1" }, devDependencies: { vitest: "1" } });
    const p = parsePackageJson(text, nodeManager(["bun.lock", "package.json"]));
    expect(p.name).toBe("@acme/web");
    expect(p.depends).toEqual(["react", "vitest"]);
    expect(p.commands.map((c) => [c.run, c.kind])).toEqual([["bun run test", "test"], ["bun run lint", "lint"], ["bun run typecheck", "typecheck"], ["bun run ci", "other"], ["bun run dev", "other"]]);
    expect(nodeManager(["pnpm-lock.yaml"])).toBe("pnpm");
    expect(nodeManager(["yarn.lock"])).toBe("yarn");
    expect(nodeManager([])).toBe("npm");
    expect(parsePackageJson("{ not json").commands).toEqual([]);
  });

  test("a justfile's recipes", () => {
    const cs = parseJustfile("set shell := ['bash']\nversion := '1'\n\ntest *args:\n  pytest {{args}}\n@lint:\n  ruff check\n");
    expect(cs.map((c) => [c.run, c.kind, c.found])).toEqual([["just test", "test", "justfile:4"], ["just lint", "lint", "justfile:6"]]);
  });

  test("a pyproject with poetry: the manager, the tools it configures, the names", () => {
    const t = Bun.TOML.parse(`
[tool.poetry]
name = "Acme_Server"
[tool.poetry.dependencies]
python = "^3.11"
fastapi = "*"
[tool.poetry.group.dev.dependencies]
Pytest = "*"
[tool.ruff]
line-length = 100
[tool.mypy]
strict = true
[tool.pytest.ini_options]
addopts = "-q"
[tool.poe.tasks]
serve = "uvicorn app:app"
`) as Record<string, any>;
    const p = parsePyproject(t);
    expect(p.manager).toBe("poetry");
    expect(p.name).toBe("acme-server");
    expect(p.depends).toEqual(["fastapi", "pytest"]);
    expect(p.commands.map((c) => [c.run, c.kind])).toEqual([
      ["poetry run ruff check .", "lint"], ["poetry run ruff format --check .", "format"], ["poetry run mypy .", "typecheck"], ["poetry run pytest", "test"], ["poe serve", "other"],
    ]);
  });

  test("a pyproject of the project table, with uv", () => {
    const t = Bun.TOML.parse(`[project]\nname = "a.b"\ndependencies = ["requests>=2", "Click[extra] ; python_version>'3'"]\n[project.optional-dependencies]\ndev = ["black"]\n[tool.uv]\n`) as Record<string, any>;
    const p = parsePyproject(t);
    expect(p).toMatchObject({ manager: "uv", name: "a-b", depends: ["requests", "click", "black"] });
  });

  test("a GitHub workflow: triggers, matrix jobs, and the run steps that are commands", () => {
    const text = `
name: ci
on:
  push:
  pull_request:
jobs:
  test:
    strategy:
      matrix:
        python: ["3.11", "3.12"]
    steps:
      - uses: actions/checkout@v4
      - run: pip install -e .
      - run: |
          ruff check .
          echo hello
          pytest -q \\
            --maxfail=1
  types:
    steps:
      - run: mypy src
`;
    const w = parseWorkflow(text, ".github/workflows/ci.yml");
    expect(w.ci).toEqual({ file: ".github/workflows/ci.yml", triggers: ["push", "pull_request"], jobs: ["test", "types"] });
    expect(w.commands.map((c) => [c.run, c.kind])).toEqual([["ruff check .", "lint"], ["pytest -q --maxfail=1", "test"], ["mypy src", "typecheck"]]);
    expect(parseWorkflow("on: push\njobs: [", "x.yml").commands).toEqual([]);
    expect(parseWorkflow("on: push\njobs:\n  a:\n    steps:\n      - run: make test\n", "x.yml").ci.triggers).toEqual(["push"]);
  });

  test("a GitLab file: the jobs with a script", () => {
    const g = parseGitlabCi("stages: [test]\nvariables:\n  A: b\nunit:\n  script:\n    - pytest\n    - echo done\n");
    expect(g.ci.jobs).toEqual(["unit"]);
    expect(g.commands.map((c) => c.kind)).toEqual(["test"]);
  });
});

describe("classification", () => {
  test("by name where clear, else by text; narrow kinds before wide ones", () => {
    expect(classify("lint", "")).toBe("lint");
    expect(classify("test:unit", "")).toBe("test");
    expect(classify("check", "mypy .")).toBe("typecheck");
    expect(classify("ruff format", "")).toBe("format");
    expect(classify("", "ruff check .")).toBe("lint");
    expect(classify("arch", "depcruise src")).toBe("arch");
    expect(classify("", "tach check")).toBe("arch");
    expect(classify("build", "")).toBe("build");
    expect(classify("deploy", "kubectl apply")).toBe("other");
  });
});

describe("marker comments", () => {
  test("Python: a comment, not a string or a docstring", () => {
    const text = ['x = "# TODO not a comment"', "y = 1  # FIXME real one", '"""', "NOTE: in a docstring", '"""', "# Don't remove this", "z = '#HACK'"].join("\n");
    expect(markersOf("a.py", text)).toEqual([
      { line: 2, tag: "FIXME", text: "FIXME real one" },
      { line: 6, tag: "DONT", text: "Don't remove this" },
    ]);
  });

  test("TypeScript: line and block comments, not strings or template literals", () => {
    const text = ["const a = 'x // TODO nope';", "// NOTE: keeps order", "/* WARNING: slow", " * and IMPORTANT too */", `const t = \`// XXX $\{1}\`;`, "const r = /a/; // HACK for r"].join("\n");
    expect(markersOf("a.ts", text).map((m) => [m.line, m.tag])).toEqual([[2, "NOTE"], [3, "WARNING"], [6, "HACK"]]); // "and IMPORTANT" does not start its line
  });

  test("shell: # starts a comment only after whitespace; $# is not one", () => {
    const text = ['echo "$# args" # TODO count them', `echo $\{#x} FIXME`, "# WHY: because", 'echo "# NOTE: string"'].join("\n");
    expect(markersOf("run.sh", text).map((m) => [m.line, m.tag])).toEqual([[1, "TODO"], [3, "WHY"]]);
  });

  test("other files give nothing, and a marker must be a whole word", () => {
    expect(markersOf("a.bin", "// TODO x")).toEqual([]);
    expect(markersOf("a.ts", "// NOTES and TODOS are not markers")).toEqual([]);
    expect(markersOf("Makefile", "# Do not run in CI")[0]?.tag).toBe("DONT");
  });

  test("property: a marker is never found inside a string", () => {
    fc.assert(
      fc.property(fc.constantFrom("TODO", "FIXME", "NOTE", "HACK"), fc.stringMatching(/^[a-z ]{0,10}$/), (tag, pad) => {
        expect(markersOf("a.ts", `const s = "${pad}// ${tag} ${pad}";`)).toEqual([]);
        expect(markersOf("a.py", `s = "${pad}# ${tag} ${pad}"`)).toEqual([]);
      }),
    );
  });
});

const commit = (hash: string, daysAgo: number, author: string, subject: string, ...files: string[]): Commit => ({ hash, ts: NOW - daysAgo * DAY, author, subject, files });

describe("analyses over commits", () => {
  const commits: Commit[] = [
    ...Array.from({ length: 5 }, (_, i) => commit(`p${i}`, 10 + i, i % 2 ? "ann" : "bob", "change pair", "src/a.py", "src/b.py")),
    commit("a1", 20, "ann", "edit a alone", "src/a.py"),
    commit("old", 400, "cy", "old doc", "docs/guide.md", "src/c.py"),
    commit("fx", 30, "ann", "Fix crash in c", "src/c.py"),
    commit("rv", 25, "bob", 'Revert "Fix crash in c"', "src/c.py"),
    commit("big", 15, "ann", "format everything", ...Array.from({ length: 40 }, (_, i) => `gen/f${i}.py`)),
  ];

  test("hotspots count recent and all commits, most recent first", () => {
    const h = hotspots(commits, NOW).code;
    expect(h[0]).toEqual({ path: "src/a.py", recent: 6, total: 6 });
    expect(h.find((x) => x.path === "src/c.py")).toEqual({ path: "src/c.py", recent: 2, total: 3 });
    expect(h.map((x) => x.path).indexOf("src/b.py")).toBe(1);
    expect(h.length).toBeLessThanOrEqual(20);
    expect(hotspots(commits, NOW, new Set(["src/a.py"])).code.map((x) => x.path)).toEqual(["src/a.py"]);
  });

  test("co-change: pairs in 5 or more commits, with how often each moves alone; a huge commit says nothing", () => {
    expect(cochange(commits).code).toEqual([{ a: "src/a.py", b: "src/b.py", together: 5, aAlone: 1, bAlone: 0 }]);
    expect(cochange(commits.slice(0, 4)).code).toEqual([]);
    expect(cochange(commits, undefined, 1).code.some((p) => p.a.startsWith("gen/"))).toBe(false);
  });

  test("fixes and reverts, by top-level directory", () => {
    const f = fixes(commits);
    expect(f.reverts).toEqual([{ hash: "rv", subject: 'Revert "Fix crash in c"' }]);
    expect(f.fixCommits).toBe(1);
    expect(f.fixes).toEqual([{ dir: "src", fixes: 1, commits: 9 }]);
  });

  test("people: counts per directory, no names", () => {
    const p = people(commits);
    expect(p.find((x) => x.dir === "src")).toEqual({ dir: "src", people: 3, topShare: 0.44 });
    expect(JSON.stringify(p)).not.toContain("ann");
  });

  test("stale docs: older than 90 days while code beside them changed since", () => {
    const cs = [commit("d", 200, "a", "docs", "pkg/README.md", "other/NOTES.md"), commit("c", 10, "a", "code", "pkg/x.py")];
    expect(staleDocs(cs, NOW)).toEqual([{ path: "pkg/README.md", last: NOW - 200 * DAY, codeChanged: 1 }]);
    expect(staleDocs([commit("d", 20, "a", "docs", "pkg/README.md"), commit("c", 10, "a", "code", "pkg/x.py")], NOW)).toEqual([]);
  });

  test("property: hotspots never exceed 20, are sorted, and co-change counts fit the commit counts", () => {
    const files = ["a", "b", "c", "d", "e"];
    fc.assert(
      fc.property(fc.array(fc.record({ d: fc.integer({ min: 0, max: 900 }), fs: fc.subarray(files, { minLength: 1 }) }), { maxLength: 40 }), (rows) => {
        const cs = rows.map((r, i) => commit(`h${i}`, r.d, "x", "s", ...r.fs));
        const h = hotspots(cs, NOW).code;
        h.forEach((x, i) => i && expect([h[i - 1].recent >= x.recent]).toEqual([true]));
        cochange(cs, undefined, 1).code.forEach((c) => {
          expect(c.together + c.aAlone).toBe(cs.filter((x) => x.files.includes(c.a)).length);
          expect(c.together + c.bAlone).toBe(cs.filter((x) => x.files.includes(c.b)).length);
        });
      }),
    );
  });
});

describe("relations", () => {
  test("a remote is host and path, without credentials", () => {
    expect(parseRemote("git@github.com:acme/server.git")).toEqual({ host: "github.com", path: "acme/server" });
    expect(parseRemote("https://user:secret@GitHub.com/acme/server.git/")).toEqual({ host: "github.com", path: "acme/server" });
    expect(parseRemote("ssh://git@host.example:2222/a/b")).toEqual({ host: "host.example", path: "a/b" });
    expect(parseRemote("/some/local/path")).toBeUndefined();
  });

  test("same origin: clones of one remote, and how far apart", () => {
    const remote = { host: "h", path: "a/b" };
    const s = sameOrigin([
      { id: "one", remotes: [remote], hashes: new Set(["1", "2", "3"]) },
      { id: "two", remotes: [remote], hashes: new Set(["1", "2", "3", "4", "5"]) },
      { id: "other", remotes: [{ host: "h", path: "a/c" }], hashes: new Set(["1"]) },
      { id: "none", hashes: new Set(["1"]) },
    ]);
    expect(s).toEqual([{ a: "one", b: "two", remote: "h/a/b", aAhead: 0, bAhead: 2, differ: 0, drifted: [] }]);
  });

  test("shared directories: identical, differing and one-sided files; common names are descended", () => {
    const a = new Map([["contract/api.json", "1"], ["contract/types.json", "2"], ["contract/old.json", "9"], ["src/app/main.py", "5"], ["src/lib.py", "6"], ["README.md", "7"]]);
    const b = new Map([["contract/api.json", "1"], ["contract/types.json", "3"], ["contract/new.json", "8"], ["src/app/main.py", "4"], ["README.md", "7"]]);
    expect(sharedDirs([{ id: "a", files: a }, { id: "b", files: b }])).toEqual([
      { a: "a", b: "b", dir: "contract", identical: 1, differ: 1, onlyA: 1, onlyB: 1, drifted: ["contract/types.json"] },
      { a: "a", b: "b", dir: "src/app", identical: 0, differ: 1, onlyA: 0, onlyB: 0, drifted: ["src/app/main.py"] },
    ]);
    expect(sharedDirs([{ id: "a", files: a }, { id: "b", files: b }], () => true)).toEqual([]);
  });

  test("package dependencies compare names the way pip does; mentions skip what is a dependency already", () => {
    const repos = [
      { id: "cli", publishes: ["acme-cli"], depends: ["Acme_Server_Client", "click"], texts: ["Talks to github.com/acme/server and acme-docs"], remote: { host: "github.com", path: "acme/cli" } },
      { id: "client", publishes: ["acme-server-client"], depends: [], texts: ["README of the client"] },
      { id: "server", publishes: ["acme-docs"], depends: [], texts: [], remote: { host: "github.com", path: "acme/server" } },
    ];
    const deps = packageDeps(repos);
    expect(deps).toEqual([{ from: "cli", to: "client", via: "Acme_Server_Client" }]);
    expect(mentions(repos, deps)).toEqual([{ from: "cli", to: "server", via: "acme-docs" }]);
  });
});

describe("git output", () => {
  test("the log and the file list", () => {
    const out = `\x01h1\x02100\x02Ann@x.com\x02fix: a\x02b\0\n\0a.py\0b.py\0\x01h2\x02200\x02bob@x.com\x02second\0\0`;
    expect(parseLog(out)).toEqual([
      { hash: "h1", ts: 100, author: authorId("ann@x.com"), subject: "fix: a\x02b", files: ["a.py", "b.py"] },
      { hash: "h2", ts: 200, author: authorId("bob@x.com"), subject: "second", files: [] },
    ]);
    expect(authorId("ANN@x.com ")).toBe(authorId("ann@x.com"));
    expect(authorId("ann@x.com")).not.toContain("ann");
    expect([...parseLsFiles("100644 abc 0\ta b.py\x00160000 def 0\tsub\x00100755 123 0\tx.sh\x00")]).toEqual([["a b.py", "abc"], ["x.sh", "123"]]);
  });

  test("review comments keep file and line", () => {
    const r = parseReviewComments([{ path: "a.py", line: 3, body: "  use\nthe cache " }, { body: "" }, { path: "b.py", original_line: 9, body: "why?" }, { body: "general" }], 12, "api");
    expect(r).toEqual([
      { pr: 12, path: "a.py", line: 3, text: "use the cache", source: "api:a.py:3 (PR #12)" },
      { pr: 12, path: "b.py", line: 9, text: "why?", source: "api:b.py:9 (PR #12)" },
      { pr: 12, text: "general", source: "api (PR #12)" },
    ]);
    expect(parseReviewComments({}, 1, "x")).toEqual([]);
  });
});

/** Facts for a small Python repo, in memory. */
const facts = (files: Record<string, string>, extra: Partial<Facts> = {}): Facts => ({
  head: "a".repeat(40),
  branch: "main",
  files: Object.keys(files),
  read: (p) => files[p],
  toml: (t) => Bun.TOML.parse(t) as Record<string, any>,
  remotes: [{ name: "origin", url: "git@github.com:acme/cli.git" }],
  commits: [commit("c1", 5, "ann", "init", ...Object.keys(files))],
  ...extra,
});

describe("the map and the insights", () => {
  const files = {
    "pyproject.toml": '[project]\nname = "acme-cli"\ndependencies = ["acme-server-client"]\n[tool.ruff]\n[tool.pytest.ini_options]\n',
    Makefile: ".PHONY: check\ncheck:\n\truff check .\ntest:\n\tpytest\n",
    "AGENTS.md": "# Rules\nNever touch the lockfile by hand.\n",
    "tach.toml": "",
    ".github/workflows/ci.yml": "on: [push]\njobs:\n  t:\n    steps:\n      - run: pytest\n",
    Dockerfile: "FROM python",
    ".python-version": "3.12",
    "src/app.py": "# TODO: split this\nx = 1\n",
  };
  const m = buildRepoMap("cli", "/r/cli", facts(files), NOW);

  test("everything the spec lists is found", () => {
    expect(m.languages).toEqual([{ language: "Python", files: 1 }]);
    expect(m.manifests).toEqual([{ file: "pyproject.toml", manager: "other" }]);
    expect(m.docs).toEqual(["AGENTS.md"]);
    expect(m.archRules).toEqual(["tach.toml"]);
    expect(m.ci).toEqual([{ file: ".github/workflows/ci.yml", triggers: ["push"], jobs: ["t"] }]);
    expect(m.containers).toEqual(["Dockerfile"]);
    expect(m.devEnv).toEqual([".python-version"]);
    expect(m.remote).toEqual({ host: "github.com", path: "acme/cli", name: "origin" });
    expect(m.activity).toEqual({ commits: 1, releases: 0,first: "2027-01-10", last: "2027-01-10", active90: true });
    expect(m.publishes).toEqual(["acme-cli"]);
    expect(m.depends).toEqual(["acme-server-client"]);
    expect(m.commands.map((c) => `${c.kind}:${c.run}`)).toEqual([
      "lint:ruff check .", "format:ruff format --check .", "test:pytest", "lint:make check", "test:make test", "test:pytest",
    ]);
  });

  test("insights carry their sources, and render without names", () => {
    const i = buildInsights("cli", facts(files), NOW);
    expect(i.markers).toEqual([{ tag: "TODO", path: "src/app.py", line: 1, text: "TODO: split this", source: "cli:src/app.py:1" }]);
    expect(itemsOf(i).every((x) => x.source.length > 0)).toBe(true);
    const text = renderInsights([i]);
    expect(text).toContain("TODO: split this — cli:src/app.py:1");
    expect(text).not.toContain("ann");
    expect(insightsDiff(undefined, i)[0]).toContain("new insights");
    expect(insightsDiff(i, i)).toEqual([]);
  });

  test("MAP.md and the diagram name the repos and their relations", () => {
    const pm: ProjectMap = { name: "acme", repos: [m], sameOrigin: [{ a: "cli", b: "cli-2", remote: "github.com/acme/cli", aAhead: 0, bAhead: 2, differ: 0, drifted: [] }], shared: [], dependsOn: [{ from: "cli", to: "srv", via: "acme-server-client" }], mentions: [] };
    const md = renderMap(pm);
    expect(md).toContain("# Project acme");
    expect(md).toContain("clones of github.com/acme/cli");
    expect(md).toContain("- lint: `ruff check .`");
    expect(renderMap({ ...pm, sameOrigin: [], dependsOn: [] })).toContain("No relations found");
    expect(renderMermaid(pm)).toContain("cli -->|depends on acme-server-client| srv");
    expect(languages(["a.py", "b.py", "c.ts", "README"])).toEqual([{ language: "Python", files: 2 }, { language: "TypeScript", files: 1 }]);
  });
});

describe("project file", () => {
  test("names, ids and the servers' env names", () => {
    expect(["acme", "a-b_1"].every(validName)).toBe(true);
    expect(["", "A", "1a", "a b", "../x"].some(validName)).toBe(false);
    expect(repoIdFor("/code/My Repo/", [])).toBe("my-repo");
    expect(repoIdFor("/code/cli", ["cli", "cli-2"])).toBe("cli-3");
    const ok = parseProject("name: acme\nrepos:\n  - {id: cli, path: /r/cli}\nmcp:\n  tracker: {command: npx, args: [-y, x@1], env: [TRACKER_TOKEN]}\n");
    expect(ok.project?.mcp.tracker.env).toEqual(["TRACKER_TOKEN"]);
    expect(parseProject("name: acme\nmcp:\n  t: {command: x, env: [\"TOKEN=abc\"]}\n").problems[0]).toContain("never a value");
    expect(parseProject("name: Bad").problems).not.toEqual([]);
  });
});

describe("the tools", () => {
  const m = buildRepoMap("cli", "/r/cli", facts({ "AGENTS.md": "x", "src/app.py": "# NOTE: order matters here\n" }), NOW);
  const data = {
    mapMd: "# Project acme\n\n## cli\nbuild with make\n",
    map: { name: "acme", repos: [m], sameOrigin: [], shared: [], dependsOn: [], mentions: [] } as ProjectMap,
    insights: [buildInsights("cli", facts({ "src/app.py": "# NOTE: order matters here\n# FIXME: later\n", "lib/x.py": "# HACK: y\n" }), NOW)],
    docs: [{ repo: "cli", file: "AGENTS.md", text: "Never touch the lockfile.\nRun make test." }],
  };

  test("overview is cut at 8 KB; repo needs a known id", () => {
    expect(answerContext(data, "overview", {}).text).toBe(data.mapMd);
    const big = answerContext({ ...data, mapMd: "é".repeat(OVERVIEW_LIMIT) }, "overview", {}).text;
    expect(Buffer.byteLength(big)).toBeLessThan(OVERVIEW_LIMIT + 40);
    expect(big).toContain("[cut at 8 KB]");
    expect(answerContext(data, "repo", { repo: "cli" }).text).toContain("## cli");
    expect(answerContext(data, "repo", { repo: "nope" })).toMatchObject({ ok: false, text: expect.stringContaining("cli") });
  });

  test("insights filter by repo, path prefix and kind, and limit", () => {
    const all = answerContext(data, "insights", { kind: "marker" }).text.split("\n");
    expect(all).toHaveLength(3);
    expect(answerContext(data, "insights", { kind: "marker", path: "src/" }).text.split("\n")).toHaveLength(2);
    expect(answerContext(data, "insights", { kind: "marker", limit: 1 }).text).toContain("(2 more");
    expect(answerContext(data, "insights", { kind: "marker", path: "zzz" }).text).toBe("no insight matches");
    expect(answerContext(data, "insights", { kind: "weather" }).ok).toBe(false);
    expect(answerContext(data, "insights", { limit: 0 }).ok).toBe(false);
    expect(answerContext(data, "insights", { repo: "zzz" }).ok).toBe(false);
  });

  test("search is whole-word, over the map, the insights and the docs, best first", () => {
    const r = answerContext(data, "search", { query: "lockfile" }).text;
    expect(r).toBe("doc cli:AGENTS.md:1: Never touch the lockfile.");
    expect(answerContext(data, "search", { query: "lock" }).text).toBe("nothing found");
    expect(answerContext(data, "search", { query: "order matters" }).text).toContain("[marker] NOTE: order matters here — cli:src/app.py:1");
    expect(answerContext(data, "search", { query: "make", limit: 1 }).text.split("\n")).toHaveLength(1);
    expect(answerContext(data, "search", { query: "  " }).ok).toBe(false);
    expect(answerContext(data, "nothing", {}).ok).toBe(false);
  });

  test("the prompt section: the first 40 lines and the tool names", () => {
    const s = contextSection("acme", Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n"));
    expect(s).toContain("## Project context");
    expect(s).toContain("line 40");
    expect(s).not.toContain("line 41");
    expect(s).toContain(contextToolNames().join(", "));
    expect(contextToolNames()).toEqual(["context__overview", "context__repo", "context__insights", "context__search", "context__wiki", "context__flows", "context__wiki_propose"]);
  });
});

describe("flow init's gates", () => {
  const c = (name: string, kind: Command["kind"], found: string, run = `make ${name}`): Command => ({ name, run, kind, found });

  test("lint, typecheck, arch and test, in that order; project task files before CI; watchers and fixers are left out", () => {
    const commands = [
      c("test:watch", "test", "package.json", "npm run test:watch"),
      c("test", "test", "package.json", "npm run test"),
      c("pytest", "test", ".github/workflows/ci.yml", "pytest -q"),
      c("lint", "lint", "Makefile:3"),
      c("lint:fix", "lint", "package.json", "npm run lint:fix"),
      c("types", "typecheck", "Makefile:9"),
      c("build", "build", "Makefile:1"),
      c("fmt", "format", "Makefile:2"),
    ];
    const { chosen, left } = chooseGates(commands);
    expect(chosen.map((x) => [x.gate, x.command.run])).toEqual([["lint", "make lint"], ["typecheck", "make types"], ["test", "npm run test"]]);
    expect(left.map((x) => x.command.run).sort()).toEqual(["make build", "make fmt", "npm run lint:fix", "npm run test:watch", "pytest -q"]);
    expect(left.every((x) => x.why.length > 0)).toBe(true);
  });

  test("no command of a kind, no gate", () => {
    expect(chooseGates([c("build", "build", "Makefile")]).chosen).toEqual([]);
    expect(chooseGates([]).left).toEqual([]);
  });

  test("the factory: one implement stage with the context, the command plugin and the gates in order", () => {
    const { chosen } = chooseGates([c("test", "test", "Makefile"), c("lint", "lint", "Makefile")]);
    const f = contextFactory({ project: "acme", harness: "claude", chosen, prose: "x.prose.md" });
    expect(f.workflow.implement).toMatchObject({ harness: "claude", context: "acme", prose: "x.prose.md", gate: ["quality.lint", "quality.test"] });
    expect(f.slots.quality?.lint).toEqual({ plugin: "command", params: { cmd: ["make", "lint"] }, visibility: "agent" });
    expect(argvOf("pytest -q")).toEqual(["pytest", "-q"]);
    expect(argvOf("ruff check . && pytest")).toEqual(["sh", "-c", "ruff check . && pytest"]);
  });
});
