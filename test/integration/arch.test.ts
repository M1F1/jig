// `bun run arch` on a copy of the layout with imports it must refuse.
import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JIG_ROOT } from "../../src/flow/root.ts";

/** jig's arch rules over these files only. */
function arch(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "jig-arch-"));
  for (const f of ["package.json", "tsconfig.json", ".dependency-cruiser.cjs"]) copyFileSync(join(JIG_ROOT, f), join(dir, f));
  symlinkSync(join(JIG_ROOT, "node_modules"), join(dir, "node_modules"));
  for (const d of ["src", "packages", "plugins", "test"]) mkdirSync(join(dir, d));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const r = Bun.spawnSync([process.execPath, "run", "arch"], { cwd: dir, env: process.env });
  return { code: r.exitCode, out: `${r.stdout}${r.stderr}` };
}

const FLOW = { "src/flow/config.ts": "export const config = 1;\n" };
const use = (from: string) => `import { config } from "${from}";\nexport const used = config;\n`;

describe("bun run arch", () => {
  test("an allowed import passes", () => {
    const r = arch({ ...FLOW, "src/lab/policy.ts": use("../flow/config.ts") });
    expect(r.code, r.out).toBe(0);
  }, 60_000);

  test("reports an import against the module DAG, a type-only one too, and packages/ui reaching into src/", () => {
    const r = arch({
      ...FLOW,
      "src/context/lessons.ts": use("../flow/config.ts"),
      "src/trace/outcome.ts": 'import type { used } from "../lab/policy.ts";\nexport type U = typeof used;\n',
      "src/lab/policy.ts": use("../flow/config.ts"),
      "packages/contracts/live.ts": use("../../src/flow/config.ts"),
      "packages/ui/src/ui.ts": use("../../../src/flow/config.ts"),
    });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/module-context: src\/context\/lessons\.ts → src\/flow\/config\.ts/);
    expect(r.out).toMatch(/module-trace: src\/trace\/outcome\.ts → src\/lab\/policy\.ts/);
    expect(r.out).toMatch(/module-contracts: packages\/contracts\/live\.ts → src\/flow\/config\.ts/);
    expect(r.out).toMatch(/ui-only-contracts: packages\/ui\/src\/ui\.ts → src\/flow\/config\.ts/);
  }, 60_000);
});
