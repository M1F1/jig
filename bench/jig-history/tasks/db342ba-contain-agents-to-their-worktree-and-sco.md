Contain agents to their worktree and scope; guard gate code during a run

These problems came from jig's run on itself (rmx09s65q94mi). An agent
limited to edit.allow [test/**] edited plugins/mutation/mutation.ts in
its worktree. It also edited the same file in the jig checkout, by
absolute path, and both writes were allowed:

- A path allowlist only added to allow_kinds. With edit allowed, a path
  outside it fell back to the kind. Now allow is the scope for paths: a
  path outside it is not_allowed, and deny still wins inside it. The
  swarm's per-subtask files relied on this, so they now actually narrow
  the edits. Command rules keep their meaning.
- A write (edit, delete, move) outside the stage's worktree is always
  rejected (outside_worktree). That covers absolute paths, ~, and ..
  past the root. The worktree's real path counts as inside, for
  /var → /private/var.
- The plugin hash now covers every file in a plugin directory, not just
  plugin.yaml, so the fingerprint notices script changes. A check whose
  plugin changed since the run started errors instead of running.
- The prompt tells the agent it may change files only in its working
  directory, and that a path scope allows nothing else.

Shell commands can still write anywhere; a container runner will
close that. Also: the mutant-specific assertion the agent added is gone,
and the PRD logs each dogfooding run (section 16).

## Interface

The tests use these names. They are new, or their signature changed; the bodies are yours to write.

```ts
// src/permissions.ts
export function decide(perms: Permissions, allowKinds: ToolKind[], kind: string, subject: string | undefined, cwd: string | string[]): Decision

// src/plugins.ts
export type Check = {
  slot: string;
  plugin: string;
  role: "block" | "warn" | "shadow";
  visibility: "agent" | "gate" | "hidden";
  renderer: "raw" | "top_n" | "summary";
  cmd: string[];
  env: Record<string, string>;
  output: Manifest["output"];
  timeout_ms: number;
  pluginDir: string;
  pluginHash?: string;
  params: Record<string, unknown>;
  requires: Manifest["requires"];
};
export const pluginHash = (dir: string) => …
```
