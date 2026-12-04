// What jig-ui's project routes answer (docs/specs/ui-context.md, section 4). Types only.
import type { ContextCall } from "./context-calls.ts";
import type { Touched } from "./flows-read.ts";
import type { Flows, ProjectMap, RepoInsights, ServedStack, WikiFront } from "./project-files.ts";
import type { Moved } from "./wiki-fresh.ts";

export type ProjectRow = { name: string; repos: string[]; scanned?: string; pages: number; stale: number; stacks: string[]; runs: number };
export type PageEntry = { path: string; title: string; kind: string; moved: Moved[] };
export type Up = { id: string; stack: string; by: string; services: { name: string; address: string }[] };
export type ProjectRun = { id: string; status: string; task: string; start?: number; context_commit: string };
export type ProposalView = { id: string; page: string; title: string; text: string; run: string; stage: string; state: "waiting" | "accepted" | "rejected" };
export type ProjectView = {
  name: string;
  commit: string;
  current: boolean;
  repos: string[];
  map?: ProjectMap;
  insights: RepoInsights[];
  flows?: Flows;
  stacks: ServedStack[];
  ups: Up[];
  wiki: { index?: string; pages: PageEntry[]; proposals: ProposalView[] };
  runs: ProjectRun[];
};
/** `cites`: `repo:path:line` → the cited lines, where the repo still has them. */
export type PageView = { path: string; text: string; front?: WikiFront; moved: Moved[]; cites: Record<string, string> };
export type CommitEntry = { commit: string; ts: string; subject: string };
export type RunContext = {
  project: string;
  commit: string;
  calls: ContextCall[];
  proposals: ProposalView[];
  repo?: string;
  changed: { files: string[]; from: "diff" | "run" | "live" };
  touched: Touched[];
  system?: Flows["system"];
};
