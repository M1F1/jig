// Route literals (docs/specs/context-flows-tuning.md): a string in source that looks like a URL path, followed
// through one assignment and through an import of that constant, with whether it is used in a call. They find the
// requests that go through a transport no pattern knows. Pure.

export type LiteralUse = { source: string; call?: true; method?: string };
export type RouteLiteral = { path: string; file: string; line: number; source: string; uses: LiteralUse[] };

const FS_ROOT = /^\/(usr|etc|tmp|var|home|Users|opt|bin|sbin|dev|proc|sys|root|private|mnt)(\/|$)/;
const FS_EXT = /\.(json|py|ya?ml|toml|ini|cfg|conf|txt|log|csv|md|m?[jt]sx?|css|html?|sh|db|sqlite3?|env|lock|png|jpe?g|svg|ico|gif|pem|key|crt|sock|pid)$/i;
const CALLS = /^(get|post|put|patch|delete|request|send|fetch|urlopen)$/i;
const MAX_USES = 10;

/** Pure: the content of a string → the URL path it holds, or nothing; what stands before the path may be a setting. */
export function routePath(content: string): string | undefined {
  const path = content.replace(/^(?:\$?\{[^{}]*\})+/, "").replace(/\$?\{[^{}]*\}/g, "{}").split(/[?#]/)[0];
  if (!/^(?:\/[A-Za-z0-9_{}:.-]+){2,}\/?$/.test(path) || FS_ROOT.test(path) || FS_EXT.test(path.replace(/\/$/, ""))) return undefined;
  // a path of parameters only (`f"{kind}/{name}/{version}"`) says nothing of where it goes
  if (!path.split("/").some((s) => s && !/^(\{\}|:\w+)$/.test(s))) return undefined;
  return path;
}

/** Pure: whether the end of `code` (up to an expression) is inside the arguments of a call that sends. */
export function callAround(code: string): { call?: true; method?: string } {
  const bare = code.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "''");
  let depth = 0;
  for (let i = bare.length - 1; i >= 0; i--) {
    if (bare[i] === ")") depth++;
    else if (bare[i] === "(") {
      if (depth > 0) {
        depth--;
        continue;
      }
      const name = /([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\s*$/.exec(bare.slice(0, i))?.[1];
      if (name && CALLS.test(name)) return { call: true, ...(/^(get|post|put|patch|delete)$/i.test(name) ? { method: name.toUpperCase() } : {}) };
    }
  }
  return {};
}

const isComment = (line: string) => /^\s*(#|\/\/|\*|\/\*)/.test(line);
const isImport = (line: string) => /^\s*(import\b|from\s+\S+\s+import\b|export\s+(\*|\{)[^=]*\bfrom\b)/.test(line);
const codeBefore = (lines: string[], i: number, at: number) => [...lines.slice(Math.max(0, i - 3), i), lines[i].slice(0, at)].join("\n");

export type LiteralFile = { file: string; text: string; imports: string[] /* the repo files it imports */ };

/**
 * Pure: the route literals of a repo's source files. `skip` holds the sources (`repo:file:line`) whose literal is no
 * evidence of a call to another service: route definitions, and calls to the repo's own service.
 */
export function routeLiterals(repo: string, files: LiteralFile[], skip: { routes: ReadonlySet<string>; self: ReadonlySet<string> }): RouteLiteral[] {
  const lines = new Map(files.map((f) => [f.file, f.text.split("\n")]));
  const src = (file: string, i: number) => `${repo}:${file}:${i + 1}`;
  // a call's argument may be on the line after it
  const isSelf = (file: string, i: number) => skip.self.has(src(file, i)) || (skip.self.has(src(file, i - 1)) && /\(\s*$/.test(lines.get(file)![i - 1] ?? ""));
  const usesOf = (file: string, name: string, defined: number | undefined): (LiteralUse & { self: boolean })[] =>
    lines.get(file)!.flatMap((l, i) => {
      if (i === defined || isComment(l) || isImport(l)) return [];
      const at = new RegExp(`(?<![\\w$])${name}(?![\\w$])`).exec(l)?.index;
      return at === undefined ? [] : [{ source: src(file, i), ...callAround(codeBefore(lines.get(file)!, i, at)), self: isSelf(file, i) }];
    });
  return files.flatMap(({ file }) =>
    lines.get(file)!.flatMap((l, i): RouteLiteral[] => {
      if (isComment(l) || isImport(l) || skip.routes.has(src(file, i)) || isSelf(file, i)) return [];
      const name = /^\s*(?:(?:export\s+)?(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*(?::\s*[\w.[\], |]+)?=(?!=)/.exec(l)?.[1];
      // a module's own name may be imported elsewhere; a local one (indented) is followed in its file only
      const local = /^\s/.test(l);
      return [...l.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)].flatMap((m): RouteLiteral[] => {
        const path = routePath(m[2]);
        if (!path) return [];
        const here = callAround(codeBefore(lines.get(file)!, i, m.index));
        const followed = name && !here.call ? [...usesOf(file, name, i), ...files.filter((o) => !local && o.file !== file && o.imports.includes(file)).flatMap((o) => usesOf(o.file, name, undefined))] : [];
        // used only to call the repo's own service
        if (followed.length && followed.every((u) => u.self)) return [];
        const uses = [
          ...(here.call ? [{ source: src(file, i), ...here }] : []),
          ...followed.filter((u) => !u.self).map(({ self: _, ...use }) => use),
        ];
        // calls first, so that the cut does not hide one
        return [{ path, file, line: i + 1, source: src(file, i), uses: uses.sort((a, b) => Number(!!b.call) - Number(!!a.call)).slice(0, MAX_USES) }];
      });
    }),
  );
}
