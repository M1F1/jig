# Spec: mined tasks name the interface their tests use

Status: draft. It builds on `docs/specs/mine.md`.

## Why

The first benchmark on `bench/jig-history` (b-mx2febq288hd) passed 4 runs of 10, and both models failed the same 3 tasks. On those tasks the agents' code passed 94–98% of the hidden tests. The rest failed because the tests import names from the original commit that the task text never gives (`modelOf`, `pluginHash`, `ALL_API_KEYS`, `billingFindings`). A test file that imports a missing name does not load at all. So an agent with a correct change under other names fails, and the suite measures name guessing, not the work.

SWE-bench Pro handles this by giving the agent the interface: the names and signatures the tests rely on, with no bodies. Mined tasks should do the same.

## What the section is

A task text gets a last section, written by jig:

````markdown
## Interface

The tests use these names. They are new, or their signature changed; the bodies are yours to write.

```ts
// src/harness.ts
export function modelOf(cfg: Factory, stage: Stage): string | undefined

// src/check.ts
export const ALL_API_KEYS: readonly string[]
```
````

- **Which names:** every name a hidden test file imports from a project module (a relative import that resolves to a file in the repo, outside the hidden files themselves) that, at the base, is **not exported** by that module, or is exported with a **different signature** than in the solution. Names that are the same at base and in the solution are left out.
- **Namespace imports** (`import * as m`) and `m.name` uses: take the `m.name` uses found in the test files.
- **The signature** is the declaration from the solution's version of the module, without a body:
  - a function: its header, up to and not including the `{` of the body, on one line;
  - a `const` or `let`: `export const NAME: <its annotation>` when it has one, else `export const NAME = <the first line of its initializer, cut at 80 characters>`;
  - a `type` or `interface`: the whole declaration, up to 15 lines, then `…`;
  - a class or enum: the first line only;
  - a re-export (`export { x } from`): the declaration it points to, followed to the module that declares it, at most 3 hops.
- A name whose declaration cannot be found is listed as `// <module>: <name> (declaration not found)`.
- No section when no name qualifies. TypeScript and JavaScript only (`.ts`, `.tsx`, `.js`, `.mjs`); for other languages, no section.
- This is pure text work on file contents, in `src/mine.ts`, done with regular expressions or a small scanner. Do not add a TypeScript compiler dependency.

## Where it is used

- `jig bench mine` adds the section to each task it takes, at mining time (after validation, before writing `tasks/<id>.md`). A new option, `--interface auto|none` (default `auto`), turns it off.
- **For existing suites:** `jig bench mine --refresh-interface <suite.yaml>`. For each task that has `hidden/<id>/` and `solutions/<id>.patch` next to the suite, and a `base`:
  - build the base and solution file versions from the suite's project at `base`, with the patch applied (in a temporary snapshot; the project is never changed);
  - replace an existing `## Interface` section at the end of `tasks/<id>.md`, or add one;
  - print, per task, the names listed, or `no interface`.
- The section changes the task text, so the suite hash changes. That is wanted: runs with and without it are not comparable.

## The text the agent sees

The section names what the tests need, not how they test it. It must not leak the tests: no test names, no expected values, no assertion text.

## Changes in `bench/`

Run `jig bench mine --refresh-interface bench/jig-history/suite.yaml`, and commit the 5 updated task files with this change. That is the only change this spec allows in `bench/`. Note in the suite's header comment that the tasks carry an interface section.

## Tests

- **Unit** (`src/mine.ts`):
  - imported names: named, aliased (`a as b`), default, type-only, namespace with `m.x` uses, imports of non-project modules left out;
  - signatures: function (with generics, multi-line parameters folded to one line), const with and without an annotation, type, interface (and the 15-line cut), re-export followed, declaration not found;
  - selection: new name in; same signature at base out; changed signature in;
  - rendering the section, and replacing an existing one.
- **Property:** the section never contains a line of the hidden test files longer than 20 characters (it does not leak test code).
- **Integration:** in the small repo of `test/integration/mine.test.ts`, the taken task's text ends with an interface that lists `two` with `export const two = () => 2` as its declaration. `--refresh-interface` on that suite is idempotent (run twice, same file).
- Keep `bun run verify` green.
