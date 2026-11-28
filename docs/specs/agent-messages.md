# Spec: agents of a swarm talk to each other (`swarm.team`)

Status: implemented. Notes: the per-stage counts in `jig stats --json` are under `team` (the existing `messages` field counts a person's messages); the telemetry tool statuses gained `timeout` and `denied_rule`.

## Why

In a swarm, each agent works alone in its own worktree. When the API agent changes a type the UI agent depends on, the UI agent only finds out at the merge. Messages let agents coordinate while they work. How they talk is part of the topology, so the effect can be measured. For example, compare a swarm with channels to the same swarm without them, on the same task.

## Config

```yaml
build:
  swarm:
    from: analyze
    roles: {coder: {...}, writer: {...}}
    team:                        # optional: without it, agents cannot message each other (as today)
      channels: [[coder, writer], [coder, coder]]   # role pairs that may talk, both ways; omitted = every pair
      ask_timeout_s: 300         # how long team__ask waits for an answer (default 300)
      max_messages: 20           # per agent: tells, asks and answers together (default 20)
```

- The schema goes in `src/config.ts`. Reject:
  - a channel with a role the swarm does not have;
  - `ask_timeout_s` outside 10..3600;
  - `max_messages` outside 1..200.
- `team` is part of the shape: `topology()` includes whether it is on and the channels, as sorted pairs. `ask_timeout_s` and `max_messages` are bindings (fp only). Add a unit test for both, plus a property: the order of channels and of the roles in a pair does not change the topology id.

## Tools (the jig MCP proxy, for every agent of a swarm with `team`)

| tool | arguments | result |
|---|---|---|
| `team__agents` | none | the agents this one may message: `id` (as in the live log, e.g. `build/api`), `role`, the first line of its task |
| `team__tell` | `to` (an agent id, or `all` for every agent it may message), `text` | `sent to <ids>`, at once |
| `team__ask` | `to` (one agent id), `question` | the answer text, or `no answer within <n> s`. It waits for the answer. |
| `team__answer` | `id` (the ask id from the message it got), `text` | `answered` |
| `team__inbox` | none | messages this agent got and has not read through this tool yet (for harnesses without mid-turn steering) |

Rules, checked in a pure function, `messageRule(team, roles, from, to)`:
- No messages to oneself.
- Only along channels.
- At most `max_messages` per agent.
- Asks may not form a cycle that waits on itself. If A is waiting for B, then B's ask to A is rejected with a clear message ("build/ui is waiting for your answer; answer it with team__answer"), not a deadlock.

A rejected call returns an MCP error that explains why. It is never a silent drop.

## Delivery

- Every message is a new live event, `message`. Its fields are `stage` (the sender), `to`, `kind` (`tell`, `ask` or `answer`), `id` (a number, unique in the run), `reply_to?` (for an answer) and `text`. The text is content, so it stays in the local live log, as steering text does. Add it to `docs/LIVE.md` as an additive v1 change, and to `parseInput` and `jig watch` so a person sees the conversation. `jig watch` shows: `build/api → build/ui  ask #3: ...`.
- The proxy writes the event to the run's live log. The swarm in the kernel follows the live log, and delivers each message to the recipient's session through its existing `Controller.steer`. This works mid-turn where the harness supports steering. Otherwise it is queued for the next round, as a person's message is today.
- The delivered text starts with `Message from build/api`. For an ask it continues with `(ask #3; answer with team__answer({id: 3, text}))`, so the agent knows how to reply.
- `team__ask` waits in the proxy for an `answer` event with `reply_to` equal to its id, by following the live log. When the time runs out, the result is `no answer within <n> s`. The kernel tells the recipient once that the ask expired.
- When an agent ends (pass or fail) while another waits for its answer, the waiting ask ends at once with `build/api has finished without answering`.

## Measuring

- Telemetry carries numbers only. Messages are tool calls of the server `team`, already counted per stage by the proxy's `tool` span (calls, status, ms). The waiting time of an ask is the `ms` of its `team__ask` call. A timeout is the status `timeout`. Check that the server name `team` passes the telemetry schema. Never send the text, or the agent ids beyond the stage ids already allowed.
- Stats (`src/stats.ts`) per stage: `messages: {sent, received, asks, answered, timed_out}`. `jig stats` shows them in the tools line when they are not zero.

## Tests

- Unit:
  - `messageRule`: channels, self, the limit, and the wait cycle;
  - the topology of `team`;
  - reducing `message` events into stats;
  - `parseInput` and the watch rendering of a message.
- Properties:
  - topology invariance under channel order;
  - `messageRule` never allows a message outside the channels;
  - a cycle of waits is always rejected.
- Integration (`test/integration/messages.test.ts`), with the fake agent:
  - Give it markers. `TELL=<to>:<text>` calls `team__tell`. `ASK=<to>:<question>` calls `team__ask` and writes the result to its notes. When it gets a message with an ask id, it calls `team__answer` with `answer to #<id>`.
  - A swarm of two agents with a channel: one asks, the other answers. The asker's notes on its branch contain the answer, the live log has the ask and the answer, and stats count them.
  - Without `team`, there are no `team__*` tools.
  - An ask to an agent that never answers ends with `no answer within 10 s` (set `ask_timeout_s: 10`).
- Keep `bun run verify` green.

## Docs

- A README section, "Agents that talk". It covers the config, the tools, how delivery works, and how to measure the effect with an experiment (a variant with `team` vs one without).
- `examples/swarm/factory.yaml` gets a `team` with one channel, and a commented-out variant without it.
