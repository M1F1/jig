// The agent's todo list (docs/specs/live-progress.md): how a plan update or a todo tool is read, and
// how the list is written for a person. Pure and without imports, as the browser runs it too. The
// item texts are content: they stay in the local live log.

export type TodoStatus = "pending" | "in_progress" | "completed";
export type Todo = { text: string; status: TodoStatus; priority?: string };

export const TODO_CUT = 200;
const TOOLS = new Set(["todowrite", "todo_write", "update_plan"]);

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const cut = (s: string) => (s.length > TODO_CUT ? `${s.slice(0, TODO_CUT - 1)}…` : s);
const statusOf = (v: unknown): TodoStatus => (v === "completed" || v === "in_progress" ? v : "pending");

const itemsOf = (list: unknown[]): Todo[] =>
  list.flatMap((x): Todo[] => {
    const r = record(x);
    const text = r?.content ?? r?.text ?? r?.step;
    if (!r || typeof text !== "string") return [];
    return [{ text: cut(text), status: statusOf(r.status), ...(typeof r.priority === "string" ? { priority: r.priority } : {}) }];
  });

/** Pure: the list a session/update carries: a `plan`, or a call of a known todo tool with a list in its input. */
export function todosOfUpdate(update: unknown): { from: "plan" | "tool"; items: Todo[] } | undefined {
  const u = record(update);
  if (!u) return undefined;
  if (u.sessionUpdate === "plan") return Array.isArray(u.entries) ? { from: "plan", items: itemsOf(u.entries) } : undefined;
  if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return undefined;
  const names = [u.name, u.title, record(record(u._meta)?.claudeCode)?.toolName];
  if (!names.some((n) => typeof n === "string" && TOOLS.has(n.toLowerCase()))) return undefined;
  const input = record(u.rawInput);
  const list = [input?.todos, input?.plan, input?.items].find(Array.isArray);
  return list ? { from: "tool", items: itemsOf(list) } : undefined;
}

export const sameTodos = (a: Todo[], b: Todo[]) => JSON.stringify(a) === JSON.stringify(b);
export const todoCount = (items: Todo[]) => ({ done: items.filter((i) => i.status === "completed").length, total: items.length });
/** Pure: `3/7`. */
export const todoRatio = (items: Todo[]) => `${todoCount(items).done}/${items.length}`;

export const todoMark = (s: TodoStatus) => (s === "completed" ? "✓" : s === "in_progress" ? "▶" : "☐");
export const todoLine = (i: Todo) => `${todoMark(i.status)} ${i.text}`;
/** Pure: the items that are new or whose state changed. */
export const changedTodos = (before: Todo[], after: Todo[]) => after.filter((i) => !before.some((b) => b.text === i.text && b.status === i.status));

/** A visit's latest list, and when each completed item was first seen completed. */
export type TodoList = { key: string; stage: string; visit: number; items: Todo[]; completed: { text: string; ts?: number }[] };

/** Pure: the lists of a run's visits, from its `todos` events, in order of first appearance. */
export function todoLists(events: { e: string; ts?: number; stage?: string; visit?: number; items?: unknown }[]): TodoList[] {
  const lists = new Map<string, TodoList>();
  for (const e of events) {
    if (e.e !== "todos" || !Array.isArray(e.items)) continue;
    const items = e.items as Todo[];
    const key = `${e.stage}.${e.visit}`;
    const done = new Set(items.filter((i) => i.status === "completed").map((i) => i.text));
    const kept = (lists.get(key)?.completed ?? []).filter((c) => done.has(c.text));
    const fresh = [...done].filter((t) => !kept.some((c) => c.text === t)).map((text) => ({ text, ...(e.ts !== undefined ? { ts: e.ts } : {}) }));
    lists.set(key, { key, stage: e.stage ?? "", visit: e.visit ?? 1, items, completed: [...kept, ...fresh] });
  }
  return [...lists.values()];
}

/** Pure: lists as text: a header per visit, then every item. */
export const renderTodos = (lists: { key: string; items: Todo[] }[]) =>
  lists.length ? lists.map((l) => `${l.key}  todo ${todoRatio(l.items)}\n${l.items.map((i) => `  ${todoLine(i)}\n`).join("")}`).join("") : "no todo list\n";
