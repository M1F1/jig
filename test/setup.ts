import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.JIG_HOME = mkdtempSync(join(tmpdir(), "jig-test-home-"));
// never the operator's transcripts (docs/specs/live-progress.md)
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "jig-test-claude-"));
process.env.JIG_FAKE_AGENT = join(import.meta.dir, "fake-agent.ts");
