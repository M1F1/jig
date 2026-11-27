// factory.yaml: schema, loading, variant overrides.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

export const ToolKind = z.enum(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;

export const SlotRef = z
  .object({
    plugin: z.string(),
    params: z.record(z.string(), z.unknown()).default({}),
    role: z.enum(["block", "warn", "shadow"]).optional(),
    visibility: z.enum(["agent", "gate", "hidden"]).optional(),
    renderer: z.enum(["raw", "top_n", "summary"]).optional(),
  })
  .strict();
export type SlotRef = z.infer<typeof SlotRef>;

const McpServer = z
  .object({
    command: z.string(),
    args: z.array(z.string()).default([]),
    // values: literal, "ref:env:NAME" or "ref:keychain:<service>/<account>"
    env: z.record(z.string(), z.string()).default({}),
  })
  .strict();

export const Stage = z
  .object({
    harness: z.string(), // adapter id, optionally pinned: "claude@0.113.0"
    options: z.record(z.string(), z.string()).default({}), // harness-native ACP config options (model, effort, ...)
    prose: z.string().optional(), // file with stage rules, relative to factory.yaml
    prompt: z.string(), // {task} is replaced with the task text
    mcp: z.record(z.string(), z.array(z.string())).default({}), // upstream server -> allowed tools
    allow_kinds: z.array(ToolKind).default(["read", "search"]),
    gate: z.array(z.string()).default([]), // slot paths, e.g. deterministic.types
    require: z.array(z.string()).default([]), // proxy tools that must be called, e.g. tracker__get_issue
    budget: z.record(z.string(), z.number().int().nonnegative()).default({}), // proxy tool -> max calls
    max_rounds: z.number().int().min(1).default(1),
    timeout_s: z.number().int().min(1).default(600),
  })
  .strict();
export type Stage = z.infer<typeof Stage>;

export const Factory = z
  .object({
    version: z.literal(1),
    skeleton: z.string().default("sdlc@1"),
    plugin_dirs: z.array(z.string()).default([]),
    slots: z.record(z.string(), z.record(z.string(), SlotRef)).default({}),
    mcp: z.record(z.string(), McpServer).default({}),
    workflow: z.record(z.string(), Stage),
    experiments: z
      .record(
        z.string(),
        z.object({
          variants: z.record(z.string(), z.record(z.string(), z.unknown())),
          repeats: z.number().int().min(1).default(1),
        }),
      )
      .default({}),
  })
  .strict();
export type Factory = z.infer<typeof Factory>;

export type Loaded = { cfg: Factory; dir: string; path: string; variant: string };

/** Immutable set of a dotted path, e.g. "workflow.implement.harness". */
const setIn = (obj: Record<string, unknown>, [k, ...rest]: string[], value: unknown): Record<string, unknown> => ({
  ...obj,
  [k]: rest.length ? setIn((typeof obj[k] === "object" && obj[k] !== null ? obj[k] : {}) as Record<string, unknown>, rest, value) : value,
});

type RawExperiments = Record<string, { variants?: Record<string, Record<string, unknown>> }>;

const variantOverrides = (raw: Record<string, unknown>, variant: string): Record<string, unknown> => {
  if (variant === "base") return {};
  const [exp, name] = variant.split("/");
  const o = (raw.experiments as RawExperiments | undefined)?.[exp]?.variants?.[name];
  if (!o) throw new Error(`unknown variant ${variant}`);
  return o;
};

/** Load factory.yaml; `variant` is "<experiment>/<variant>" or "base". */
export function loadFactory(path: string, variant = "base"): Loaded {
  const abs = resolve(path);
  const raw = parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
  const merged = Object.entries(variantOverrides(raw, variant)).reduce((o, [k, v]) => setIn(o, k.split("."), v), raw);
  const cfg = Factory.parse(merged);
  const badGate = Object.entries(cfg.workflow).flatMap(([id, st]) => st.gate.filter((g) => !slotRef(cfg, g)).map((g) => `stage ${id}: gate ${g} is not a slot in slots:`));
  if (badGate.length) throw new Error(badGate.join("; "));
  return { cfg, dir: dirname(abs), path: abs, variant };
}

export function slotRef(cfg: Factory, slotPath: string): SlotRef | undefined {
  const [group, name] = slotPath.split(".");
  return cfg.slots[group]?.[name];
}

export const parseHarness = (h: string) => {
  const [id, pin] = h.split("@");
  return { id, pin };
};
