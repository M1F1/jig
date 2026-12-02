#!/usr/bin/env bun
// `jig-ui`: start the browser UI over a jig home's runs. `jig ui` starts this.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { JIG_HOME } from "@jig/contracts/util.ts";
import { USAGE, cliOptions } from "./options.ts";
import { startUi } from "./ui.ts";

const options = (() => {
  try {
    return cliOptions(Bun.argv.slice(2), JIG_HOME);
  } catch (e) {
    console.error(`jig: ${(e as Error).message}`);
    process.exit(2);
  }
})();

if (options.help) console.log(USAGE);
else {
  const ui = startUi({ runsDir: options.runsDir, uiDir: join(import.meta.dir, "../static"), port: options.port, allowHosts: options.allowHosts });
  console.log(`jig ui: ${ui.url}  (127.0.0.1 only; ctrl-c to stop)`);
  if (options.allowHosts.length) console.log(`jig ui: also answers to ${options.allowHosts.join(", ")}`);
  if (options.open) spawn(process.platform === "darwin" ? "open" : "xdg-open", [ui.url], { stdio: "ignore", detached: true }).on("error", () => console.log("could not open a browser; open the URL yourself")).unref();
}
