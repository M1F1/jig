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

export function spawnRpc(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env: Record<string, string>; stderr?: "keep" | "ignore" },
  handlers: RpcHandlers = {},
): Rpc {
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", opts.stderr === "ignore" ? "ignore" : "pipe"] });
  const pending = new Map<number, (m: RpcMessage) => void>();
  let nextId = 1;
  let tail = "";
  let done = false;

  const send = (m: RpcMessage) => {
    if (!done) child.stdin!.write(JSON.stringify(m) + "\n");
  };
  const failAll = (message: string) => {
    pending.forEach((r) => r({ jsonrpc: "2.0", error: { message } }));
    pending.clear();
  };
  child.on("exit", () => {
    done = true;
    failAll("process exited");
  });
  child.on("error", (e) => {
    done = true;
    tail += String(e.message);
    failAll(`failed to start: ${e.message}`);
  });
  child.stderr?.on("data", (d) => (tail = (tail + d).slice(-4000)));

  const answer = async (m: RpcMessage) => {
    try {
      if (!handlers.request) throw new Error("unsupported");
      send({ jsonrpc: "2.0", id: m.id, result: await handlers.request(m.method!, m.params) });
    } catch (e) {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: (e as Error).message } });
    }
  };

  child.stdout!.on(
    "data",
    lineReader((line) => {
      const m = parseMessage(line);
      if (!m) return;
      if (m.id !== undefined && !m.method) {
        const r = pending.get(Number(m.id));
        pending.delete(Number(m.id));
        r?.(m);
      } else if (m.method && m.id === undefined) handlers.notification?.(m.method, m.params);
      else if (m.method) void answer(m);
    }),
  );

  const request = <T>(method: string, params: unknown, timeoutMs = 120_000) =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: timeout after ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(id, (m) => {
        clearTimeout(timer);
        m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result as T);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });

  const close = async () => {
    if (done) return;
    child.stdin!.end();
    await Bun.sleep(500);
    if (!done) child.kill();
  };

  return { request, notify: (method, params) => send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }), close, stderrTail: () => tail, exited: () => done };
}

export const ACP_CLIENT_CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
