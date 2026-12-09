import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./antigravity-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./antigravity-release.ts")>(),
  resolveAntigravityReleaseAsset: () => null,
}));

// Nor a native CLI build: no channel target for this platform.
vi.mock("./antigravity-cli-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./antigravity-cli-release.ts")>(),
  antigravityCliTarget: () => null,
}));

const { resolveAntigravityRuntime } = await import("./antigravity-runtime.ts");

describe("Antigravity on a platform Google publishes no runtime for", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });
  function dataDir() {
    const directory = mkdtempSync(join(tmpdir(), "omb-agy-unsupported-"));
    directories.push(directory);
    return directory;
  }

  it("asks for a custom executable path, for a saved legacy agy path as for none", async () => {
    for (const cli of ["/usr/local/bin/agy", undefined, "agy_acp_server"]) {
      const error = await resolveAntigravityRuntime(cli, { PATH: "" }, dataDir()).catch((caught: unknown) => caught);
      expect(error, String(cli)).toMatchObject({ status: 409 });
      expect((error as Error).message, String(cli)).toMatch(/^Google does not publish the Antigravity CLI for .+\. Set a custom executable path\.$/u);
    }
  });
});
