// Newline-delimited JSON-RPC 2.0 over a child process's stdio.
// One implementation serves both protocols jig speaks: ACP (to agents) and MCP (to upstreams).
import { spawn } from "node:child_process";

export type RpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message: string };
};

export type RpcHandlers = {
  /** Notifications from the peer. */
  notification?: (method: string, params: any) => void;
  /** Requests from the peer; return the result or throw. */
  request?: (method: string, params: any) => unknown | Promise<unknown>;
};

export type Rpc = {
  request: <T = any>(method: string, params: unknown, timeoutMs?: number) => Promise<T>;
  notify: (method: string, params?: unknown) => void;
  close: () => Promise<void>;
  stderrTail: () => string;
  exited: () => boolean;
};

/** Split a stream of chunks into complete lines; returns a chunk handler. */
export const lineReader = (onLine: (line: string) => void) => {
  let buf = "";
  return (chunk: Buffer | string) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    lines.map((l) => l.trim()).filter(Boolean).forEach(onLine);
  };
};

export const parseMessage = (line: string): RpcMessage | null => {
  try {
    return JSON.parse(line) as RpcMessage;
  } catch {
    return null;
  }
};

export type Peer = Omit<Rpc, "close" | "stderrTail" | "exited"> & {
  /** Feed one line received from the peer. */
  onLine: (line: string) => void;
  /** Fail every pending request (the peer went away). */
  failAll: (message: string) => void;
};

/** JSON-RPC over any line transport: requests both ways, notifications both ways. */
export function createPeer(write: (line: string) => void, handlers: RpcHandlers = {}): Peer {
  const pending = new Map<number, (m: RpcMessage) => void>();
  let nextId = 1;
  const send = (m: RpcMessage) => write(`${JSON.stringify(m)}\n`);
  const failAll = (message: string) => {
    pending.forEach((r) => r({ jsonrpc: "2.0", error: { message } }));
    pending.clear();
  };
  const answer = async (m: RpcMessage) => {
    try {
      if (!handlers.request) throw new Error("unsupported");
      send({ jsonrpc: "2.0", id: m.id, result: (await handlers.request(m.method!, m.params)) ?? null });
    } catch (e) {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: (e as Error).message } });
    }
  };
  const onLine = (line: string) => {
    const m = parseMessage(line);
    if (!m) return;
    if (m.id !== undefined && !m.method) {
      const r = pending.get(Number(m.id));
      pending.delete(Number(m.id));
      r?.(m);
    } else if (m.method && m.id === undefined) handlers.notification?.(m.method, m.params);
    else if (m.method) void answer(m);
  };
  const request = <T>(method: string, params: unknown, timeoutMs = 120_000) =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: timeout after ${timeoutMs} ms`));
      }, timeoutMs) : undefined;
      pending.set(id, (m) => {
        clearTimeout(timer);
        m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result as T);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  return { request, notify: (method, params) => send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }), onLine, failAll };
}

export function spawnRpc(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env: Record<string, string>; stderr?: "keep" | "ignore" },
  handlers: RpcHandlers = {},
): Rpc {
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", opts.stderr === "ignore" ? "ignore" : "pipe"] });
  let tail = "";
  let done = false;
  const peer = createPeer((line) => {
    if (!done) child.stdin!.write(line);
  }, handlers);
  child.on("exit", () => {
    done = true;
    peer.failAll("process exited");
  });
  child.on("error", (e) => {
    done = true;
    tail += String(e.message);
    peer.failAll(`failed to start: ${e.message}`);
  });
  child.stdin!.on("error", () => {}); // a write to a process that just died: its `exit` fails the requests
  child.stderr?.on("data", (d) => (tail = (tail + d).slice(-4000)));
  child.stdout!.on("data", lineReader(peer.onLine));

  const close = async () => {
    if (done) return;
    child.stdin!.end();
    await Bun.sleep(500);
    if (!done) child.kill();
  };
  return { request: peer.request, notify: peer.notify, close, stderrTail: () => tail, exited: () => done };
}

export const ACP_CLIENT_CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
