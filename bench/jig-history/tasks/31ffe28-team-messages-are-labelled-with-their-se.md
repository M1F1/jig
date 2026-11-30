Team messages are labelled with their sender; run.start records task_id; an unknown cost is never the best

Found reviewing jig ui in a browser: a delivered team message read as the
person's own (you: ...), a run without a reported cost was starred as the
cheapest, and the UI guessed task ids from the text, wrong for --task-id.
steer gains from, run.start gains task_id (both additive v1). Each fix has
a test that fails without it.

## Interface

The tests use these names. They are new, or their signature changed; the bodies are yours to write.

```ts
// src/live.ts
export type LiveEvent = { ts?: number; v?: number } & (
  | { e: "run.start"; run: string; task: string; task_id?: string; variant: string; topo: string; stages: { id: string; harness: string }[]; project: string }
  | { e: "stage.start"; stage: string; visit: number; harness: string; tools?: string[]; model?: string; model_name?: string; billing?: string }
  | { e: "turn"; stage: string; visit: number; round: number; ms: number; stop: string; tokens_in?: number; tokens_out?: number; tokens_total?: number; tokens_cached?: number; context_used?: number; context_size?: number; cost?: number }
  | { e: "tool"; src: "proxy"; stage: string; visit: number; server: string; tool: string; status: string; ms: number; bytes: number; findings?: number; calls: number; budget?: number; args?: string; summary?: string }
  | { e: "message"; src?: "proxy"; stage: string; visit: number; to: string; kind: MessageKind; id: number; reply_to?: number; text: string }
  | { e: "swarm.start"; stage: string; visit: number; parallel: number; agents: { id: string; subtask: string; role: string; harness: string; model?: string; task: string; files?: string[] }[] }
  | { e: "swarm.end"; stage: string; visit: number; merged: string[]; conflicts: string[]; failed: string[]; branch: string }
  | { e: "upstream"; src: "proxy"; stage: string; visit: number; server: string; status: string; tools_exposed: number; tools_total: number; ms: number }
  | { e: "agent"; stage: string; visit: number; update: any }
  | { e: "prompt"; stage: string; visit: number; round: number; text: string; why: "task" | "gates" | "notes" | "message" }
  | { e: "gate"; stage: string; visit: number; round: number; slot: string; plugin: string; visibility: string; status: string; findings: number; text?: string }
  | { e: "permission"; stage: string; visit: number; key: string; allow: boolean; subject?: string }
  | { e: "steer"; stage?: string; text: string; via: "injected" | "queued" | "resumed" | "answer"; from?: string }
  | { e: "waiting"; stage: string; for: Waiting; question?: string; diff?: FileDiff[] }
…

// src/ui-data.ts
export type RunSummary = {
  id: string; start?: number; status: string; live: boolean; task: string; task_id: string; factory: string; topo: string; fp: string; variant: string;
  stages: StageSummary[];
  tokens: { in: number; out: number; cached: number; total: number };
  cost?: number;
  ms: number; rounds: number; files: number; added: number; deleted: number;
  gates: { pass: number; fail: number }; tools: number; messages: number;
};
```
