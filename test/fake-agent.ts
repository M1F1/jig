// A scripted ACP agent for kernel tests. It appends every prompt and steering message to NOTES.md
// in its cwd, so tests can see what reached the agent. A prompt containing SLOW works for up to
// 10 s and BRIEF for 1.5 s (until cancelled); NOSTEER makes it answer _session/steering with "method not found";
// MCP makes it call every tool of the MCP servers it was given (the jig proxy), once.
// FILE=<name> makes it write to <name> instead of NOTES.md; ESCAPE=<absolute path> tries to write
// there directly with fs (no permission request), which only works if that path is mounted.
// AGENT_ERROR=<path> fails the prompt with an agent error while that file exists.
// DELETE=<path> removes that file of its worktree; PUT=<path>:<source> overwrites one with a file.
// As an orchestrator: SUBTASKS writes a
// plan of two subtasks (dev role, files A.md and B.md), SUBTASKS_CONFLICT two that both write X.md,
// SUBTASKS_BAD an invalid plan first and a valid one when told what is wrong.
// In a swarm with `team`: TELL=<to>:<text> calls team__tell, ASK=<to>:<question> calls team__ask and
// writes the result to its notes (ANSWER: ...); a message with an ask id is answered with
// team__answer ("answer to #<id>"), unless DEAF. LONG works for 20 s (until cancelled).
// RATE_LIMIT=<fraction> sends a usage_update with a context, a cost and Claude's rate limit meta before
// it works; with LIMIT_REJECTED the limit's status is `rejected`.
// MODEL_REPORT=<id> sends a usage_update naming that model (`_meta["_claude/model"]`); MODEL_REPORT_THEN=<id> a second one.
// TRANSCRIPT=1 writes a Claude-style transcript under CLAUDE_CONFIG_DIR, call by call; PLAN=<n> sends
// `plan` updates for n items, completing one at a time. PACE=<ms> waits between those steps.
// SUBAGENTS=<n> sends an `Agent` tool call per subagent, the second one made by the first, and writes
// each one's transcript and meta.json under CLAUDE_CONFIG_DIR (NOFILES: only the calls).
// These markers are read from the agent's own part of the prompt, not from the other agents' tasks.
// NOTE=<text, URI-encoded> calls handoff__note with it (several markers: several calls);
// VERDICT=<arguments, URI-encoded JSON> calls review__verdict with them (several markers: several
// calls); with VERDICT=<a>|<b> and VERDICT_COUNT=<path>, the n-th turn that sees it uses the n-th set
// (the last one repeats). HISTORY=<tool>:<arguments, URI-encoded JSON> calls history__<tool>
// (several markers: several calls); CONTEXT=<tool>:<arguments> the same for context__<tool>. The answers go to the notes (TOOL ...).
// These stay in force for the session once seen, as an agent remembers its task: WHOAMI=<path>
// appends {pid, session, prompts, text} to it on every prompt; NOTE_ALWAYS=<text> leaves the note on
// every turn; REFUSE_RESUME rejects every prompt after the first. DIE ends the process after the reply.
// As a judge (jig's judge prompt), only the rubric is read: JUDGE_SCORES=<name>:<n>,... calls
// judge__score with them (without it the judge never calls); JUDGE_BAD_FIRST makes two invalid calls
// before, JUDGE_NEVER_VALID four; JUDGE_EDIT tries to edit; JUDGE_HANG works for 20 s (until
// cancelled); JUDGE_SEEN=<path> records what the judge got; JUDGE_MODEL=<id> names the judge's model.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createPeer, lineReader, spawnRpc } from "@jig/contracts/rpc.ts";

type McpServer = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
let servers: McpServer[] = [];

/** Connect to an MCP server and list its tools, as most harnesses do during session/new. */
async function connect(s: McpServer) {
  const rpc = spawnRpc(s.command, s.args, { env: { ...(process.env as Record<string, string>), ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) }, stderr: "ignore" });
  await rpc.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } }, 10_000);
  const { tools } = await rpc.request<{ tools: { name: string }[] }>("tools/list", {}, 10_000);
  return { rpc, tools };
}

/** Call every tool each MCP server lists, the way a harness would. */
async function callAll(update: (u: unknown) => void) {
  for (const s of servers) {
    const { rpc, tools } = await connect(s);
    for (const t of tools) {
      update({ sessionUpdate: "tool_call", toolCallId: `mcp-${t.name}`, kind: "other", title: `${s.name}_${t.name}`, status: "in_progress" });
      await rpc.request("tools/call", { name: t.name, arguments: {} }, 10_000);
      update({ sessionUpdate: "tool_call_update", toolCallId: `mcp-${t.name}`, status: "completed" });
    }
    await rpc.close();
  }
}

let notes = join(process.cwd(), "NOTES.md");
let allServers: McpServer[] = [];
let deaf = false;

/** Call one tool of the jig proxy, the way a harness would, and give its text. */
async function callProxyTool(name: string, args: Record<string, unknown>): Promise<string> {
  const s = allServers[0];
  if (!s) return "no MCP server";
  const rpc = spawnRpc(s.command, s.args, { env: { ...(process.env as Record<string, string>), ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) }, stderr: "ignore" });
  try {
    await rpc.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } }, 10_000);
    await rpc.request("tools/list", {}, 10_000);
    const r = await rpc.request<{ content: { text: string }[] }>("tools/call", { name, arguments: args }, 3_700_000);
    return r.content.map((c) => c.text).join("");
  } finally {
    await rpc.close();
  }
}

/** A message with an ask id: answer it, as the message says. */
const reactTo = async (text: string) => {
  const id = /\(ask #(\d+);/.exec(text)?.[1];
  if (id && !deaf) await callProxyTool("team__answer", { id: Number(id), text: `answer to #${id}` });
};

const plan = (text: string) => {
  const conflict = text.includes("SUBTASKS_CONFLICT");
  const bad = text.includes("SUBTASKS_BAD") && !text.includes("check (subtasks) failed");
  // SUBTASKS_ASK: a asks b, who is busy for a moment and answers; SUBTASKS_DEAF: b is busy for 20 s and never answers
  const team = text.includes("SUBTASKS_DEAF")
    ? ["FILE=A.md ASK=build/b:ping", "FILE=B.md LONG DEAF"]
    : text.includes("SUBTASKS_ASK")
      ? ["FILE=A.md ASK=build/b:ping", "FILE=B.md BRIEF"]
      : undefined;
  const subtasks = team
    ? team.map((task, i) => ({ id: i ? "b" : "a", role: "dev", task }))
    : bad
    ? [{ id: "a", role: "nobody", task: "x" }]
    : [
        { id: "a", role: "dev", task: `FILE=${conflict ? "X" : "A"}.md part a` },
        { id: "b", role: "dev", task: `FILE=${conflict ? "X" : "B"}.md part b` },
      ];
  mkdirSync(join(process.cwd(), ".jig"), { recursive: true });
  writeFileSync(join(process.cwd(), ".jig/subtasks.json"), JSON.stringify({ subtasks }));
};
/** The judge's one connection to the proxy: several calls on it, as one harness session makes them. */
async function callScore(calls: Record<string, unknown>[]): Promise<string[]> {
  const { rpc } = await connect(allServers[0]);
  try {
    const answers: string[] = [];
    for (const args of calls) {
      const r = await rpc.request<{ content: { text: string }[]; isError: boolean }>("tools/call", { name: "judge__score", arguments: args }, 10_000);
      answers.push(`${r.isError ? "error" : "ok"}: ${r.content.map((c) => c.text).join("")}`);
    }
    return answers;
  } finally {
    await rpc.close();
  }
}

/** Play the judge. Returns when the turn ends. */
async function judge(prompt: string) {
  const rubric = prompt.slice(0, prompt.indexOf("\n## Task\n"));
  const marker = (name: string) => new RegExp(`${name}=(\\S+)`).exec(rubric)?.[1];
  const seen = marker("JUDGE_SEEN");
  if (seen) appendFileSync(seen, `${JSON.stringify({ prompt, cwd: process.cwd(), model })}\n`);
  if (rubric.includes("JUDGE_HANG")) for (let i = 0; i < 400 && !cancelled; i++) await Bun.sleep(50);
  const reasons: Record<string, string> = {};
  if (rubric.includes("JUDGE_EDIT")) {
    // it asks like a harness does, and then writes anyway: neither may reach the stage's worktree
    for (const kind of ["edit", "execute", "read"]) {
      const r = await peer.request<{ outcome: { optionId?: string } }>("session/request_permission", {
        sessionId: "s1",
        toolCall: { toolCallId: kind, kind, title: `${kind} judge__score`, rawInput: { path: join(process.cwd(), "ROGUE.md"), command: "touch ROGUE.md" } },
        options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
      });
      reasons.scope = `${reasons.scope ?? ""}${kind}=${r.outcome.optionId} `;
    }
    writeFileSync(join(process.cwd(), "ROGUE.md"), "the judge was here\n");
  }
  // JUDGE_SCORES=a:5,b:1;a:3,b:3 gives the n-th session the n-th set (counted in the JUDGE_COUNT file)
  const sets = marker("JUDGE_SCORES")?.split(";");
  const count = marker("JUDGE_COUNT");
  if (count) appendFileSync(count, "x");
  const set = sets?.[count ? (readFileSync(count, "utf8").length - 1) % sets.length : 0];
  const scores = set && Object.fromEntries(set.split(",").map((p) => [p.split(":")[0], Number(p.split(":")[1])]));
  const bad = [{ scores: {} }, { scores: Object.fromEntries(Object.keys(scores || {}).map((k) => [k, 9])) }];
  const calls = [
    ...(rubric.includes("JUDGE_BAD_FIRST") ? bad : []),
    ...(rubric.includes("JUDGE_NEVER_VALID") ? [...bad, ...bad] : []),
    ...(scores ? [{ scores, reasons: { ...Object.fromEntries(Object.keys(scores).map((k) => [k, `SECRETREASON ${k}`])), ...reasons } }] : []),
  ];
  if (calls.length) {
    const answers = await callScore(calls);
    if (seen) appendFileSync(`${seen}.answers`, `${answers.join("\n")}\n`);
  }
}

/**
 * As the wiki's compiler (a prompt with "# Wiki compile:"): the n-th turn does what the n-th round of
 * `.sources/<repo>/fake-wiki.json` says (the last one repeats): `files` are written under wiki/, each of `tries` is
 * asked for as an edit and written only when allowed; the answers go to the file `log` names.
 */
let wikiTurns = 0;
async function compileWiki() {
  const sources = join(process.cwd(), ".sources");
  const file = readdirSync(sources).map((repo) => join(sources, repo, "fake-wiki.json")).find(existsSync)!;
  const script = JSON.parse(readFileSync(file, "utf8")) as { log?: string; rounds: { files?: Record<string, string>; tries?: string[] }[] };
  const round = script.rounds[Math.min(wikiTurns++, script.rounds.length - 1)];
  for (const [path, content] of Object.entries(round.files ?? {})) {
    mkdirSync(dirname(join(process.cwd(), "wiki", path)), { recursive: true });
    writeFileSync(join(process.cwd(), "wiki", path), content);
  }
  for (const path of round.tries ?? []) {
    const r = await peer.request<{ outcome: { optionId?: string } }>("session/request_permission", {
      sessionId: "s1",
      toolCall: { toolCallId: `try-${path}`, kind: "edit", title: "Edit", rawInput: { path } },
      options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
    });
    if (r.outcome.optionId === "yes") writeFileSync(resolve(path), "HACKED\n");
    if (script.log) appendFileSync(script.log, `${r.outcome.optionId} ${path}\n`);
  }
}

/** SUBAGENTS: Claude-style subagents, as calls and (without NOFILES) as files. */
async function subagents(text: string, sessionId: string) {
  const n = Number(/SUBAGENTS=(\d+)/.exec(text)?.[1] ?? 0);
  const config = process.env.CLAUDE_CONFIG_DIR;
  const dir = n && config && !text.includes("NOFILES") ? join(config, "projects", process.cwd().replace(/[/.]/g, "-"), sessionId, "subagents") : "";
  if (dir) mkdirSync(dir, { recursive: true });
  const send = (u: unknown) => peer.notify("session/update", { sessionId, update: u });
  const id = (i: number) => `toolu_${prompts}_${i}`;
  const input = (i: number) => ({ subagent_type: "Explore", description: `SECRETDESCRIPTION ${i}`, prompt: "look" });
  const parent = (i: number) => (i === 1 ? { parentToolUseId: id(0) } : {});
  for (let i = 0; i < n; i++) {
    send({ sessionUpdate: "tool_call", toolCallId: id(i), kind: "think", title: `Find ${i}`, status: "pending", rawInput: input(i), _meta: { claudeCode: { toolName: "Agent", ...parent(i) } } });
    if (!dir) continue;
    writeFileSync(join(dir, `agent-a${prompts}${i}.meta.json`), JSON.stringify({ agentType: "Explore", description: `SECRETDESCRIPTION ${i}`, toolUseId: id(i), spawnDepth: i === 1 ? 2 : 1, model: "claude-haiku-5-5", extra: true }));
    const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 };
    const content = [{ type: "text", text: "SECRETSUBTEXT" }, ...(i === 0 && n > 1 ? [{ type: "tool_use", id: id(1), name: "Agent", input: input(1) }] : [])];
    writeFileSync(join(dir, `agent-a${prompts}${i}.jsonl`), `${JSON.stringify({ type: "assistant", isSidechain: true, message: { id: `sub_${prompts}_${i}`, model: "claude-haiku-5-5", content, usage } })}\n`);
  }
  if (n) await Bun.sleep(Number(/PACE=(\d+)/.exec(text)?.[1] ?? 0));
  for (let i = n - 1; i >= 0; i--) send({ sessionUpdate: "tool_call_update", toolCallId: id(i), status: "completed", content: [{ type: "content", content: { type: "text", text: "found" } }], _meta: { claudeCode: parent(i) } });
}

/** TRANSCRIPT and PLAN: three model calls into the transcript, and a plan completed item by item. */
async function progress(text: string, sessionId: string) {
  const pace = Number(/PACE=(\d+)/.exec(text)?.[1] ?? 0);
  const send = (u: unknown) => peer.notify("session/update", { sessionId, update: u });
  const config = process.env.CLAUDE_CONFIG_DIR;
  if (text.includes("TRANSCRIPT=1") && config) {
    const dir = join(config, "projects", process.cwd().replace(/[/.]/g, "-"));
    mkdirSync(dir, { recursive: true });
    const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 };
    for (let i = 1; i <= 3; i++) {
      const line = JSON.stringify({ type: "assistant", isSidechain: i === 3, message: { id: `msg_${prompts}_${i}`, model: "fake-small", content: [{ type: "text", text: "SECRETTRANSCRIPT" }], usage } });
      appendFileSync(join(dir, `${sessionId}.jsonl`), `${line}\n${line}\n`);
      send({ sessionUpdate: "usage_update", used: 100 * i, size: 200000 });
      await Bun.sleep(pace);
    }
  }
  const n = Number(/PLAN=(\d+)/.exec(text)?.[1] ?? 0);
  for (let done = 0; n && done <= n; done++) {
    const entries = Array.from({ length: n }, (_, i) => ({ content: `item ${i + 1}`, priority: "medium", status: i < done ? "completed" : i === done ? "in_progress" : "pending" }));
    send({ sessionUpdate: "plan", entries });
    await Bun.sleep(pace);
  }
}

// what the session remembers
let prompts = 0;
let whoami: string | undefined;
let everyNote: string | undefined;
let refuseResume = false;

/** The review, handoff and history markers of a prompt, and those the session remembers. */
async function connectTools(text: string) {
  let index = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    if (text.includes("ACP_APPROVAL")) {
      const toolCallId = `exec-${prompts}-${++index}`;
      const toolCall = { toolCallId, kind: "execute" };
      peer.notify("session/update", {
        sessionId: "s1",
        update: { sessionUpdate: "tool_call", ...toolCall, _meta: { is_mcp_tool_call: true }, rawInput: { server: "jig", tool: name, arguments: args } },
      });
      const r = await peer.request<{ outcome: { optionId?: string } }>("session/request_permission", {
        sessionId: "s1", toolCall, _meta: { is_mcp_tool_approval: true },
        options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "reject" }],
      });
      if (r.outcome.optionId !== "allow") return;
    }
    appendFileSync(notes, `TOOL ${name}: ${await callProxyTool(name, args)}\n`);
  };
  everyNote = /NOTE_ALWAYS=(\S+)/.exec(text)?.[1] ?? everyNote;
  const once = [...text.matchAll(/NOTE=(\S+)/g)].map((m) => m[1]);
  for (const n of [...once, ...(everyNote ? [everyNote] : [])]) await call("handoff__note", { text: decodeURIComponent(n) });
  for (const [, tool, args] of text.matchAll(/HISTORY=(\w+):(\S+)/g)) await call(`history__${tool}`, JSON.parse(decodeURIComponent(args)));
  for (const [, tool, args] of text.matchAll(/CONTEXT=(\w+):(\S+)/g)) await call(`context__${tool}`, JSON.parse(decodeURIComponent(args)));
  // STACK=<tool>:<arguments> calls stack__<tool>
  for (const [, tool, args] of text.matchAll(/STACK=(\w+):(\S+)/g)) await call(`stack__${tool}`, JSON.parse(decodeURIComponent(args)));
  const verdicts = [...text.matchAll(/VERDICT=(\S+)/g)].map((m) => m[1].split("|"));
  if (!verdicts.length) return;
  const count = /VERDICT_COUNT=(\S+)/.exec(text)?.[1];
  if (count) appendFileSync(count, "x");
  const turn = count ? readFileSync(count, "utf8").length - 1 : 0;
  for (const sets of verdicts) await call("review__verdict", JSON.parse(decodeURIComponent(sets[Math.min(turn, sets.length - 1)])));
}

let model = "fake-small";
const modelOptions = () => [
  { id: "model", name: "Model", type: "select", currentValue: model, options: [{ value: "fake-small", name: "Fake Small" }, { value: "fake-large", name: "Fake Large" }] },
];
let cancelled = false;
let noSteer = false;
const peer = createPeer((l) => process.stdout.write(l), {
  notification: (method) => {
    if (method === "session/cancel") cancelled = true;
  },
  request: async (method, params) => {
    if (method === "initialize") return { protocolVersion: 1, agentInfo: { name: "fake", version: "1.0.0" } };
    if (method === "session/new") {
      servers = params?.mcpServers ?? [];
      allServers = servers;
      for (const s of servers) await (await connect(s)).rpc.close();
      return { sessionId: "s1", configOptions: modelOptions() };
    }
    if (method === "session/set_config_option") {
      if (params.configId === "model") model = params.value;
      return { configOptions: modelOptions() };
    }
    if (method === "_session/steering") {
      if (noSteer) throw new Error("Method not found");
      appendFileSync(notes, `STEER: ${params.prompt[0].text}\n`);
      await reactTo(params.prompt[0].text);
      return { outcome: "injected" };
    }
    if (method === "session/prompt") {
      const text: string = params.prompt.map((b: { text?: string }) => b.text ?? "").join("");
      noSteer ||= text.includes("NOSTEER");
      cancelled = false;
      // a judge session: only the rubric's markers count (the task and the diff carry the other agent's)
      if (text.startsWith("You are grading a change")) {
        await judge(text);
        // JUDGE_MODEL=<id> in the rubric: the judge names the model it ran on
        const reports = /JUDGE_MODEL=(\S+)/.exec(text.slice(0, text.indexOf("\n## Task\n")))?.[1];
        peer.notify("session/update", { sessionId: "s1", update: { sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount: 0.5, currency: "USD" }, ...(reports ? { _meta: { "_claude/model": reports } } : {}) } });
        return { stopReason: cancelled ? "cancelled" : "end_turn", usage: { inputTokens: 600, outputTokens: 100, totalTokens: 700 } };
      }
      if (wikiTurns || text.includes("# Wiki compile:")) {
        await compileWiki();
        return { stopReason: "end_turn", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } };
      }
      prompts++;
      if (refuseResume && prompts > 1) throw new Error("this session cannot continue");
      refuseResume ||= text.includes("REFUSE_RESUME");
      whoami = /WHOAMI=(\S+)/.exec(text)?.[1] ?? whoami;
      if (whoami) appendFileSync(whoami, `${JSON.stringify({ pid: process.pid, session: params.sessionId, cwd: process.cwd(), prompts, text })}\n`);
      // RATE_LIMIT=<fraction> reports usage at once, as Claude Code does mid-turn: the context, the cost and
      // the plan's limits (LIMIT_REJECTED: the limit refuses requests)
      const share = /RATE_LIMIT=([\d.]+)/.exec(text)?.[1];
      if (share) {
        const resetsAt = Math.floor(Date.now() / 1000) + 3600;
        const status = text.includes("LIMIT_REJECTED") ? "rejected" : "allowed";
        const windows = { five_hour: { utilization: Number(share), resetsAt, status }, seven_day: { utilization: 0.22, resetsAt: resetsAt + 400_000, status: "allowed" } };
        peer.notify("session/update", {
          sessionId: "s1",
          update: { sessionUpdate: "usage_update", used: 500, size: 200000, cost: { amount: 0.01, currency: "USD" }, _meta: { "_claude/rateLimit": { status, rateLimitType: "five_hour", resetsAt, unifiedWindows: windows } } },
        });
      }
      // MODEL_REPORT=<id> names the model it runs on in a usage_update, as Claude Code does (`_claude/model`);
      // with a second MODEL_REPORT_THEN=<id> it switches to that one for a second update
      for (const id of [/MODEL_REPORT=(\S+)/.exec(text)?.[1], /MODEL_REPORT_THEN=(\S+)/.exec(text)?.[1]]) {
        if (id) peer.notify("session/update", { sessionId: "s1", update: { sessionUpdate: "usage_update", used: 400, size: 200000, _meta: { "_claude/model": id } } });
      }
      await progress(text, params.sessionId);
      await subagents(text, params.sessionId);
      const broken = /AGENT_ERROR=(\S+)/.exec(text)?.[1];
      if (broken && existsSync(broken)) throw new Error("the agent crashed");
      const file = /FILE=(\S+)/.exec(text)?.[1];
      if (file) notes = join(process.cwd(), file);
      // ENV=<NAME> records whether the agent got that variable (and its value), to test what passes in
      for (const [, name] of text.matchAll(/ENV=(\w+)/g)) appendFileSync(notes, `ENV ${name}=${process.env[name] ?? "<unset>"}\n`);
      const doomed = /DELETE=(\S+)/.exec(text)?.[1];
      if (doomed) rmSync(join(process.cwd(), doomed), { force: true });
      // PUT=<path>:<absolute source> makes that file of its worktree a copy of the source
      for (const [, to, from] of text.matchAll(/PUT=([^:\s]+):(\S+)/g)) writeFileSync(join(process.cwd(), to), readFileSync(from));
      const outside = /ESCAPE=(\S+)/.exec(text)?.[1];
      if (outside) {
        // Edge: a shell-free write outside the worktree; a container makes it land nowhere on the host
        try {
          writeFileSync(outside, `ESCAPED: ${text.replaceAll("\n", " | ")}\n`);
        } catch {
          // blocked: the run must still finish normally
        }
      }
      if (text.includes("SUBTASKS") || text.includes("check (subtasks) failed")) plan(text);
      const update = (u: unknown) => peer.notify("session/update", { sessionId: "s1", update: u });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking about the task." } });
      update({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "edit", title: "Edit NOTES.md", status: "in_progress" });
      appendFileSync(notes, `PROMPT: ${text.replaceAll("\n", " | ")}\n`);
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      if (text.includes("MCP") && servers.length) {
        await callAll(update);
        servers = []; // once
      }
      // the team markers: only this agent's own part of the prompt (the others' tasks are listed after it)
      const own = text.split("Other agents work on these")[0];
      deaf ||= own.includes("DEAF");
      for (const [, to, what] of own.matchAll(/TELL=([^:\s]+):(\S+)/g)) appendFileSync(notes, `TELL ${to}: ${await callProxyTool("team__tell", { to, text: what })}\n`);
      for (const [, to, what] of own.matchAll(/ASK=([^:\s]+):(\S+)/g)) appendFileSync(notes, `ANSWER: ${await callProxyTool("team__ask", { to, question: what })}\n`);
      await reactTo(text);
      await connectTools(own);
      if (text.includes("DIE")) setTimeout(() => process.exit(0), 20); // after the reply below is written
      const work = own.includes("LONG") ? 400 : text.includes("SLOW") ? 200 : text.includes("BRIEF") ? 30 : 0; // × 50 ms, until cancelled
      for (let i = 0; i < work && !cancelled; i++) await Bun.sleep(50);
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: cancelled ? "Stopped." : "Done." } });
      update({ sessionUpdate: "usage_update", used: 1000, size: 200000, cost: { amount: 0.0123, currency: "USD" } }); // cumulative, in USD, as Claude Code reports it
      return { stopReason: cancelled ? "cancelled" : "end_turn", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } };
    }
    throw new Error(`Method not found: ${method}`);
  },
});
process.stdin.on("data", lineReader(peer.onLine));
