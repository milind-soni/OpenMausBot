import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ maxWrite: Infinity, stopAfter: Infinity, calls: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeSync: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number) => {
    if (fault.calls++ >= fault.stopAfter) return 0;
    return fs.writeSync(fd, buffer, offset, Math.min(length, fault.maxWrite), position);
  } };
});

import { generationLine, readGenerationFile, REGISTRY_GENERATION_FILE, writeGenerationFile } from "./registry-generation.ts";

let directory = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "omb-generation-writes-"));
  Object.assign(fault, { maxWrite: Infinity, stopAfter: Infinity, calls: 0 });
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it.each([1, 7, 31])("finishes generation markers with writes capped at %s bytes", (maxWrite) => {
  fault.maxWrite = maxWrite;
  const first = { database: "db-fixture-世界", generation: 42 };
  const next = { ...first, generation: 43, accepted: 43, for: "restore-copy" };
  const file = join(directory, REGISTRY_GENERATION_FILE);
  writeGenerationFile(directory, first, false);
  expect(readGenerationFile(directory)).toEqual(first);
  const inode = statSync(file).ino;
  writeGenerationFile(directory, next, true);
  expect(readGenerationFile(directory)).toEqual(next);
  expect(readFileSync(file, "utf8")).toBe(generationLine(next));
  expect(statSync(file).ino).toBe(inode);
});

it.each([0, 1])("fails a generation write that stops making progress after %s calls, then permits a retry", (stopAfter) => {
  const first = { database: "db-before", generation: 7 };
  const next = { database: "db-after", generation: 8 };
  writeFileSync(join(directory, REGISTRY_GENERATION_FILE), generationLine(first));
  Object.assign(fault, { maxWrite: 7, stopAfter });
  expect(() => writeGenerationFile(directory, next, true)).toThrow("registry.generation write made no progress");
  fault.stopAfter = Infinity;
  writeGenerationFile(directory, next, true);
  expect(readGenerationFile(directory)).toEqual(next);
  expect(readFileSync(join(directory, REGISTRY_GENERATION_FILE), "utf8")).toBe(generationLine(next));
});
