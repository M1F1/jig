// The run page's feed: a run's trace at a level of detail, followed while it grows. The steps and the
// levels are the contracts' (@jig/contracts/trace.ts), the same as `jig watch` uses. Every value that
// comes from a run is put into the page as text, never as HTML.
import { limitText } from "/contracts/limits.ts";
import { addSubagent, subagentFigures, subagentName } from "/contracts/subagents.ts";
import { CATEGORIES, LEVELS, NOT_KEPT, addEvent, atLeast, categoryOf, cutLines, emptyTrace, isDone, isLevel, shows, toolEnd, toolInput, toolOutput, toolTitle } from "/contracts/trace.ts";
import { ICON, feedLine, first } from "/lib.js";

const STORE = "jig.detail"; // the chosen level, per browser
const CUT = 200; // lines of a call's input or output before "show all"
const MOST = 4000; // lines kept on the page
const LABELS = { thoughts: "thoughts", tools: "tool calls", messages: "messages", jig: "jig events" };

const stored = () => {
  try {
    const level = localStorage.getItem(STORE);
    return isLevel(level) ? level : "steps";
  } catch {
    return "steps"; // storage may be turned off
  }
};
const remember = (level) => {
  try {
    localStorage.setItem(STORE, level);
  } catch {}
};

/** The feed: `node` goes into the page, `load` takes the events so far, `add` each new one. `h` makes elements. */
export function createFeed(h) {
  let level = stored();
  let trace = emptyTrace();
  const events = []; // [event, index of its step]
  const on = new Set(CATEGORIES);
  const folds = new Map(); // calls a person opened or closed, by step
  const whole = new Set(); // blocks shown in full
  const nodes = new Map(); // the line of each step on the page (not at `raw`)
  let subs = []; // the run's subagents, at their latest
  let chosen; // the subagent whose conversation is shown; undefined: the stages' own
  const read = new Set(); // the subagents with a transcript: its updates stand for them
  const keyOf = (x) => `${x.key}/${x.id}`;
  const mine = (step) => {
    if (!chosen) return !step.sub;
    return step.sub === chosen.id && `${step.stage}.${step.visit}` === chosen.key && !(step.via && read.has(keyOf(chosen)));
  };

  const list = h("div", { class: "feed", role: "log" });
  const newer = h("button", { type: "button", class: "newer primary", onclick: () => toEnd() }, "new activity ↓");
  const notice = h("div", { class: "notice small" });
  newer.hidden = true;
  notice.hidden = true;

  const atEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const toEnd = () => {
    list.scrollTop = list.scrollHeight;
    newer.hidden = true;
  };
  list.addEventListener("scroll", () => atEnd() && (newer.hidden = true));

  // ----- one line -----
  const line = (index, cls, ...kids) => {
    const step = trace.steps[index];
    const who = step.stage?.includes("/") ? h("span", { class: "who" }, step.stage) : undefined;
    return h("div", { class: `fl ${cls}`, "data-i": index }, who, ...kids);
  };

  const block = (key, text, diff) => {
    if (!text) return undefined;
    const all = cutLines(text, Number.POSITIVE_INFINITY).lines;
    const lines = whole.has(key) ? all : all.slice(0, CUT);
    const mark = (l) => (diff && l.startsWith("+ ") ? "add" : diff && l.startsWith("- ") ? "del" : undefined);
    return h(
      "pre", { class: "block" },
      lines.map((l) => h("span", { class: mark(l) }, `${l}\n`)),
      lines.length < all.length ? h("button", { type: "button", onclick: () => { whole.add(key); draw(); } }, `show all ${all.length} lines`) : undefined,
    );
  };

  /** The subagent a call started, if any. */
  const startedBy = (step) => subs.find((x) => x.id === step.id && x.key === `${step.stage}.${step.visit}`);
  const subLink = (x) =>
    x ? h("button", { type: "button", class: "sublink", onclick: () => choose(x) }, `⤷ ${subagentName(x)} · ${[x.status, subagentFigures(x)].filter(Boolean).join(" ")}`) : undefined;

  const callLine = (step, index) => {
    const open = folds.get(step.key) ?? level === "full";
    const toggle = () => {
      folds.set(step.key, !open);
      const next = callLine(step, index);
      nodes.get(step.key).replaceWith(next);
      nodes.set(step.key, next);
    };
    const end = isDone(step) ? toolEnd(step) : "running…";
    const diff = Array.isArray(step.content) && step.content.some((c) => c?.type === "diff");
    const started = startedBy(step);
    const result = started && isDone(step) && !open ? first(toolOutput(step), 200) : "";
    return line(
      index, `tool${step.status === "failed" ? " bad" : ""}`,
      h("button", { type: "button", class: "callhead", "aria-expanded": String(open), onclick: toggle }, `${ICON[step.kind ?? "other"] ?? "•"} ${open ? toolTitle(step) : first(toolTitle(step), 160)}`, h("span", { class: "end" }, end)),
      subLink(started),
      result ? h("span", { class: "detail" }, result) : undefined,
      open && step.condensed ? h("span", { class: "detail" }, NOT_KEPT) : undefined,
      open ? block(`${step.key} in`, toolInput(step), diff) : undefined,
      open ? block(`${step.key} out`, toolOutput(step)) : undefined,
    );
  };

  const jigLine = (step, index) => {
    const e = step.event;
    const said = e.e === "prompt" && e.why === "task" ? { kind: "turn", text: "→ task sent" } : feedLine(e);
    if (!said) return undefined;
    // at `full` and above, a prompt and a gate's feedback are shown whole
    const long = atLeast(level, "full") && (e.e === "prompt" || e.e === "gate") && e.text;
    return line(index, `${said.kind}${said.bad ? " bad" : ""}`, said.text, long ? block(`${step.key} text`, e.text) : said.detail ? h("span", { class: "detail" }, said.detail) : undefined);
  };

  const stepLine = (index) => {
    const step = trace.steps[index];
    if (!mine(step) || !shows(level, step) || !on.has(categoryOf(step))) return undefined;
    switch (step.type) {
      case "tool":
        return callLine(step, index);
      case "message":
      case "thought": {
        const text = step.text || (step.omitted ? `(${step.type}, ${step.omitted} chars, not kept)` : "");
        return text ? line(index, step.type === "message" ? "text" : "thought", step.type === "thought" ? `💭 ${text}` : text) : undefined;
      }
      case "plan":
        return step.entries.length ? line(index, "thought", step.entries.map((x) => `${x.status === "completed" ? "☑" : x.status === "in_progress" ? "▣" : "☐"} ${x.content}`).join("  ")) : undefined;
      case "limit":
        return line(index, "turn", `◷ ${limitText(step.limits, step.ts ?? Date.now())}`);
      case "jig":
        return jigLine(step, index);
      default:
        return undefined;
    }
  };

  const rawLine = ([e, index]) => (mine(trace.steps[index]) && on.has(categoryOf(trace.steps[index])) ? line(index, "raw", JSON.stringify(e)) : undefined);

  const drawNotice = () => {
    const missing = atLeast(level, "steps") && trace.steps.some((s) => s.condensed);
    notice.hidden = !missing;
    notice.textContent = missing ? NOT_KEPT : "";
  };

  // ----- the whole list: the same step stays where it was -----
  function draw() {
    const stick = atEnd();
    const top = [...list.children].find((n) => n.offsetTop + n.offsetHeight > list.scrollTop);
    const anchor = top && { index: Number(top.dataset.i), above: top.offsetTop - list.scrollTop };
    nodes.clear();
    const lines = level === "raw"
      ? events.map(rawLine)
      : trace.steps.map((step, i) => {
          const node = stepLine(i);
          if (node) nodes.set(step.key, node);
          return node;
        });
    list.replaceChildren(...lines.filter(Boolean).slice(-MOST));
    drawNotice();
    if (stick) return toEnd();
    // the step that was at the top, or the next one this level shows
    const same = anchor && [...list.children].find((n) => Number(n.dataset.i) >= anchor.index);
    if (same) list.scrollTop = same.offsetTop - (Number(same.dataset.i) === anchor.index ? anchor.above : 0);
  }

  // ----- the subagents -----
  const selector = h("select", { "aria-label": "conversation", onchange: (e) => choose(subs.find((x) => keyOf(x) === e.target.value)) });
  selector.hidden = true;
  const drawSelector = () => {
    selector.hidden = !subs.length;
    selector.replaceChildren(
      h("option", { value: "" }, "main agent"),
      ...subs.map((x) => h("option", { value: keyOf(x) }, `${x.key} · ${subagentName(x)}${x.description ? ` "${first(x.description, 60)}"` : ""} · ${x.status}`)),
    );
    selector.value = chosen ? keyOf(chosen) : "";
  };
  function choose(x) {
    chosen = x;
    selector.value = x ? keyOf(x) : "";
    draw();
    toEnd();
  }

  const take = (e) => {
    if (e.e === "subagent") subs = addSubagent(subs, e);
    if (e.e === "agent" && e.sub && !e.via) read.add(`${e.stage}.${e.visit}/${e.sub}`);
    const [next, index] = addEvent(trace, e);
    trace = next;
    events.push([e, index]);
    return index;
  };

  const add = (e) => {
    const stick = atEnd();
    const index = take(e);
    if (e.e === "subagent") {
      drawSelector();
      return draw(); // the call that started it says its status
    }
    const key = trace.steps[index].key;
    const old = level === "raw" ? undefined : nodes.get(key);
    const node = level === "raw" ? rawLine([e, index]) : stepLine(index);
    if (old && node) old.replaceWith(node);
    else if (node) list.append(node);
    if (node && level !== "raw") nodes.set(key, node);
    while (list.childElementCount > MOST) list.firstElementChild.remove();
    drawNotice();
    if (!node) return;
    if (stick) toEnd();
    else newer.hidden = false;
  };

  const load = (all) => {
    all.forEach(take);
    drawSelector();
    draw();
    // the page is not laid out yet when this runs
    requestAnimationFrame(toEnd);
  };

  // ----- the controls -----
  const buttons = LEVELS.map((name) =>
    h("button", { type: "button", "aria-pressed": String(name === level), onclick: () => {
      level = name;
      remember(name);
      folds.clear();
      buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.textContent === name)));
      draw();
    } }, name));
  const filters = CATEGORIES.map((name) =>
    h("label", {}, h("input", { type: "checkbox", checked: true, onchange: (e) => { e.target.checked ? on.add(name) : on.delete(name); draw(); } }), LABELS[name]));

  const node = h("div", {},
    h("div", { class: "controls" }, h("div", { class: "levels", role: "group", "aria-label": "detail level" }, buttons), h("div", { class: "kinds small muted" }, filters), selector),
    notice,
    h("div", { class: "feedbox" }, list, newer),
  );
  /** Show one subagent's conversation, by its visit and id. */
  const show = (key, id) => choose(subs.find((x) => x.key === key && x.id === id));
  return { node, load, add, show };
}
