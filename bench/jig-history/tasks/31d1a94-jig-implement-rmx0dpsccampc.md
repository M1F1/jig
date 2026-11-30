Make it explicit and safe how an agent is billed: a subscription login (the default) or an API key. Today hermeticEnv in src/harness.ts passes ANTHROPIC_API_KEY, OPENAI_API_KEY, CODEX_API_KEY, GEMINI_API_KEY and GOOGLE_API_KEY to every agent whenever they are set in the operator's shell, so Claude Code silently switches from the user's subscription to paid API billing. Read AGENTS.md first. (1) Config: a stage (and the factory, as the default for every stage) gets an optional 'billing: subscription | api' (default subscription), in src/config.ts. It is a binding: it changes fp, never topology(); add a unit test for that. (2) Each harness adapter declares its apiKeys (the env names that switch it to API billing; claude: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN; codex: OPENAI_API_KEY, CODEX_API_KEY; antigravity/gemini: GEMINI_API_KEY, GOOGLE_API_KEY; opencode: none, it keeps its own auth). A pure function decides the env an agent gets: with billing subscription, no API key name of any adapter is passed, even if the operator's shell has it (CLAUDE_CODE_OAUTH_TOKEN is a subscription token and stays); with billing api, the adapter's own apiKeys are passed. Unit tests and a property in test/unit/properties.test.ts: under subscription, no API key name ever reaches the agent env, whatever the host env holds. (3) jig check prints, per stage, a line 'billing <subscription|api>' and fails with a hint when billing is api and none of the adapter's apiKeys is set. (4) Stats: the cost label becomes 'cost at API prices ' in renderStats and statsMarkdown (the harness reports an estimate, not a bill); update the tests that match the old label. (5) README: a short 'Billing' section. The live and telemetry stage.start events gain an optional billing field (an identifier); document it in docs/LIVE.md as an additive v1 change and add it to the Zod schema in src/telemetry.ts. Keep bun run verify green.

## Interface

The tests use these names. They are new, or their signature changed; the bodies are yours to write.

```ts
// src/check.ts
export function billingFindings(f: (item: string, ok: boolean, detail?: string) => Finding, billing: Billing, apiKeys: string[], host: Record<string, string | undefined>): Finding[]

// src/config.ts
export const billingFor = (cfg: { billing?: Billing }, stage: { billing?: Billing }): Billing => stage.bil

// src/harness.ts
export const ALL_API_KEYS: string[]
export function agentEnv(host: Record<string, string | undefined>, extra: Record<string, string>, passThrough: string[], billing: Billing, apiKeys: string[], allKeys: string[] = ALL_API_KEYS): Record<string, string>

// src/live.ts
export type LiveEvent = { ts?: number; v?: number } & (
  | { e: "run.start"; run: string; task: string; variant: string; topo: string; stages: { id: string; harness: string }[]; project: string }
  | { e: "stage.start"; stage: string; visit: number; harness: string; tools?: string[]; model?: string; model_name?: string; billing?: string }
  | { e: "turn"; stage: string; visit: number; round: number; ms: number; stop: string; tokens_in?: number; tokens_out?: number; tokens_total?: number; tokens_cached?: number; context_used?: number; context_size?: number; cost?: number }
  | { e: "tool"; src: "proxy"; stage: string; visit: number; server: string; tool: string; status: string; ms: number; bytes: number; findings?: number; calls: number; budget?: number; args?: string; summary?: string }
  | { e: "swarm.start"; stage: string; visit: number; parallel: number; agents: { id: string; subtask: string; role: string; harness: string; model?: string; task: string; files?: string[] }[] }
  | { e: "swarm.end"; stage: string; visit: number; merged: string[]; conflicts: string[]; failed: string[]; branch: string }
  | { e: "upstream"; src: "proxy"; stage: string; visit: number; server: string; status: string; tools_exposed: number; tools_total: number; ms: number }
  | { e: "agent"; stage: string; visit: number; update: any }
  | { e: "prompt"; stage: string; visit: number; round: number; text: string; why: "task" | "gates" | "notes" | "message" }
  | { e: "gate"; stage: string; visit: number; round: number; slot: string; plugin: string; visibility: string; status: string; findings: number; text?: string }
  | { e: "permission"; stage: string; visit: number; key: string; allow: boolean; subject?: string }
  | { e: "steer"; stage?: string; text: string; via: "injected" | "queued" | "resumed" | "answer" }
  | { e: "waiting"; stage: string; for: Waiting; question?: string; diff?: FileDiff[] }
  | { e: "answer"; stage: string; approve: boolean; text?: string }
…
```
