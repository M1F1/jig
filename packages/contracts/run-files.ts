// The records the kernel writes next to a run's live log, in `$JIG_HOME/runs/<run>/`
// (docs/CONTRACTS.md).

/** `factory.json`: the resolved config the run used. */
export type FactoryJson = { fp?: string; topo?: string; variant?: string; factory?: string; config?: Record<string, unknown>; sources?: { file: string; hash: string }[] };

export type GraphEdge = { from: string; status: string; to: string; explicit: boolean };

/** `graph.json`: the run's workflow as a graph, written at run start. The writer adds more fields than a reader needs. */
export type GraphJson = { topo: string; start: string; stages: { id: string; harness: string }[]; edges: GraphEdge[] };

/** `run.json`: what a run was and where its work is, written when it ends. */
export type RunJson = { project: string; factory: string; variant: string; fp: string; bfp?: string; topo: string; base?: string; stages: { sha: string }[] };
