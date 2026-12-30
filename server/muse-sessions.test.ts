import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  discoverMuseSessionEntries,
  MuseSessionProvider,
  readMuseTranscriptSync,
} from "./agent-sessions/providers/muse.ts";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SUB = "22222222-2222-4222-8222-222222222222";

let root: string;
let museHome: string;
let project: string;

function writeMuseLog(relParts: string[], rows: Array<Record<string, unknown>>): string {
  const dir = join(museHome, "sessions", ...relParts);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.jsonl");
  writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-muse-sessions-"));
  museHome = join(root, "muse");
  project = join(root, "repo");
  mkdirSync(join(museHome, "sessions"), { recursive: true });
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("MuseSessionProvider", () => {
  it("discovers nested sessions, skips subagents, reads optional session-index.db, and normalizes microsecond timestamps", async () => {
    const db = new DatabaseSync(join(museHome, "session-index.db"));
    db.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_root TEXT,
        model TEXT,
        created_at INTEGER,
        updated_at INTEGER
      );
    `);
    db.prepare(`INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)`).run(
      FIRST,
      "Muse Indexed Title",
      project,
      "meta/muse-wonder",
      1793613600000000,
      1793613660000000,
    );
    db.close();

    writeMuseLog(["2026", "11", "02", FIRST], [
      {
        recorded_at: 1793613600000000,
        stream: { kind: "main" },
        payload: { kind: "session_header", workspace_root: project, model: "meta/muse-wonder" },
      },
      {
        recorded_at: 1793613601000000,
        stream: { kind: "main" },
        payload: { event: { kind: "user_message", text: "Audit the SQLite cache" } },
      },
      {
        recorded_at: 1793613602000000,
        stream: { kind: "main" },
        payload: {
          item: {
            kind: "toolCall",
            itemId: "call-1",
            toolName: "shell",
            commandText: "pnpm vitest run",
            status: "completed",
            exitCode: 0,
            visibleOutput: "12 passed",
          },
        },
      },
      {
        recorded_at: 1793613603000000,
        stream: { kind: "main" },
        payload: { event: { kind: "agent_message", text: "Cache audit complete." } },
      },
    ]);

    // Subagent folder must be skipped.
    writeMuseLog(["2026", "11", "02", FIRST, "subagents", SUB], [
      {
        recorded_at: 1793613602500000,
        stream: { kind: "subagent" },
        payload: { event: { kind: "user_message", text: "Internal subagent task" } },
      },
    ]);

    const entries = discoverMuseSessionEntries(museHome);
    expect(entries.map((e) => e.id)).toEqual([FIRST]);

    const summary = await MuseSessionProvider.readSummary(museHome, entries[0]!);
    expect(summary).toMatchObject({
      id: FIRST,
      title: "Muse Indexed Title",
      cwd: project,
      model: "meta/muse-wonder",
      preview: "Cache audit complete.",
      previewRole: "bot",
      createdAt: 1793613600000,
    });

    const read = readMuseTranscriptSync(museHome, FIRST);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.createdAt).toBe(1793613600000);
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output, m.tool?.ok])).toEqual([
      ["text", "user", "Audit the SQLite cache", undefined, undefined, undefined],
      ["activity", "bot", undefined, "shell", "12 passed", true],
      ["text", "bot", "Cache audit complete.", undefined, undefined, undefined],
    ]);
  });

  it("handles compaction boundaries and resolves native vs cross-agent sources", () => {
    writeMuseLog(["2026", "11", "02", "muse_session_9"], [
      { recorded_at: 1793613600000000, payload: { kind: "session_created", cwd: project } },
      { recorded_at: 1793613601000000, payload: { event: { kind: "user_message", text: "Before compaction" } } },
      { recorded_at: 1793613602000000, payload: { event: { kind: "compaction" } } },
      { recorded_at: 1793613603000000, payload: { event: { kind: "user_message", text: "After compaction" } } },
      { recorded_at: 1793613604000000, payload: { event: { kind: "agent_message", text: "Continuing cleanly." } } },
    ]);

    const read = readMuseTranscriptSync(museHome, "muse_session_9");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text])).toEqual([
      ["compaction", "bot", undefined],
      ["text", "user", "After compaction"],
      ["text", "bot", "Continuing cleanly."],
    ]);

    const native = MuseSessionProvider.resolveSource({
      entry: { driver: "museCode" } as never,
      instanceId: "muse",
      dataDir: root,
      env: { MUSE_DATA_HOME: museHome },
      isNative: true,
    });
    expect(native).toMatchObject({ agent: "muse", home: museHome, native: true, instanceId: "muse" });

    const cross = MuseSessionProvider.resolveSource({
      entry: { driver: "claudeAgent" } as never,
      instanceId: "claude",
      dataDir: root,
      env: { MUSE_DATA_HOME: museHome },
      isNative: false,
    });
    expect(cross).toMatchObject({ agent: "muse", home: museHome, native: false, nonNativeReason: "cross-agent" });
  });
});
