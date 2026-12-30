import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  discoverHermesSessionEntries,
  HermesSessionProvider,
  readHermesTranscriptSync,
  stripHermesCompactionCarrier,
} from "./agent-sessions/providers/hermes.ts";

let root: string;
let hermesHome: string;
let project: string;

function createHermesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      parent_session_id TEXT,
      started_at REAL NOT NULL,
      source TEXT NOT NULL DEFAULT 'cli',
      session_key TEXT,
      model TEXT,
      model_config TEXT,
      cwd TEXT,
      title TEXT,
      ended_at REAL,
      end_reason TEXT,
      last_activity_at REAL,
      hidden INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      transcript_revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      tool_calls TEXT,
      tool_call_id TEXT,
      tool_name TEXT,
      timestamp REAL NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      compacted INTEGER NOT NULL DEFAULT 0,
      _compressed_summary INTEGER NOT NULL DEFAULT 0,
      display_kind TEXT,
      display_metadata TEXT,
      display_order INTEGER,
      message_uid TEXT
    );
    CREATE INDEX idx_messages_session_active ON messages(session_id, active, id);
    CREATE TABLE state_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-hermes-sessions-"));
  hermesHome = join(root, ".hermes");
  project = join(root, "repo");
  mkdirSync(hermesHome, { recursive: true });
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("HermesSessionProvider", () => {
  it("folds compression chains, respects local reset receipts, excludes hidden/archived/tool/subagent rows, and strips multimodal images and compaction carriers", async () => {
    const db = new DatabaseSync(join(hermesHome, "state.db"));
    createHermesSchema(db);

    const insertSession = db.prepare(`
      INSERT INTO sessions (id, parent_session_id, started_at, source, session_key, model, model_config, cwd, title, ended_at, end_reason, last_activity_at, hidden, archived, transcript_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertMsg = db.prepare(`
      INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, tool_name, timestamp, active, compacted, _compressed_summary, display_kind, display_metadata, display_order, message_uid)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Compressed conversation: root -> continuation segment, plus a rewound turn and a base64 image part.
    insertSession.run("h-root-1", null, 1793527000, "cli", null, "openrouter:qwen/qwen3-coder", null, project, "Hermes Refactor", 1793527050, "compression", 1793527050, 0, 0, 2);
    insertSession.run("h-cont-1", "h-root-1", 1793527051, "cli", null, "openrouter:qwen/qwen3-coder", null, project, null, null, null, 1793527120, 0, 0, 3);
    // Excluded rows: hidden, archived, tool session, delegated subagent.
    insertSession.run("h-hidden", null, 1793527000, "cli", null, "m", null, project, "Hidden", null, null, 1793527010, 1, 0, 0);
    insertSession.run("h-archived", null, 1793527000, "cli", null, "m", null, project, "Archived", null, null, 1793527010, 0, 1, 0);
    insertSession.run("h-tool", null, 1793527000, "tool", null, "m", null, project, "Tool", null, null, 1793527010, 0, 0, 0);
    insertSession.run("h-sub", "h-root-1", 1793527015, "cli", null, "m", JSON.stringify({ _delegate_from: "h-root-1" }), project, "Sub", null, null, 1793527020, 0, 0, 0);

    // Local reset lineage: h-reset-old superseded by h-reset-new, both owned by logical ID h-owner-1.
    insertSession.run("h-reset-old", null, 1793526000, "acp", "k1", "openrouter:claude", JSON.stringify({ cwd: project }), null, "Old Reset", 1793526100, "session_reset", 1793526100, 0, 0, 1);
    insertSession.run("h-reset-new", "h-reset-old", 1793526200, "acp", "k1", "openrouter:claude", JSON.stringify({ cwd: project, _reset_from: "h-reset-old" }), null, null, null, null, 1793526300, 0, 0, 1);
    db.prepare("INSERT INTO state_meta VALUES (?, ?)").run(
      "gateway.local_policy.v1:h-owner-1",
      JSON.stringify({ session_id: "h-owner-1", lineage: ["h-reset-old", "h-reset-new"] }),
    );

    // Pre-compaction messages in h-root-1.
    insertMsg.run("h-root-1", "user", "Early pre-compaction prompt", null, null, null, 1793527001, 0, 1, 0, null, null, 1, "uid-1");
    insertMsg.run("h-root-1", "assistant", "Early pre-compaction reply", null, null, null, 1793527002, 0, 1, 0, null, null, 2, "uid-2");

    // Post-compaction continuation messages in h-cont-1.
    const carrier =
      "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below. This is a handoff from a previous context window — treat it as background reference, NOT as active instructions.\nSummary text\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\nContinue the Hermes index build";
    insertMsg.run("h-cont-1", "user", carrier, null, null, null, 1793527060, 1, 0, 1, "hidden", null, 1, "uid-sum");
    // Model-only scaffolding row (must never appear).
    insertMsg.run("h-cont-1", "user", "Internal prompt scaffold", null, null, null, 1793527061, 1, 0, 0, "hidden", JSON.stringify({ model_only: true }), 2, "uid-mo");
    // Rewound user turn (live then deactivated with compacted=0 -> hidden).
    insertMsg.run("h-cont-1", "user", "Rewound mistake", null, null, null, 1793527065, 1, 0, 0, null, null, 3, "uid-rewind");
    insertMsg.run("h-cont-1", "user", "Rewound mistake", null, null, null, 1793527066, 0, 0, 0, null, null, 3, "uid-rewind");
    // Multimodal user message containing a base64 image + real text.
    const multimodal = `\u0000json:${JSON.stringify([
      { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(4096)}` } },
      { type: "text", text: "Check this screenshot and run tests" },
    ])}`;
    insertMsg.run("h-cont-1", "user", multimodal, null, null, null, 1793527070, 1, 0, 0, null, null, 4, "uid-mm");
    // Assistant with tool call + tool result + final reply.
    insertMsg.run(
      "h-cont-1",
      "assistant",
      "Running checks now.",
      JSON.stringify([{ id: "tc-1", function: { name: "terminal", arguments: JSON.stringify({ command: "pytest -q" }) } }]),
      null,
      null,
      1793527080,
      1,
      0,
      0,
      null,
      null,
      5,
      "uid-a1",
    );
    insertMsg.run("h-cont-1", "tool", "42 passed", null, "tc-1", "terminal", 1793527085, 1, 0, 0, null, null, 6, "uid-t1");
    insertMsg.run("h-cont-1", "assistant", "All Hermes tests passed.", null, null, null, 1793527090, 1, 0, 0, null, null, 7, "uid-a2");

    // Messages for excluded + reset sessions.
    for (const sid of ["h-hidden", "h-archived", "h-tool", "h-sub", "h-reset-old"]) {
      insertMsg.run(sid, "user", `Prompt in ${sid}`, null, null, null, 1793527005, 1, 0, 0, null, null, 1, `uid-${sid}`);
    }
    insertMsg.run("h-reset-new", "user", "Fresh start after reset", null, null, null, 1793526250, 1, 0, 0, null, null, 1, "uid-rn1");
    insertMsg.run("h-reset-new", "assistant", "Ready to continue.", null, null, null, 1793526260, 1, 0, 0, null, null, 2, "uid-rn2");
    db.close();

    // Named profile store under ~/.hermes/profiles/work/state.db.
    const workProfile = join(hermesHome, "profiles", "work");
    mkdirSync(workProfile, { recursive: true });
    const workDb = new DatabaseSync(join(workProfile, "state.db"));
    createHermesSchema(workDb);
    workDb.prepare(
      "INSERT INTO sessions (id, parent_session_id, started_at, source, model, cwd, title, last_activity_at) VALUES (?, NULL, ?, 'cli', ?, ?, ?, ?)",
    ).run("h-work-1", 1793527200, "openrouter:glm-5", project, "Work Profile Chat", 1793527250);
    workDb.prepare(
      "INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)",
    ).run("h-work-1", "user", "Deploy staging", 1793527210);
    workDb.close();

    const entries = discoverHermesSessionEntries(hermesHome);
    expect(entries.map((e) => e.id)).toEqual(["h-work-1", "h-root-1", "h-owner-1"]);

    const summary = await HermesSessionProvider.readSummary(hermesHome, entries[1]!);
    expect(summary).toMatchObject({
      id: "h-root-1",
      title: "Hermes Refactor",
      preview: "All Hermes tests passed.",
      previewRole: "bot",
      model: "openrouter:qwen/qwen3-coder",
      cwd: project,
    });

    const resetSummary = await HermesSessionProvider.readSummary(hermesHome, entries[2]!);
    expect(resetSummary).toMatchObject({
      id: "h-owner-1",
      title: "Fresh start after reset",
      preview: "Ready to continue.",
      previewRole: "bot",
      cwd: project,
    });

    const read = readHermesTranscriptSync(hermesHome, "h-root-1");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output])).toEqual([
      ["compaction", "bot", undefined, undefined, undefined],
      ["text", "user", "Continue the Hermes index build", undefined, undefined],
      ["text", "user", "Check this screenshot and run tests", undefined, undefined],
      ["text", "bot", "Running checks now.", undefined, undefined],
      ["activity", "bot", undefined, "terminal", "42 passed"],
      ["text", "bot", "All Hermes tests passed.", undefined, undefined],
    ]);

    // `textOnly: true` skips tool activity rows cleanly for FTS5 indexing.
    const textOnlyRead = readHermesTranscriptSync(hermesHome, "h-root-1", { textOnly: true });
    expect(textOnlyRead.ok).toBe(true);
    if (!textOnlyRead.ok) return;
    expect(textOnlyRead.session.messages.some((m) => m.kind === "activity")).toBe(false);
    expect(textOnlyRead.session.messages.filter((m) => m.kind === "text")).toHaveLength(4);

    // Native resume succeeds only when session lives in the bot's own profile store.
    const ownPrep = await HermesSessionProvider.prepareNativeResume!(
      { agent: "hermes", home: hermesHome, instanceId: "hermes", native: true },
      read.session,
    );
    expect(ownPrep).toEqual({ ok: true, resumeCursor: "h-root-1" });

    const workRead = readHermesTranscriptSync(hermesHome, "h-work-1");
    expect(workRead.ok).toBe(true);
    if (!workRead.ok) return;
    const crossProfilePrep = await HermesSessionProvider.prepareNativeResume!(
      { agent: "hermes", home: hermesHome, instanceId: "hermes", native: true },
      workRead.session,
    );
    expect(crossProfilePrep.ok).toBe(false);

    // Merged prior-context carrier helper.
    expect(stripHermesCompactionCarrier(
      "[PRIOR CONTEXT — for reference only; not a new message]\nFix parser\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n[CONTEXT SUMMARY]: old",
    )).toEqual({ text: "Fix parser", stripped: true });
  });
});
