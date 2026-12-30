import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { piSessionDir } from "./drivers/pi-session.ts";
import {
  discoverPiSessionEntries,
  PiSessionProvider,
  readPiTranscriptSync,
} from "./agent-sessions/providers/pi.ts";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

let root: string;
let piHome: string;
let dataDir: string;
let project: string;

function writePiSession(folder: string, filename: string, rows: Array<Record<string, unknown>>): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, filename);
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-pi-sessions-"));
  piHome = join(root, ".pi", "agent");
  dataDir = join(root, "data");
  project = join(root, "workspace");
  mkdirSync(join(piHome, "sessions"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("PiSessionProvider", () => {
  it("discovers sessions, skips symlinks and empty files, deduplicates by ID keeping newest, and reads header IDs", () => {
    const dirA = join(piHome, "sessions", "--workspace--");
    const dirB = join(piHome, "sessions", "--workspace-copy--");
    const older = writePiSession(dirA, `2026-11-01T10-00-00-000Z_${FIRST}.jsonl`, [
      { type: "session", version: 3, id: FIRST, timestamp: "2026-11-01T10:00:00.000Z", cwd: project },
      { type: "message", id: "m1", parentId: null, timestamp: "2026-11-01T10:00:01.000Z", message: { role: "user", content: "Old copy" } },
    ]);
    const newer = writePiSession(dirB, `2026-11-02T10-00-00-000Z_${FIRST}.jsonl`, [
      { type: "session", version: 3, id: FIRST, timestamp: "2026-11-02T10:00:00.000Z", cwd: project },
      { type: "message", id: "m1", parentId: null, timestamp: "2026-11-02T10:00:01.000Z", message: { role: "user", content: "New copy" } },
    ]);
    utimesSync(older, new Date("2026-11-01T10:00:00Z"), new Date("2026-11-01T10:00:00Z"));
    utimesSync(newer, new Date("2026-11-02T10:00:00Z"), new Date("2026-11-02T10:00:00Z"));

    const custom = writePiSession(dirA, "custom-session.jsonl", [
      { type: "session", version: 3, id: "pi_custom_42", timestamp: "2026-11-03T10:00:00.000Z", cwd: project },
      { type: "message", id: "m1", parentId: null, timestamp: "2026-11-03T10:00:01.000Z", message: { role: "user", content: "Custom ID" } },
    ]);
    writeFileSync(join(dirA, `2026-11-03T11-00-00-000Z_${SECOND}.jsonl`), "");
    symlinkSync(custom, join(dirA, "linked-session.jsonl"));

    const discovered = discoverPiSessionEntries(piHome);
    expect(discovered.map((entry) => entry.id).sort()).toEqual([FIRST, "pi_custom_42"]);
    expect(discovered.find((entry) => entry.id === FIRST)?.locator.file).toBe(newer);
  });

  it("follows id/parentId tree branches, pairs toolCall with toolResult, honors session_info rename and compaction", async () => {
    const dir = join(piHome, "sessions", "--workspace--");
    writePiSession(dir, `2026-11-01T10-00-00-000Z_${FIRST}.jsonl`, [
      { type: "session", version: 3, id: FIRST, timestamp: "2026-11-01T10:00:00.000Z", cwd: project },
      { type: "model_change", id: "mc1", parentId: null, timestamp: "2026-11-01T10:00:00.500Z", provider: "anthropic", modelId: "claude-sonnet-4-5" },
      { type: "message", id: "u1", parentId: "mc1", timestamp: "2026-11-01T10:00:01.000Z", message: { role: "user", content: "Pre-compaction question" } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-01T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Pre-compaction reply" }] } },
      // Dead side branch off a1 that should not appear on the active branch.
      { type: "message", id: "dead1", parentId: "a1", timestamp: "2026-11-01T10:00:03.000Z", message: { role: "user", content: "Abandoned side branch" } },
      { type: "compaction", id: "c1", parentId: "a1", timestamp: "2026-11-01T10:01:00.000Z", summary: "Internal summary text", firstKeptEntryId: "u2" },
      { type: "message", id: "u2", parentId: "c1", timestamp: "2026-11-01T10:01:01.000Z", message: { role: "user", content: "Run the test suite" } },
      {
        type: "message",
        id: "a2",
        parentId: "u2",
        timestamp: "2026-11-01T10:01:02.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          content: [
            { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "pnpm test" } },
            { type: "toolCall", id: "tc-2", name: "read", arguments: { path: "missing.ts" } },
          ],
        },
      },
      {
        type: "message",
        id: "tr1",
        parentId: "a2",
        timestamp: "2026-11-01T10:01:03.000Z",
        message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "all green" }], isError: false },
      },
      {
        type: "message",
        id: "tr2",
        parentId: "tr1",
        timestamp: "2026-11-01T10:01:04.000Z",
        message: { role: "toolResult", toolCallId: "tc-2", toolName: "read", content: [{ type: "text", text: "ENOENT" }], isError: true },
      },
      { type: "message", id: "a3", parentId: "tr2", timestamp: "2026-11-01T10:01:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "Tests passed." }] } },
      { type: "session_info", id: "si1", parentId: "a3", timestamp: "2026-11-01T10:01:06.000Z", name: "Renamed Pi session" },
    ]);

    const entries = await PiSessionProvider.discover(piHome);
    expect(entries).toHaveLength(1);
    const summary = await PiSessionProvider.readSummary(piHome, entries[0]!);
    expect(summary).toMatchObject({
      id: FIRST,
      title: "Renamed Pi session",
      preview: "Tests passed.",
      previewRole: "bot",
      model: "anthropic/claude-sonnet-4-5",
      cwd: project,
    });

    const read = readPiTranscriptSync(piHome, FIRST);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.title).toBe("Renamed Pi session");
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output, m.tool?.ok])).toEqual([
      ["compaction", "bot", undefined, undefined, undefined, undefined],
      ["text", "user", "Run the test suite", undefined, undefined, undefined],
      ["activity", "bot", undefined, "bash", "all green", true],
      ["activity", "bot", undefined, "read", "ENOENT", false],
      ["text", "bot", "Tests passed.", undefined, undefined, undefined],
    ]);
    expect(read.session.messages[0]?.importedCompaction).toBe(true);
  });

  it("stages an isolated copy inside piSessionDir during prepareNativeResume without touching source", async () => {
    const dir = join(piHome, "sessions", "--workspace--");
    const sourceFile = writePiSession(dir, `2026-11-01T10-00-00-000Z_${FIRST}.jsonl`, [
      { type: "session", version: 3, id: FIRST, timestamp: "2026-11-01T10:00:00.000Z", cwd: project },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-11-01T10:00:01.000Z", message: { role: "user", content: "Hello Pi" } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-01T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Hi there" }] } },
    ]);
    const originalContent = readFileSync(sourceFile, "utf8");

    const nativeSource = PiSessionProvider.resolveSource({
      entry: { driver: "piAgent" } as never,
      instanceId: "pi",
      dataDir,
      env: { PI_CODING_AGENT_DIR: piHome },
      isNative: true,
    });
    expect("refusal" in nativeSource).toBe(false);
    if ("refusal" in nativeSource) return;
    expect(nativeSource.native).toBe(true);
    expect(nativeSource.dataDir).toBe(dataDir);

    const transcript = readPiTranscriptSync(piHome, FIRST);
    expect(transcript.ok).toBe(true);
    if (!transcript.ok) return;

    const staged = await PiSessionProvider.prepareNativeResume!(nativeSource, transcript.session, {
      botId: "bot-1",
      threadId: "thread-9",
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(typeof staged.resumeCursor).toBe("string");
    const cursor = staged.resumeCursor as string;
    const expectedDir = resolve(piSessionDir({ botId: "bot-1", threadId: "thread-9" }, "pi", dataDir));
    expect(dirname(resolve(cursor))).toBe(expectedDir);
    expect(basename(cursor)).toBe(`2026-11-01T10-00-00-000Z_${FIRST}.jsonl`);
    expect(existsSync(cursor)).toBe(true);
    expect(readFileSync(cursor, "utf8")).toBe(originalContent);
    expect(readFileSync(sourceFile, "utf8")).toBe(originalContent);

    const crossSource = PiSessionProvider.resolveSource({
      entry: { driver: "claudeAgent" } as never,
      instanceId: "claude",
      dataDir,
      env: { PI_CODING_AGENT_DIR: piHome },
      isNative: false,
    });
    expect(crossSource).toMatchObject({ agent: "pi", native: false, nonNativeReason: "cross-agent" });
  });
});
