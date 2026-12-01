import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Loaded, resolveFactory } from "../../src/flow/config.ts";
import { behaviourFingerprint, fingerprint, withoutShadow } from "../../src/flow/fingerprint.ts";
import type { Plugin } from "../../src/flow/plugins.ts";

const dir = mkdtempSync(join(tmpdir(), "jig-fp-"));
["a", "b"].forEach((name) => writeFileSync(join(dir, `${name}.md`), `## Criteria\n- clear: ${name}\n`));

const plugin = (id: string, role: "block" | "warn" | "shadow", visibility: "agent" | "gate" | "hidden" = "gate") =>
  [id, { dir: "", hash: `hash-${id}`, manifest: { id, version: "1", defaults: { role, visibility } } } as unknown as Plugin] as const;
const PLUGINS = new Map([plugin("command", "block"), plugin("meter", "shadow"), plugin("tool", "shadow", "agent")]);

type Slots = Record<string, Record<string, unknown>>;
const loadedFrom = (slots: Slots, workflow: Record<string, unknown>): Loaded => {
  const r = resolveFactory({ version: 1, slots, workflow });
  if (!r.cfg || r.problems.length) throw new Error(r.problems.join("; "));
  return { cfg: r.cfg, dir, path: join(dir, "factory.yaml"), variant: "base" };
};
const loaded = (slots: Slots, gate: string[]) => loadedFrom(slots, { implement: { harness: "fake", prompt: "{task}", gate } });
const fp = (l: Loaded) => fingerprint(l, PLUGINS);
const bfp = (l: Loaded) => behaviourFingerprint(l, PLUGINS);

const types = { plugin: "command" };
const judge = (rubric: string, samples = 1) => ({ plugin: "judge", role: "shadow", params: { harness: "fake", rubric, samples } });
const PLAIN = loaded({ v: { types } }, ["v.types"]);
const reviewed = (ref: unknown, gate = ["v.types", "v.review"]) => loaded({ v: { types, review: ref } }, gate);

describe("the behaviour fingerprint", () => {
  test("equals fp without shadow slots", () => {
    expect(bfp(PLAIN)).toBe(fp(PLAIN));
    const warned = loaded({ v: { types: { plugin: "command", role: "warn" } }, empty: {} }, ["v.types"]);
    expect(bfp(warned)).toBe(fp(warned));
    expect(withoutShadow(warned.cfg, PLUGINS)).toBe(warned.cfg);
  });

  test("ignores a shadow slot's params, its rubric and its place in a gate list", () => {
    const all = [
      reviewed(judge("a.md")),
      reviewed(judge("a.md", 3)),
      reviewed(judge("b.md")),
      reviewed(judge("a.md"), ["v.review", "v.types"]),
      reviewed(judge("a.md"), ["v.types"]),
    ];
    expect(all.map(bfp)).toEqual(all.map(() => fp(PLAIN)));
    expect(new Set(all.map(fp)).size).toBe(all.length);
  });

  test("a group of shadow slots alone goes with them", () => {
    const l = loaded({ v: { types }, m: { size: { plugin: "meter" } } }, ["v.types", "m.size"]);
    expect(bfp(l)).toBe(fp(PLAIN));
    expect(fp(l)).not.toBe(fp(PLAIN));
  });

  test("the role in effect counts: the slot's own, else the plugin's default", () => {
    // a judge without a role is shadow
    expect(bfp(reviewed({ plugin: "judge", params: { harness: "fake", rubric: "a.md" } }))).toBe(fp(PLAIN));
    expect(bfp(reviewed({ plugin: "meter" }))).toBe(fp(PLAIN));
    expect(bfp(reviewed({ plugin: "identity", role: "shadow" }))).toBe(fp(PLAIN));
    [{ plugin: "meter", role: "block" }, { plugin: "identity" }, { plugin: "missing" }].forEach((ref) => {
      const l = reviewed(ref);
      expect(bfp(l)).toBe(fp(l));
    });
  });

  test("changes with a slot that is not shadow, and when a role changes from shadow to block", () => {
    expect(bfp(loaded({ v: { types: { plugin: "command", params: { x: 1 } } } }, ["v.types"]))).not.toBe(bfp(PLAIN));
    const block = reviewed({ ...judge("a.md"), role: "block" });
    expect(bfp(block)).not.toBe(bfp(reviewed(judge("a.md"))));
    expect(bfp(block)).toBe(fp(block));
    expect(bfp(reviewed({ ...judge("b.md"), role: "block" }))).not.toBe(bfp(block));
  });

  test("keeps a shadow check the agent can call", () => {
    [{ plugin: "command", role: "shadow", visibility: "agent" }, { plugin: "tool" }].forEach((ref) => {
      const l = reviewed(ref);
      expect(bfp(l)).toBe(fp(l));
    });
    expect(bfp(reviewed({ plugin: "tool", visibility: "hidden" }))).toBe(fp(PLAIN));
  });

  test("leaves shadow slots out of a swarm role's gate", () => {
    const swarm = (slots: Slots, gate: string[]) =>
      loadedFrom(slots, {
        plan: { harness: "fake", prompt: "p" },
        build: { harness: "fake", prompt: "b", swarm: { from: "plan", roles: { dev: { gate } } } },
      });
    const without = swarm({ v: { types } }, ["v.types"]);
    const withMeter = swarm({ v: { types, size: { plugin: "meter" } } }, ["v.size", "v.types"]);
    expect(bfp(withMeter)).toBe(fp(without));
    expect(withoutShadow(withMeter.cfg, PLUGINS).workflow.build.swarm!.roles.dev.gate).toEqual(["v.types"]);
  });
});
