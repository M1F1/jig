// The run page's feed over a stub of the DOM: the browser's own script, built as the browser loads it
// (its imports by URL), with the contracts the server serves.
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

type Listener = (event?: unknown) => void;

/** The little of an element the feed uses. */
type El = {
  tag: string; children: (El | string)[]; attrs: Record<string, string>; on: Record<string, Listener>; dataset: Record<string, string>;
  parent?: El; hidden: boolean; textContent: string; scrollTop: number; offsetTop: number; offsetHeight: number; clientHeight: number; readonly scrollHeight: number;
  readonly childElementCount: number; readonly firstElementChild: El | string | undefined;
  setAttribute(k: string, v: string): void; addEventListener(k: string, f: Listener): void; append(...xs: (El | string)[]): void;
  replaceChildren(...xs: (El | string)[]): void; replaceWith(x: El): void; remove(): void;
};

function element(tag: string): El {
  const el: El = {
    tag, children: [], attrs: {}, on: {}, dataset: {}, hidden: false, textContent: "", scrollTop: 0, offsetTop: 0, offsetHeight: 20, clientHeight: 100,
    get scrollHeight() { return el.children.length * 20; },
    get childElementCount() { return el.children.length; },
    get firstElementChild() { return el.children[0]; },
    setAttribute: (k, v) => {
      el.attrs[k] = v;
      if (k.startsWith("data-")) el.dataset[k.slice(5)] = v;
    },
    addEventListener: (k, f) => {
      el.on[k] = f;
    },
    append: (...xs) => xs.forEach((x) => {
      if (typeof x !== "string") x.parent = el;
      el.children.push(x);
    }),
    replaceChildren: (...xs) => {
      el.children = [];
      el.append(...xs);
    },
    replaceWith: (x) => {
      const p = el.parent!;
      x.parent = p;
      p.children[p.children.indexOf(el)] = x;
    },
    remove: () => void el.parent!.children.splice(el.parent!.children.indexOf(el), 1),
  };
  return el;
}

const h = (tag: string, attrs: Record<string, unknown> = {}, ...kids: unknown[]) => {
  const el = element(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v as Listener);
    else el.setAttribute(k, String(v));
  }
  el.append(...(kids.flat().filter((x) => x !== undefined && x !== null && x !== false) as (El | string)[]));
  return el;
};

const all = (el: El): El[] => [el, ...el.children.flatMap((c) => (typeof c === "string" ? [] : all(c)))];
const textOf = (el: El | string): string => (typeof el === "string" ? el : el.children.map(textOf).join(""));

type Feed = { node: El; load: (events: unknown[]) => void; add: (event: unknown) => void };
let createFeed: (make: typeof h) => Feed;
const remembered: string[] = [];

beforeAll(async () => {
  Object.assign(globalThis, { requestAnimationFrame: (f: () => void) => f(), localStorage: { getItem: () => null, setItem: (_k: string, v: string) => remembered.push(v) } });
  const root = join(import.meta.dir, "../..");
  const built = await Bun.build({
    entrypoints: [join(root, "ui/static/feed.js")],
    plugins: [{
      name: "urls",
      setup: (b) => {
        b.onResolve({ filter: /^\/(lib\.js|contracts\/)/ }, (a) => ({ path: a.path === "/lib.js" ? join(root, "ui/static/lib.js") : join(root, "contracts", a.path.slice("/contracts/".length)) }));
      },
    }],
  });
  ({ createFeed } = await import(`data:text/javascript;base64,${Buffer.from(await built.outputs[0].text()).toString("base64")}`));
});

const at = { stage: "implement", visit: 1 };
const update = (u: Record<string, unknown>) => ({ e: "agent", ts: 1000, ...at, update: u });
const output = Array.from({ length: 230 }, (_, i) => `out ${i}`).join("\n");
const EVENTS = [
  { e: "stage.start", ts: 1, ...at, harness: "claude" },
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "a thought" } }),
  update({ sessionUpdate: "tool_call", toolCallId: "c", title: "Terminal", kind: "execute", rawInput: {} }),
];
const LATER = [
  update({ sessionUpdate: "tool_call_update", toolCallId: "c", title: "ls -a", rawInput: { command: "ls -a" } }),
  update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", rawOutput: output }),
  update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "all " } }),
  update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "done" } }),
];

describe("the run page's feed", () => {
  test("a call's line is updated in place; levels, folding and filters redraw from the events held", () => {
    const feed = createFeed(h);
    const list = () => all(feed.node).find((e) => e.attrs.class === "feed")!;
    const lines = () => list().children.map(textOf);
    const press = (level: string) => all(feed.node).find((e) => e.tag === "button" && textOf(e) === level)!.on.click();
    const buttons = (label: RegExp) => all(list()).filter((e) => e.tag === "button" && label.test(textOf(e)));

    feed.load(EVENTS);
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toBe("$ Terminalrunning…");
    LATER.forEach(feed.add);
    expect(lines().slice(1)).toEqual(["$ ls -adone 0.0s", "all done"]);

    // one call opened on its own: its input, and its output cut at 200 lines
    buttons(/ls -a/)[0].on.click();
    expect(lines()[1]).toContain("$ ls -a\n");
    expect(lines()[1]).toContain("out 199\n");
    expect(lines()[1]).not.toContain("out 200");
    buttons(/show all 230 lines/)[0].on.click();
    expect(lines()[1]).toContain("out 229\n");

    press("full");
    expect(remembered.at(-1)).toBe("full");
    expect(lines()[1]).toBe("💭 a thought");
    buttons(/ls -a/)[0].on.click(); // folded on its own
    expect(lines()[2]).toBe("$ ls -adone 0.0s");

    press("status");
    expect(lines()).toHaveLength(1);
    press("raw");
    expect(list().children.map((c) => JSON.parse(textOf(c)))).toEqual([...EVENTS, ...LATER]);

    press("full");
    const tools = all(feed.node).filter((e) => e.tag === "input")[1];
    tools.on.change({ target: { checked: false } });
    expect(lines().some((l) => l.includes("ls -a"))).toBe(false);
    expect(lines()).toHaveLength(3);
  });

  test("a condensed log says the full trace was not kept", () => {
    const feed = createFeed(h);
    feed.load([update({ sessionUpdate: "agent_message_chunk", messageId: "m", omitted: { content: 20, text: 7 } })]);
    const notice = all(feed.node).find((e) => e.attrs.class?.startsWith("notice"))!;
    expect([notice.hidden, notice.textContent]).toEqual([false, "full trace not kept (trace: keep to keep it)"]);
    expect(textOf(feed.node)).toContain("(message, 7 chars, not kept)");
  });
});
