import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { antigravityProfileDirectory } from "./drivers/antigravity-acp.ts";
import {
  AntigravitySessionProvider,
  discoverAntigravitySessionEntries,
  readAntigravityTranscriptSync,
} from "./agent-sessions/providers/antigravity.ts";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SUBAGENT = "22222222-2222-4222-8222-222222222222";
const PROBE = "33333333-3333-4333-8333-333333333333";
const IDE_ONLY = "44444444-4444-4444-8444-444444444444";

let root: string;
let geminiHome: string;
let dataDir: string;
let project: string;

function createSummaryDb(storeDir: string, rows: Array<{
  id: string;
  title?: string;
  workspaces?: string;
  createdAt?: string;
  updatedAt?: string;
  parentId?: string | null;
  nestingDepth?: number;
}>): void {
  mkdirSync(storeDir, { recursive: true });
  const db = new DatabaseSync(join(storeDir, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      created_time TEXT,
      last_modified_time TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER DEFAULT 0
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, workspace_uris, created_time, last_modified_time, parent_conversation_id, nesting_depth
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    insert.run(
      r.id,
      r.title ?? null,
      r.workspaces ?? null,
      r.createdAt ?? "2026-11-01T10:00:00.000Z",
      r.updatedAt ?? "2026-11-01T10:05:00.000Z",
      r.parentId ?? null,
      r.nestingDepth ?? 0,
    );
  }
  db.close();
}

function writeTranscript(storeDir: string, id: string, rows: Array<Record<string, unknown>>, full = false): string {
  const dir = join(storeDir, "brain", id, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, full ? "transcript_full.jsonl" : "transcript.jsonl");
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-antigravity-sessions-"));
  geminiHome = join(root, ".gemini");
  dataDir = join(root, "data");
  project = join(root, "my project");
  mkdirSync(geminiHome, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("AntigravitySessionProvider", () => {
  it("discovers across antigravity-cli and antigravity stores, filters subagents and probes, and decodes file:// workspace URIs", async () => {
    const cliStore = join(geminiHome, "antigravity-cli");
    const ideStore = join(geminiHome, "antigravity");
    const fileUri = `file://${encodeURI(project)}`;

    createSummaryDb(cliStore, [
      { id: FIRST, title: "CLI Launch Plan", workspaces: JSON.stringify([fileUri]) },
      { id: SUBAGENT, title: "Child helper", workspaces: JSON.stringify([fileUri]), parentId: FIRST, nestingDepth: 1 },
      { id: PROBE, title: "ACP listing probe", workspaces: JSON.stringify(["file:///tmp/acp-listing-sessions-123"]) },
    ]);
    createSummaryDb(ideStore, [
      { id: FIRST, title: "Older IDE copy", workspaces: JSON.stringify([fileUri]) },
      { id: IDE_ONLY, title: "IDE Architecture Review", workspaces: JSON.stringify([fileUri]) },
    ]);

    const cliLog = writeTranscript(cliStore, FIRST, [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-02T10:00:00.000Z", content: "Draft launch checklist" },
      { step_index: 1, type: "PLANNER_RESPONSE", timestamp: "2026-11-02T10:00:05.000Z", content: "Checklist drafted.", model: "gemini-3-pro" },
    ]);
    const ideDupLog = writeTranscript(ideStore, FIRST, [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-01T10:00:00.000Z", content: "Older copy" },
    ]);
    utimesSync(ideDupLog, new Date("2026-11-01T10:00:00Z"), new Date("2026-11-01T10:00:00Z"));
    utimesSync(cliLog, new Date("2026-11-02T10:00:05Z"), new Date("2026-11-02T10:00:05Z"));

    writeTranscript(cliStore, SUBAGENT, [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-02T10:00:00.000Z", content: "Subagent work" },
    ]);
    writeTranscript(cliStore, PROBE, [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-02T10:00:00.000Z", content: "Probe" },
    ]);
    writeTranscript(ideStore, IDE_ONLY, [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-01T12:00:00.000Z", content: "Review storage layer" },
      { step_index: 1, type: "PLANNER_RESPONSE", timestamp: "2026-11-01T12:00:02.000Z", content: "Storage looks solid." },
    ]);

    const discovered = discoverAntigravitySessionEntries(geminiHome);
    expect(discovered.map((e) => e.id).sort()).toEqual([FIRST, IDE_ONLY]);

    const firstEntry = discovered.find((e) => e.id === FIRST)!;
    const summary = await AntigravitySessionProvider.readSummary(geminiHome, firstEntry);
    expect(summary).toMatchObject({
      id: FIRST,
      title: "CLI Launch Plan",
      cwd: project,
      preview: "Checklist drafted.",
      previewRole: "bot",
    });
  });

  it("prefers transcript_full.jsonl and pairs PLANNER_RESPONSE tool_calls with GENERIC outputs", () => {
    const cliStore = join(geminiHome, "antigravity-cli");
    createSummaryDb(cliStore, [{ id: FIRST, title: "Tool run", workspaces: JSON.stringify([`file://${encodeURI(project)}`]) }]);

    writeTranscript(cliStore, FIRST, [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-02T10:00:00.000Z", content: "Truncated stub" },
    ], false);
    writeTranscript(cliStore, FIRST, [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-02T10:00:00.000Z", content: "Run git status" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        timestamp: 1793613601000000000,
        content: "Checking repository state.",
        tool_calls: [{ name: "run_command", args: { CommandLine: "git status" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        timestamp: "2026-11-02T10:00:02.000Z",
        content: "nothing to commit, working tree clean",
        status: "COMPLETED",
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        timestamp: "2026-11-02T10:00:03.000Z",
        content: "Working tree is clean.",
      },
    ], true);

    const read = readAntigravityTranscriptSync(geminiHome, FIRST);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output])).toEqual([
      ["text", "user", "Run git status", undefined, undefined],
      ["text", "bot", "Checking repository state.", undefined, undefined],
      ["activity", "bot", undefined, "run_command", "nothing to commit, working tree clean"],
      ["text", "bot", "Working tree is clean.", undefined, undefined],
    ]);
  });

  it("atomically copies idle trajectory DB during prepareNativeResume and refuses active WAL snapshots", async () => {
    const cliStore = join(geminiHome, "antigravity-cli");
    createSummaryDb(cliStore, [{ id: FIRST, title: "Copyable", workspaces: JSON.stringify([`file://${encodeURI(project)}`]) }]);
    writeTranscript(cliStore, FIRST, [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-02T10:00:00.000Z", content: "Hello" },
    ]);
    const convDir = join(cliStore, "conversations");
    mkdirSync(convDir, { recursive: true });
    const sourceDb = join(convDir, `${FIRST}.db`);
    const payload = Buffer.from("SQLite format 3\0synthetic-trajectory");
    writeFileSync(sourceDb, payload);

    const source = AntigravitySessionProvider.resolveSource({
      entry: { driver: "antigravityAgent" } as never,
      instanceId: "antigravity",
      dataDir,
      env: { GEMINI_HOME: geminiHome },
      isNative: true,
    });
    expect("refusal" in source).toBe(false);
    if ("refusal" in source) return;

    const transcript = readAntigravityTranscriptSync(geminiHome, FIRST);
    expect(transcript.ok).toBe(true);
    if (!transcript.ok) return;

    // Active non-empty WAL prevents torn copy and falls back cleanly.
    const walPath = `${sourceDb}-wal`;
    writeFileSync(walPath, "active-wal-bytes");
    const blocked = await AntigravitySessionProvider.prepareNativeResume!(source, transcript.session);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.warning).toBeTruthy();

    // Once WAL is removed (idle DB), copy succeeds into the bot profile directory.
    rmSync(walPath);
    const copied = await AntigravitySessionProvider.prepareNativeResume!(source, transcript.session);
    expect(copied.ok).toBe(true);
    const targetDb = join(antigravityProfileDirectory("antigravity", dataDir), "antigravity-acp", "conversations", `${FIRST}.db`);
    expect(existsSync(targetDb)).toBe(true);
    expect(readFileSync(targetDb).equals(payload)).toBe(true);
  });
});
