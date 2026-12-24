// vite.config.ts:86 loads this runner on every Vitest run, so a test-runner entry Vitest has deprecated
// prints on every local and CI run — and stops resolving when the entry is removed.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const RUNNER = new URL("./ci-retry-runner.ts", import.meta.url).href;

/** Loads the runner in a fresh process, where an entry point's deprecation notice is printed. */
function loadRunner(): { status: number | null; stderr: string } {
  const code = `await import(${JSON.stringify(RUNNER)});`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 60_000 });
  return { status: run.status, stderr: run.stderr ?? "" };
}

describe("the CI retry runner's test-runner import", () => {
  it("loads without a deprecation warning", () => {
    const { status, stderr } = loadRunner();
    expect(status).toBe(0);
    expect(stderr).not.toContain("deprecated");
  });
});