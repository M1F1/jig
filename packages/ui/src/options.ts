// The flags of `jig-ui`. Pure.
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export const USAGE = `jig-ui — jig's browser UI on 127.0.0.1: live runs, history, comparison

usage: jig-ui [--port 4600] [--open] [--home dir] [--allow-host host[:port]]...
  --home        the jig home whose runs are shown (default: $JIG_HOME, else ~/.jig)
  --allow-host  a further Host the UI answers to, such as the name a local HTTPS proxy
                (tailscale serve) gives it; the server still listens on 127.0.0.1 only`;

export type CliOptions = { help: true } | { help?: false; port: number; open: boolean; runsDir: string; allowHosts: string[] };

/** Pure: the flags, with `home` as the jig home used without `--home`. Throws on a flag or port that cannot be used. */
export function cliOptions(argv: string[], home: string): CliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string", default: "4600" },
      open: { type: "boolean", default: false },
      home: { type: "string" },
      "allow-host": { type: "string", multiple: true, default: [] },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return { help: true };
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad --port ${values.port}`);
  const allowHosts = values["allow-host"] ?? [];
  for (const h of allowHosts) if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(h)) throw new Error(`bad --allow-host ${h}: a host name, with an optional port`);
  return { port, open: !!values.open, runsDir: join(values.home === undefined ? home : resolve(values.home), "runs"), allowHosts };
}
