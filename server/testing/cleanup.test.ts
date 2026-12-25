import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const removals = vi.hoisted(() => ({ asked: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      removals.asked += 1;
      if (removals.asked > 1) fs.rmSync(...args);
    },
  };
});

it("removes a folder that a first removal left without an error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-cleanup-"));
  writeFileSync(join(dir, "kept"), "");
  vi.resetModules();
  const { removeTempDir } = await import("./cleanup.ts");

  await removeTempDir(dir);

  expect(removals.asked).toBe(2);
  expect(existsSync(dir)).toBe(false);
});
