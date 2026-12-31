import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { watchAntigravityPromptTokens } from "./antigravity-prompt-usage.ts";

const scratch: string[] = [];

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  return [...bytes, value];
};
const numberField = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const bytesField = (field: number, bytes: readonly number[]) => [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
const textField = (field: number, value: string) => bytesField(field, [...Buffer.from(value)]);
const proto = (...parts: number[][]) => Uint8Array.from(parts.flat());

function usage(input: { uncached?: number; cached?: number; cacheCreation?: number; output?: number; reasoning?: number; id?: string }): Uint8Array {
  return proto(
    ...(input.uncached === undefined ? [] : [numberField(2, input.uncached)]),
    ...(input.cached === undefined ? [] : [numberField(5, input.cached)]),
    ...(input.cacheCreation === undefined ? [] : [numberField(4, input.cacheCreation)]),
    ...(input.output === undefined ? [] : [numberField(3, input.output)]),
    ...(input.reasoning === undefined ? [] : [numberField(9, input.reasoning)]),
    ...(input.id ? [textField(11, input.id)] : []),
  );
}

function stepMetadata(primary: Uint8Array, retry?: Uint8Array): Uint8Array {
  return proto(
    bytesField(9, [...primary]),
    ...(retry ? [bytesField(28, [...proto(bytesField(2, [...retry]))])] : []),
  );
}

function generationMetadata(primary: Uint8Array, retry?: Uint8Array): Uint8Array {
  return proto(bytesField(1, [
    ...bytesField(4, [...primary]),
    ...(retry ? [...bytesField(17, [...proto(bytesField(2, [...retry]))])] : []),
  ]));
}

function profile(): string {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-tokens-"));
  scratch.push(directory);
  mkdirSync(join(directory, "antigravity-acp", "conversations"), { recursive: true });
  return directory;
}

function databasePath(directory: string, sessionId: string): string {
  return join(directory, "antigravity-acp", "conversations", `${sessionId}.db`);
}

function appendUsage(
  directory: string,
  sessionId: string,
  steps: Uint8Array[] = [],
  generations: Uint8Array[] = [],
): string {
  const path = databasePath(directory, sessionId);
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB)");
    database.exec("CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    const step = database.prepare("INSERT INTO steps (metadata) VALUES (?)");
    for (const value of steps) step.run(value);
    const generation = database.prepare("INSERT INTO gen_metadata (data) VALUES (?)");
    for (const value of generations) generation.run(value);
  } finally {
    database.close();
  }
  return path;
}

afterEach(async () => {
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

describe("Antigravity per-turn prompt usage", () => {
  it("sums only rows appended during the prompt, deduplicating step and generation metadata", async () => {
    const directory = profile();
    const sessionId = "session-main";
    appendUsage(directory, sessionId, [stepMetadata(usage({ uncached: 9, output: 1, id: "old" }))]);
    const check = await watchAntigravityPromptTokens(directory, sessionId);
    const primary = usage({ uncached: 100, cached: 20, cacheCreation: 5, output: 40, reasoning: 10, id: "response-1" });
    appendUsage(directory, sessionId, [stepMetadata(primary)], [generationMetadata(primary)]);
    expect(await check({})).toEqual({ input: 125, output: 40, cachedInput: 20, contextTokens: 165 });
  });

  it("counts retry usage and keeps the last call's context size", async () => {
    const directory = profile();
    const sessionId = "session-retry";
    const check = await watchAntigravityPromptTokens(directory, sessionId);
    appendUsage(directory, sessionId, [stepMetadata(
      usage({ uncached: 10, output: 2, id: "primary" }),
      usage({ uncached: 12, output: 3, id: "retry" }),
    )]);
    expect(await check({})).toEqual({ input: 22, output: 5, contextTokens: 15 });
  });

  it("reads a session database created after the watcher starts", async () => {
    const directory = profile();
    const sessionId = "session-new";
    const check = await watchAntigravityPromptTokens(directory, sessionId);
    appendUsage(directory, sessionId, [stepMetadata(usage({ uncached: 7, output: 4 }))]);
    expect(await check({})).toEqual({ input: 7, output: 4, contextTokens: 11 });
  });

  it("fails closed for bad ids, corrupt databases, missing metadata columns, and linked paths", async () => {
    const directory = profile();
    expect(await (await watchAntigravityPromptTokens(directory, "bad/id"))({})).toBeNull();
    expect(await (await watchAntigravityPromptTokens(join(directory, "missing"), "session"))({})).toBeNull();

    const corrupt = databasePath(directory, "corrupt");
    writeFileSync(corrupt, "not a database");
    expect(await (await watchAntigravityPromptTokens(directory, "corrupt"))({})).toBeNull();

    const noMetadata = databasePath(directory, "legacy");
    const database = new DatabaseSync(noMetadata);
    try {
      database.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB)");
    } finally {
      database.close();
    }
    const legacyCheck = await watchAntigravityPromptTokens(directory, "legacy");
    const legacyDb = new DatabaseSync(noMetadata);
    try {
      legacyDb.prepare("INSERT INTO steps (step_payload) VALUES (?)").run(Buffer.from("ignored"));
    } finally {
      legacyDb.close();
    }
    expect(await legacyCheck({})).toBeNull();

    if (process.platform !== "win32") {
      const target = join(directory, "outside.db");
      writeFileSync(target, "not a database");
      symlinkSync(target, databasePath(directory, "linked"));
      expect(await (await watchAntigravityPromptTokens(directory, "linked"))({})).toBeNull();
    }
  });

  it("returns null for malformed metadata or a database replaced during the prompt", async () => {
    const directory = profile();
    const sessionId = "session-replaced";
    const check = await watchAntigravityPromptTokens(directory, sessionId);
    appendUsage(directory, sessionId, [Uint8Array.from([0xff, 0xff])]);
    expect(await check({})).toBeNull();

    const directory2 = profile();
    appendUsage(directory2, "session-swapped", [stepMetadata(usage({ uncached: 1, output: 1 }))]);
    const second = await watchAntigravityPromptTokens(directory2, "session-swapped");
    rmSync(databasePath(directory2, "session-swapped"));
    appendUsage(directory2, "session-swapped", [stepMetadata(usage({ uncached: 2, output: 2 }))]);
    expect(await second({})).toBeNull();
  });
});
