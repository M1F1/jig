import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.JIG_HOME = mkdtempSync(join(tmpdir(), "jig-test-home-"));
process.env.JIG_FAKE_AGENT = join(import.meta.dir, "fake-agent.ts");
