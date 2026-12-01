// What jig adds to a task's text. The lab writes the interface section into mined tasks
// (docs/specs/mine-interface.md); the lesson pool compares task texts without it.

/** How the section starts: the mark by which jig finds the one it wrote. */
export const INTERFACE_HEAD = "## Interface\n\nThe tests use these names.";

/** Pure: a task text with this section at its end, in place of the one jig wrote there before. */
export function withInterface(text: string, section: string | undefined): string {
  const at = text.lastIndexOf(INTERFACE_HEAD);
  const ours = at >= 0 && (at === 0 || text[at - 1] === "\n") && /\n```\s*$/.test(text.slice(at));
  const body = (ours ? text.slice(0, at) : text).trimEnd();
  return `${[body, section].filter(Boolean).join("\n\n")}\n`;
}
