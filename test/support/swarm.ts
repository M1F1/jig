// Config builders shared by the swarm tests.
import { resolveFactory } from "../../src/flow/config.ts";

export const SW = (roles: Record<string, unknown> = { dev: {} }) => ({ from: "analyze", roles, parallel: 2 });

export const raw = (extra: Record<string, unknown> = {}, swarm: Record<string, unknown> = SW()) => ({
  version: 1,
  workflow: {
    analyze: { harness: "fake", prompt: "{task}", allow_kinds: ["read", "edit"], max_rounds: 2 },
    build: { harness: "fake", prompt: "Do your part.", allow_kinds: ["read", "edit"], swarm, ...extra },
  },
});
export const resolve = (r: Record<string, unknown>) => {
  const x = resolveFactory(r);
  if (!x.cfg) throw new Error(x.problems.join("; "));
  return x.cfg;
};
