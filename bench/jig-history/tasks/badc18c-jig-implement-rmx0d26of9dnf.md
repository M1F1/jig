Record which model each stage's agent ran on. Today nothing does: a stage's options.model may be an alias (claude-agent-acp's 'sonnet' is Sonnet 5.5 today) or unset (OpenCode then uses its own default), so runs cannot be compared by model. Read AGENTS.md and docs/LIVE.md first. After session/new and after the stage options are applied (src/session.ts), take the harness's 'model' config option: its currentValue, and the display name of that value from its options list when there is one. Expose both on OpenedSession as model: {id, name?} (pure helper with unit tests: it picks the model from configOptions; no model option means undefined). Then: (1) live contract: stage.start gains optional model (the id) and model_name; document it in docs/LIVE.md as an additive v1 change; (2) stats (src/stats.ts) carry the model per stage and 'jig stats' shows it in the stage table; (3) telemetry: stage.start gains optional model, as an identifier only (the Id schema; never the display name, it is free text); (4) the swarm agents' live entries already have an optional model from options; prefer the recorded one. Integration: make test/fake-agent.ts offer a 'model' config option (e.g. values fake-small and fake-large, names 'Fake Small' and 'Fake Large'), and assert in an existing integration test that stage.start carries model and model_name and that stats show it. Keep bun run verify green.

## Interface

The tests use these names. They are new, or their signature changed; the bodies are yours to write.

```ts
// src/harness.ts
export function modelOf(configOptions: ConfigOption[]): ModelInfo | undefined

// src/live.ts
export type LiveEvent = { ts?: number; v?: number } & (
  | { e: "run.start"; run: string; task: string; variant: string; topo: string; stages: { id: string; harness: string }[]; project: string }
  | { e: "stage.start"; stage: string; visit: number; harness: string; tools?: string[]; model?: string; model_name?: string }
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
