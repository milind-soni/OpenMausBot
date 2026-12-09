// `pnpm clean` and the release workflows clear generated output before packaging; a leftover compiled
// companion tree ships stale code, which is the class of breakage the clean step exists to prevent.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./clean.mjs", import.meta.url));
const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway working directory holding one generated tree. */
function workspace(name: string): { dir: string; generated: string } {
  const dir = mkdtempSync(join(tmpdir(), "omb-clean-"));
  made.push(dir);
  const generated = join(dir, name);
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, "index.js"), "export {};\n");
  return { dir, generated };
}

describe("clean", () => {
  it("removes the compiled companion output", () => {
    const { dir, generated } = workspace("dist-companion");
    const run = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(existsSync(generated)).toBe(false);
  });
});