# Spec: the harness's subagents, counted and shown (`subagents`)

Status: implemented. It builds on `docs/specs/live-progress.md` and `docs/specs/ui-context.md`.

Where the build differs from the text below, or settles what it leaves open:

**Placement**
- The pure functions are `packages/contracts/subagents.ts`; adding the subagents' transcripts to the totals is in `usage.ts`. The tailing and emitting is in `src/flow/usage-run.ts`.

**Finding them**
- A subagent's `id` is the id of the tool call that started it (`meta.toolUseId`), so the call and the files are one record. A meta file without it is named by its agent id and has no `tool_call`.
- The files are read on the same timer as the session's transcript, not watched. Subagent files that were there when a visit started are left out unless their transcript grows.
- A subagent ends with its call's result (the ACP update, or the parent's transcript) or with `finished: true` in its meta file. One still running when the visit ends is `failed`. A background subagent whose call returns at once is said to be `done` then.

**Harnesses that name a parent** (read from the adapters' code, not checked against real runs)
- Claude Code's ACP adapter marks a subagent's updates with `_meta.claudeCode.parentToolUseId`, and sends its tool calls but not its text or thoughts. jig writes those as `agent` events with `sub` and `via: "acp"`. A reader shows them only for a subagent that has no transcript. They no longer appear in the stage's own feed, and are not read for its todo list or token estimate.
- No parent is read from any other harness. For them a subagent is its tool call: no conversation, no tokens. Codex's adapter has child sessions of its own, which jig does not read.

**Tokens**
- Claude Code's reported turn total covers the main agent's loop only (its adapter says so). So `usage.drift` compares the session's transcript alone with it, not the transcripts together.
- So once a turn has ended, a visit's `tokens` leave the subagents out, as the harness reports them. Their tokens are shown beside: `subagent_tokens`, the stats line and the UI's panel. The live figure, while a turn runs, includes them.

**Records**
- `subagent` has the visit's fields and the record; `ms` only once it has ended.
- A type that is not an identifier has its other characters replaced by `_` in `subagent_types`.
- The metrics computed after a run leave the transcripts' updates out, so that no call counts twice.

**Showing it**
- The stage tile shortens a long stage name to fit the count. A swarm agent's subagents are not on its swarm's tile; they are in the feed's selector.
- `jig watch` prints the start line once the type or description is known.
- `/subagents` also works in `jig steer` and in editors. Editors are not sent the transcripts' updates.
- A containerised stage's files are inside the container, so only the calls are seen.
- Nothing here was checked against a real Claude Code session, and the UI's tree, timeline and selector were not tried in a browser.

## Why

A coding agent may start subagents of its own: Claude Code's `Agent`/`Task` tool (types such as `Explore` or `general-purpose`), or OpenCode's `task`. Today jig shows a stage as one tile, `implement`. A person cannot see:
- that the stage started subagents, or how many;
- what each one was asked, which model it ran on, or how long it took;
- what each one said and did.

There is also a fault. Claude Code writes each subagent's conversation to its own file, `<config dir>/projects/<encoded cwd>/<sessionId>/subagents/agent-<agentId>.jsonl`. Next to it is `agent-<agentId>.meta.json`:

```json
{"agentType": "Explore", "description": "Find the tests", "toolUseId": "toolu_…", "spawnDepth": 1, "model": "claude-haiku-5-5", "finished": true}
```

The session's own file holds no line of a subagent (checked on 2026-12-04 on a real session with ten subagents: no `isSidechain` lines). The live tokens of `live-progress.md` read only the session's file, so they leave out every subagent's tokens.

"Subagent" here means an agent the harness starts inside one stage. jig's own swarm agents are not subagents.

## 1. Finding subagents

- **Claude:**
  - **The files:** the kernel watches `<session dir>/subagents/` next to the transcript it already tails.
    - Each `agent-*.meta.json` that appears is a subagent.
    - Its `.jsonl` is tailed as the session's file is: by size, only new bytes.
  - **The link:** `toolUseId` joins the subagent to the ACP `tool_call` that started it, whose `toolCallId` is the same id.
  - **The parent:** a subagent whose `toolUseId` is a tool call of another subagent's transcript is that subagent's child. `spawnDepth` agrees.
- **Other harnesses:** a `tool_call` whose title or name is a known subagent tool (`Agent`, `Task`, `task`, `spawn_agent`) is a subagent. Its type and description are read from the call's input where they are there. Its end is the call's end. There is no conversation, unless the harness sends updates that name the call as their parent (`_meta` with a parent tool call id). The build records which harnesses do.
- Unknown fields of `meta.json` are ignored. A missing file or a line that does not parse is skipped, never an error of the run.

## 2. Records

- **A live event, `subagent`** (`docs/LIVE.md`): `{stage, visit, id, parent?, tool_call, type?, description?, model?, depth, status: "running" | "done" | "failed", ms?, in, out, cache_read, cache_write, calls}`.
  - It is written when the subagent starts, when its status changes, and with its token totals at most every 5 s.
  - `description` is content: it is cut at 200 characters, and it is never sent to telemetry.
- **The subagent's conversation:**
  - **The transcript's lines become events:** `agent` events with `sub: <id>`, in the same shape as the main agent's ACP updates:
    - assistant text → `agent_message_chunk`;
    - thinking → `agent_thought_chunk`;
    - `tool_use` → `tool_call` with its title and input;
    - `tool_result` → `tool_call_update` with its status and content.
  - **Same rules as the main agent's updates:**
    - they are condensed, or kept, by the run's trace mode;
    - they stay in the run's directory;
    - they are never sent to telemetry.
  - **This reverses one rule of `live-progress.md`:** there, a transcript's text was never copied. Now a subagent's text is copied into the run's own log, as the main agent's text already is, because the user asked to read it. jig still never writes to a transcript, and reads only the files of the session it started.
- **Tokens:**
  - **The visit's live totals** (`usage`) add every subagent's transcript, each model call counted once by `message.id`.
  - **At the turn's end:** the drift check of `live-progress.md` compares the transcripts together, the session's and the subagents', with the reported total. The build records whether Claude Code's reported total includes subagents.
  - **`stage.end`** gains, as numbers only:
    - `subagents`: the count;
    - `subagent_tokens`: their total tokens;
    - `subagent_types`: the count per type, as identifiers only, which are the harness's own type names, cut at 40 characters, at most 16 of them.

    jig-telemetry is changed by hand.

## 3. Showing it

- **UI, the run graph:**
  - A stage tile with subagents shows a count: `implement · 3 subagents`.
  - The tile can be opened into a tree: the stage, its subagents under it, and their children under them. Each subagent node shows:
    - its type and description;
    - its model;
    - its status (running, done, failed);
    - its time and its tokens.
  - Running ones are drawn live.
  - Several subagents running at once are drawn side by side. A timeline under the tree shows when each ran.
- **UI, the conversation:**
  - Clicking a subagent opens its conversation in the feed, with the same renderer as the stage's.
  - A selector above the feed switches between the main agent and each subagent.
  - In the main agent's feed, the tool call that started a subagent links to it, and shows the subagent's status and the result it returned.
- **UI, the stats panel:** the subagents' share of the tokens.
- **`jig watch`:**
  - At level `steps` and above, it prints a line when a subagent starts and when it ends:
    - `⤷ Explore "Find the tests" (haiku)`;
    - `⤶ Explore done 42s 120k tokens`.
  - At `status`, the run line shows the number running.
  - `/subagents` lists them.
- **`jig trace show <run> --subagents`** prints the tree. `--sub <id>` prints one subagent's conversation.
- **`jig stats`** shows subagents per visit: their count, their tokens and their types.

## Code

- **Pure** (`packages/contracts`, as the UI and watch need it):
  - parsing `meta.json`;
  - turning transcript lines into update events;
  - the subagent tree from events;
  - the reducer changes;
  - the formatting for watch, stats and the UI.
- **Kernel:** watching the subagents directory, tailing, emitting `subagent` and the `sub` updates. Extend `src/flow/usage-run.ts`.
- **Adapters:** UI, watch, trace show, stats.
- `packages/ui` still imports only `@jig/contracts`. Update `docs/LIVE.md` and `docs/CONTRACTS.md`.

## Tests

- **Unit:**
  - `meta.json` parsing, including unknown and missing fields;
  - transcript lines to updates (text, thinking, tool use and result, a partial last line);
  - tokens summed over the session and the subagents, each `message.id` once;
  - the tree with a nested subagent;
  - linking by `toolUseId`;
  - the fallback from a subagent tool call without files;
  - the formatting.
- **Property:** the tree and the totals do not depend on the order in which the files' bytes are read.
- **Integration:**
  - The fake agent gains `SUBAGENTS=<n>`. It sends an `Agent` tool call per subagent and writes a subagent file and its `meta.json` under the test's `CLAUDE_CONFIG_DIR` (one of them nested).
  - A run then shows:
    - `subagent` events (running, then done);
    - `sub` updates;
    - live totals that include the subagents;
    - `stage.end.subagents`;
    - the UI's answer for the run, with the tree.
  - A run with a subagent tool call and no files still shows the node.
- Keep `bun run verify` green.
