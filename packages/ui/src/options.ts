// The flags of `jig-ui`. Pure.
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export const USAGE = `jig-ui — jig's browser UI on 127.0.0.1: live runs, history, comparison

usage: jig-ui [--port 4600] [--open] [--home dir]
  --home   the jig home whose runs are shown (default: $JIG_HOME, else ~/.jig)`;

export type CliOptions = { help: true } | { help?: false; port: number; open: boolean; runsDir: string };

/** Pure: the flags, with `home` as the jig home used without `--home`. Throws on a flag or port that cannot be used. */
export function cliOptions(argv: string[], home: string): CliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string", default: "4600" },
      open: { type: "boolean", default: false },
      home: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return { help: true };
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad --port ${values.port}`);
  return { port, open: !!values.open, runsDir: join(values.home === undefined ? home : resolve(values.home), "runs") };
}
