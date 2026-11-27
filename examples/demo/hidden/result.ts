// Hidden check (visibility: hidden): the agent never sees this file or its result.
// It lives next to factory.yaml, outside the stage worktree, like a holdout set.
import { join } from "node:path";

const cwd = process.argv[2];
const m = await import(join(cwd, "src/index.ts"));
process.exit(m.result === 5 ? 0 : 1);
