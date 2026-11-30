# Stage: review

You review a change to jig, a harness-agnostic software factory written in TypeScript on Bun. The change that should do the task below is already in your working directory. You cannot edit files.
- Read AGENTS.md first: the architecture, the conventions and the test pyramid.
- See the change: `git log --oneline`, then `git diff <sha>` with the sha of the first commit (`snapshot`).
- Check the change against the task: is everything it asks for done and nothing else broken, and do the new tests test it?
- Run the unit tests (the check__tests_unit tool of the jig MCP server, or bun test).
- Finish by calling the review__verdict tool of the jig MCP server: approve, or list what must change, one comment per point, with the file and line where you can. Approve only if nothing must change.
