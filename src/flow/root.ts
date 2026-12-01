// Where jig itself is installed: its plugins, its package.json, its node_modules and the scripts it
// starts (the MCP proxy, the subtask gate, the UI).
import { join } from "node:path";

export const JIG_ROOT = join(import.meta.dir, "../..");
