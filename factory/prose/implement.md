# Stage: implement (jig's own repo)

You are changing jig itself. Read `AGENTS.md` first: it describes the test pyramid, the modules
and layers, and the conventions (functional TypeScript, no classes, English, telemetry without content).

- Keep the change focused on the task.
- Put it in the module it belongs to (`src/{flow,context,trace,lab,cli}`, `packages/{contracts,ui}`);
  a module imports only those below it. A file format that another module reads is described in
  `docs/CONTRACTS.md`.
- New logic goes into pure functions with unit tests in `test/unit`.
- Use the jig tools to check your work before you finish:
  - `check__tests_unit` (fast) and `check__deterministic_types`;
  - `check__deterministic_lint` and `check__deterministic_arch`;
  - `check__quality_mutation`, when you have it.
- Do not install packages or change `package.json` dependencies.
- Do not commit; jig commits your work when the stage ends.
