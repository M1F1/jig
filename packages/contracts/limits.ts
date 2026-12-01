// Subscription limits, as a harness reports them in its `usage_update` notifications
// (docs/specs/live-usage.md): reading them, choosing the latest reading and saying it. Pure, and free
// of imports, so the browser UI runs the same code.

/** One limit window of a plan. `utilization` is a fraction of the limit; `resets_at` is in ms since the epoch. */
export type LimitWindow = { name: string; utilization: number; resets_at?: number };
export type Limits = { status?: string; windows: LimitWindow[] };
/** What a harness last said about its plan, and when. */
export type Reading = Limits & { harness: string; ts: number };
export type LimitsReader = (update: unknown) => Limits | undefined;

type Raw = Record<string, unknown>;
const record = (v: unknown): Raw | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : undefined);
const IDENTIFIER = /^[a-z][a-z0-9_]{0,40}$/i;

const windowOf = (name: unknown, w: Raw | undefined): LimitWindow[] =>
  typeof name === "string" && IDENTIFIER.test(name) && typeof w?.utilization === "number" && Number.isFinite(w.utilization)
    ? [{ name, utilization: w.utilization, ...(typeof w.resetsAt === "number" ? { resets_at: w.resetsAt * 1000 } : {}) }]
    : [];

/** Pure: Claude Code's `_meta["_claude/rateLimit"]`; nothing for an update that says nothing about limits. */
export const claudeLimits: LimitsReader = (update) => {
  const u = record(update);
  if (u?.sessionUpdate !== "usage_update") return undefined;
  const limit = record(record(u._meta)?.["_claude/rateLimit"]);
  if (!limit) return undefined;
  const unified = Object.entries(record(limit.unifiedWindows) ?? {}).flatMap(([name, w]) => windowOf(name, record(w)));
  // without the list of windows, the reading itself may describe one
  const windows = unified.length ? unified : windowOf(limit.rateLimitType, limit);
  const status = typeof limit.status === "string" && IDENTIFIER.test(limit.status) ? limit.status : undefined;
  return status === undefined && !windows.length ? undefined : { ...(status ? { status } : {}), windows };
};

/** The harnesses that report limits. `fake` is the scripted agent of the tests. */
export const LIMIT_READERS: Record<string, LimitsReader> = { claude: claudeLimits, fake: claudeLimits };

export const limitsOf = (harness: string, update: unknown): Limits | undefined =>
  Object.hasOwn(LIMIT_READERS, harness) ? LIMIT_READERS[harness](update) : undefined;

/** Pure: the latest reading of every harness (the one with the latest `ts`), by harness name. */
export const latestReadings = (readings: Reading[]): Reading[] =>
  [...readings.reduce((m, r) => (r.ts >= (m.get(r.harness)?.ts ?? -Infinity) ? m.set(r.harness, r) : m), new Map<string, Reading>()).values()].sort((a, b) =>
    a.harness.localeCompare(b.harness),
  );

const SHORT: Record<string, string> = { five_hour: "5h", seven_day: "7d" };
export const windowName = (name: string) => (Object.hasOwn(SHORT, name) ? SHORT[name] : name);
export const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;

const DAY = 86_400_000;
const two = (n: number) => String(n).padStart(2, "0");

/** Pure: a time of day (local), with the date when it is a day or more away from `now`. */
export function clock(ts: number, now: number): string {
  const d = new Date(ts);
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return Math.abs(ts - now) < DAY ? time : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
}

const windowText = (w: LimitWindow, now: number) => {
  const left = w.resets_at === undefined ? undefined : w.resets_at - now;
  const reset = left === undefined ? "" : left <= 0 ? " (reset since)" : left < DAY ? ` (resets ${clock(w.resets_at!, now)})` : "";
  return `${windowName(w.name)} ${percent(w.utilization)}${reset}`;
};

/** Pure: `limit 5h 30% (resets 16:30) · 7d 22%`. A reset a day or more ahead is left out. */
export const limitText = (l: Limits, now: number) =>
  `limit ${[...l.windows.map((w) => windowText(w, now)), ...(l.status && l.status !== "allowed" ? [l.status] : [])].join(" · ") || "unknown"}`;

/** Pure: how old a reading is, in words. */
export function age(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return s < 86_400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86_400)} d ago`;
}

/** Pure: the readings for `jig trace limits`. */
export function renderLimits(readings: Reading[], now: number): string {
  if (!readings.length) return "no limit reading yet: a harness reports its limits while it runs (Claude Code does)\n";
  return `${readings
    .map((r) =>
      [
        `${r.harness}${r.status ? `  ${r.status}` : ""}  (read ${age(now - r.ts)})`,
        ...r.windows.map((w) => `  ${w.name}  ${percent(w.utilization)}${w.resets_at === undefined ? "" : `  ${w.resets_at <= now ? "reset since" : "resets"} ${clock(w.resets_at, now)}`}`),
      ].join("\n"),
    )
    .join("\n")}\n`;
}
