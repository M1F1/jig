// The project wiki's pure rules (docs/specs/context-wiki.md): front matter, citations and links, the lint,
// staleness, the plan and the update, proposals and the tool answers.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { type ContextData, answerContext, contextSection } from "../../src/context/answers.ts";
import type { RepoInsights } from "../../src/context/insights.ts";
import type { ProjectMap } from "../../src/context/render.ts";
import { type FrontMatter, type Page, type Repos, addProposal, citationsOf, findingText, linksOf, lintWiki, makeProposal, movedSources, parsePage, parseProposal, renderPage, renderProposal, stampPage, withIndexEntry } from "../../src/context/wiki.ts";
import { decisionLogs, estimate, limitRefusal, partsOf, planPages, targets, wikiFactory } from "../../src/context/wiki-plan.ts";

const repos: Repos = new Map([["api", { files: new Map([["src/a.ts", "aaaa1111"], ["README.md", "bbbb2222"]]), lines: new Map([["src/a.ts", 10]]), commits: new Set(["abcdef1"]) }]]);

const front = (over: Partial<FrontMatter> = {}): FrontMatter => ({ title: "A", kind: "concept", sources: [{ repo: "api", path: "src/a.ts", blob: "aaaa" }], updated: "2026-12-02", ...over });
const page = (path: string, body = "\n## One\nIt does [api:src/a.ts:3].\n", over: Partial<FrontMatter> = {}): Page => ({ path, text: renderPage(front(over), body) });
const index = (...paths: string[]): Page => ({ path: "index.md", text: `# Index\n${paths.map((p) => `- [x](${p})`).join("\n")}\n` });
const errors = (pages: Page[], scope?: string[]) => lintWiki(pages, repos, [], scope).errors.map(findingText);

describe("pages", () => {
  test("front matter round trips, whatever the strings look like", () => {
    const text = fc.stringMatching(/^[ -~]{1,40}$/);
    fc.assert(
      fc.property(text, fc.constantFrom("1234567", "0123456", "6023e38"), (title, commit) => {
        const f = front({ title, sources: [{ repo: "api", commit }] });
        expect(parsePage(renderPage(f, "body\n"))).toEqual({ front: f, body: "body\n", problems: [] });
      }),
    );
  });

  test("citations: lines, ranges and commits; not links, not code", () => {
    expect(citationsOf("a [api:src/a.ts:3] b [api:src/a.ts:3-5] c [api@abcdef1] [text](x.md) `[api:x:1]`\n```\n[api:y:1]\n```\n")).toEqual([
      { repo: "api", path: "src/a.ts", line: 3 },
      { repo: "api", path: "src/a.ts", line: 3, end: 5 },
      { repo: "api", commit: "abcdef1" },
    ]);
  });

  test("links are relative to their page; web links and anchors are no page links", () => {
    expect(linksOf("parts/api/src.md", "[a](../../overview.md#x) [b](other.md) [c](https://x.y) [d](#here)").map((l) => l.target)).toEqual(["overview.md", "parts/api/other.md"]);
  });
});

describe("the lint", () => {
  test("a sound wiki has no error", () => {
    expect(errors([index("overview.md"), page("overview.md")])).toEqual([]);
  });

  test("each error", () => {
    expect(errors([])).toEqual(["index.md: the wiki has no index.md"]);
    const one = (p: Page) => errors([index(p.path), p]).join("\n");
    expect(one({ path: "a.md", text: "# no\n" })).toContain("no front matter");
    expect(one(page("a.md", undefined, { kind: "essay" as never }))).toContain("unknown kind essay");
    expect(one(page("a.md", undefined, { sources: [] }))).toContain("no sources");
    expect(one(page("a.md", undefined, { sources: [{ repo: "web", path: "x" }] }))).toContain("source repo web is not in the project");
    expect(one(page("a.md", undefined, { sources: [{ repo: "api", path: "nope" }] }))).toContain("source api:nope does not exist");
    expect(one(page("a.md", "\n## Bare\nno claim\n"))).toContain('section "Bare" has no citation');
    for (const [cite, why] of [["[web:a:1]", "no such repo"], ["[api:nope:1]", "no such path"], ["[api:src/a.ts:11]", "10 line(s)"], ["[api@1234567]", "no such commit"]])
      expect(one(page("a.md", `\n## S\n${cite}\n`))).toContain(why);
    expect(one(page("a.md", "\n[gone](gone.md)\n"))).toContain("dead link gone.md");
    expect(errors([index(), page("a.md")])).toContain("a.md: not in index.md");
    expect(errors([index("b.md")])).toContain("index.md: entry b.md has no page");
    expect(one(page("a.md", "x".repeat(31 * 1024)))).toContain("over 30 KB");
  });

  test("warnings: stale, orphan and a planned page missing; they do not fail", () => {
    const lint = lintWiki([index("a.md"), page("a.md", undefined, { sources: [{ repo: "api", path: "src/a.ts", blob: "0000" }] })], repos, ["overview.md"]);
    expect(lint.errors).toEqual([]);
    expect(lint.warnings.map(findingText)).toEqual(["a.md: stale: api:src/a.ts (changed)", "a.md: orphan: no other page links to it", "overview.md: planned, and missing"]);
  });

  test("outside a run's scope, what moved under a stale page only warns", () => {
    const old = page("a.md", "\n## S\n[api:gone.ts:1]\n", { sources: [{ repo: "api", path: "gone.ts", blob: "1" }] });
    expect(errors([index("a.md"), old])).toHaveLength(2);
    expect(errors([index("a.md"), old], ["b.md"])).toEqual([]);
    expect(errors([index("a.md"), old], ["a.md"])).toHaveLength(2);
  });
});

describe("staleness", () => {
  test("a changed blob, a deleted file, nothing changed; commits never move", () => {
    expect(movedSources([{ repo: "api", path: "src/a.ts", blob: "aaaa" }, { repo: "api", commit: "abcdef1" }], repos)).toEqual([]);
    expect(movedSources([{ repo: "api", path: "src/a.ts", blob: "ffff" }, { repo: "api", path: "x", blob: "1" }, { repo: "api", path: "README.md" }], repos).map((m) => m.why)).toEqual(["changed", "gone", "no blob"]);
  });

  test("stamping gives the sources the scanned blobs", () => {
    expect(parsePage(stampPage(page("a.md").text, repos, "2027-01-01")).front).toMatchObject({ updated: "2027-01-01", sources: [{ blob: "aaaa1111" }] });
    expect(stampPage("plain", repos, "2027-01-01")).toBe("plain");
  });
});

describe("the plan", () => {
  const files = ["README.md", "AGENTS.md", "DECISIONS.md", "docs/adr/1.md", "docs/adr/2.md", "package.json", "src/flow/a.ts", "src/flow/b.ts", "src/cli/c.ts", "test/t.ts", ...Array.from({ length: 10 }, (_, i) => `m${i}/x.py`)];
  const map = { name: "p", repos: [{ id: "api", commands: [{ run: "make test" }], archRules: [], manifests: [{ file: "package.json" }] }] } as unknown as ProjectMap;
  const insights = [{ id: "api", hotspots: [{ path: "src/flow/b.ts" }], markers: [{ path: "src/cli/c.ts" }] }] as unknown as RepoInsights[];
  const trees = new Map([["api", files.map((path) => ({ path, bytes: 10 }))]]);

  test("overview, the repo, up to 8 parts by code files, and the decision logs", () => {
    expect(partsOf(files)).toHaveLength(8);
    expect(partsOf(files)[0]).toEqual({ dir: "src/flow", files: 2 });
    expect(decisionLogs(files)).toEqual([{ name: "", files: ["DECISIONS.md"] }, { name: "adr", files: ["docs/adr/1.md", "docs/adr/2.md"] }]);
    const plan = planPages(map, insights, trees);
    expect(plan.map((p) => p.page).slice(0, 3)).toEqual(["overview.md", "repos/api.md", "parts/api/src-flow.md"]);
    expect(plan.map((p) => p.page).slice(-2)).toEqual(["decisions/api.md", "decisions/api-adr.md"]);
    expect(plan[2].sources).toEqual(expect.arrayContaining(["api:AGENTS.md", "api:README.md", "api:src/flow/b.ts"]));
    expect(plan[2].sources).not.toContain("api:src/cli/c.ts");
    expect(plan[1].commands).toEqual(["make test"]);
    expect(planPages(map, insights, trees, 3)).toHaveLength(3);
    expect(estimate(plan.slice(0, 1), trees)).toEqual({ pages: 1, files: 2, bytes: 20 });
  });

  test("an update takes the stale and the missing; --only narrows", () => {
    const plan = planPages(map, insights, trees, 3);
    const stale = [{ page: "concepts/x.md", moved: [{ repo: "api", path: "src/a.ts", why: "changed" as const }] }];
    const have = ["overview.md", "repos/api.md", "concepts/x.md"];
    expect(targets(plan, have, stale, { update: true }).map((t) => [t.page, t.why])).toEqual([["concepts/x.md", "stale"], ["parts/api/src-flow.md", "new"]]);
    expect(targets(plan, have, stale, { update: true, only: ["concepts/x"] }).map((t) => t.page)).toEqual(["concepts/x.md"]);
    expect(targets(plan, have, stale, { only: ["wiki/overview.md"] }).map((t) => [t.page, t.why])).toEqual([["overview.md", "asked"]]);
    expect(targets(plan, have, [], {})).toHaveLength(3);
  });

  test("the factory lets the agent edit the wiki only, or the pages of its scope", () => {
    const o = { harness: "claude", workspace: "/w", prose: ".prose.md" };
    expect(wikiFactory(o).workflow.compile.permissions.edit.allow).toEqual(["wiki/**"]);
    expect(wikiFactory({ ...o, scope: ["a.md"] }).workflow.compile.permissions.edit.allow).toEqual(["wiki/a.md", "wiki/index.md"]);
    expect(wikiFactory(o).workflow.compile.allow_kinds).not.toContain("execute");
  });

  test("above 80% of the five-hour window it refuses, until the reset", () => {
    const at = (utilization: number) => [{ harness: "claude", ts: 0, windows: [{ name: "five_hour", utilization, resets_at: 100 }] }];
    expect(limitRefusal(at(0.81), "claude@1.0.0", 50)).toContain("81%");
    expect(limitRefusal(at(0.8), "claude", 50)).toBeUndefined();
    expect(limitRefusal(at(0.9), "claude", 100)).toBeUndefined();
    expect(limitRefusal(at(0.9), "codex", 50)).toBeUndefined();
  });
});

describe("proposals", () => {
  const meta = { id: "p1", run: "r1", stage: "implement", created: "2026-12-02T00:00:00.000Z" };
  const args = { page: "concepts/flaky.md", title: "Why it flakes", text: "## Cause\nThe clock.", sources: [{ repo: "api", path: "src/a.ts" }] };

  test("checked arguments, and a file that reads back", () => {
    const p = makeProposal(args, ["api"], meta).proposal!;
    expect(parseProposal("p1", renderProposal(p))).toEqual(p);
    for (const bad of [{ page: "../x.md" }, { page: "index.md" }, { title: "" }, { text: "" }, { sources: [] }, { sources: [{ repo: "web", path: "x" }] }])
      expect(makeProposal({ ...args, ...bad }, ["api"], meta).problems).not.toEqual([]);
  });

  test("accepting adds a cited section to a new or an old page, and keeps old blobs", () => {
    const p = makeProposal(args, ["api"], meta).proposal!;
    const made = addProposal(undefined, p, repos, "2026-12-02") as { text: string };
    expect(parsePage(made.text).front).toMatchObject({ kind: "concept", sources: [{ blob: "aaaa1111" }] });
    expect(errors([index(p.page), { path: p.page, text: made.text }])).toEqual([]);
    const old = page(p.page, "\n## Old\n[api:src/a.ts:1]\n", { sources: [{ repo: "api", path: "src/a.ts", blob: "0000" }] });
    const added = (addProposal(old.text, p, repos, "2026-12-03") as { text: string }).text;
    expect(added).toContain("## Why it flakes\n\n### Cause");
    expect(parsePage(added).front?.sources).toEqual([{ repo: "api", path: "src/a.ts", blob: "0000" }]);
    expect(addProposal("no front matter", p, repos, "x")).toHaveProperty("problem");
    const idx = withIndexEntry(undefined, p.page, p.title);
    expect(withIndexEntry(idx, p.page, p.title)).toBe(idx);
  });
});

describe("the wiki in the tools", () => {
  const data = {
    mapMd: "# Project p",
    map: { name: "p", repos: [] },
    insights: [],
    docs: [],
    wiki: [
      { ...index("overview.md"), moved: [] },
      { ...page("overview.md", "\nIntro.\n\n## Billing\nInvoices are monthly [api:src/a.ts:1].\n"), moved: [{ repo: "api", path: "src/a.ts", why: "changed" }] },
    ],
  } as unknown as ContextData;

  test("a page with its freshness, the index without one, and search names the section", () => {
    expect(answerContext(data, "wiki", {}).text).toStartWith("# Index");
    expect(answerContext(data, "wiki", { page: "overview" }).text).toStartWith("[stale: its sources moved: api:src/a.ts (changed)]");
    expect(answerContext(data, "wiki", { page: "no.md" }).ok).toBe(false);
    expect(answerContext(data, "search", { query: "invoices" }).text).toContain("wiki overview.md § Billing (stale): Invoices");
    expect(contextSection("p", "map", { overview: data.wiki![1].text })).toContain("Its overview begins:\n\nIntro.");
    expect(contextSection("p", "map")).not.toContain("has a wiki");
  });
});
