// `jig context stack init` (docs/specs/stacks.md): read the project's repos, write the draft that
// stack-detect.ts makes of them into the workspace, and commit it. The repos are only read.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { NAME, workspaceDir } from "./project.ts";
import { readText, trackedFiles } from "./scan-run.ts";
import { type Draft, detectStack } from "./stack-detect.ts";
import { stackPaths } from "./stack.ts";
import { mapStacks, show, wsGit } from "./workspace-run.ts";

export function initStack(home: string, project: string, name: string, force = false): Draft & { dir: string } {
  if (!NAME.test(name)) throw new Error(`bad stack name ${name} (lowercase letters, digits, - and _, starting with a letter)`);
  const workspace = workspaceDir(home, project);
  const { stored } = show(workspace);
  const p = stackPaths(home, `${project}/${name}`);
  if (!force && (existsSync(p.def) || existsSync(p.compose))) throw new Error(`stack ${project}/${name} exists at ${p.dir} (--force writes it anew)`);
  const draft = detectStack(
    stored.map.repos.map((r) => ({ id: r.id, files: [...trackedFiles(r.path).keys()], read: (f: string) => readText(r.path, f), commands: r.commands })),
  );
  mkdirSync(p.dir, { recursive: true });
  writeFileSync(p.compose, draft.compose);
  writeFileSync(p.def, draft.stack);
  mapStacks(workspace);
  wsGit(workspace, ["add", "-A", "stacks", "map.json", "MAP.md"]);
  wsGit(workspace, ["commit", "-q", "-m", `stack: init ${name}`]);
  return { ...draft, dir: p.dir };
}
