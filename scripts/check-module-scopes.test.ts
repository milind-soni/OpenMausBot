// The release lane always passes the Resources directory, but a mistyped invocation used to fall back to
// the working directory and report a missing server/package.json, which names the wrong problem.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./check-module-scopes.mjs", import.meta.url));

describe("check-module-scopes", () => {
  it("asks for the Resources directory instead of checking the working directory", () => {
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/usage/i);
    expect(run.stderr).not.toMatch(/server\/package\.json/);
  });
});