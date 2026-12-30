import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  discoverOpenCodeSessionEntries,
  OpenCodeSessionProvider,
  readOpenCodeTranscriptSync,
} from "./agent-sessions/providers/opencode.ts";
import {
  discoverOpenCode2SessionEntries,
  OpenCode2SessionProvider,
  readOpenCode2TranscriptSync,
} from "./agent-sessions/providers/opencode2.ts";

let root: string;
let opencodeHome: string;
let project: string;

const V2_ID = "ses_31a302648ffejf6Lsjqf9doqEy";
const V2_24_ID = "ses_24SplitPartsCaseSensitive9";
const V2_ARCHIVED_ID = "ses_archivedV2Session00000001";
const V1_ID = "ses_99ZzAbCdEfGhIjKlMnOpQrStUv";
const V1_STALE_ID = "ses_staleDeletedV2Copy000001";
const LEGACY_JSON_ID = "ses_legacyPre12JsonSession01";
const SUB_ID = "ses_subagentChild00000000001";
const EMPTY_ID = "ses_emptySession000000000001";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-opencode-sessions-"));
  opencodeHome = join(root, "opencode");
  project = join(root, "repo");
  mkdirSync(opencodeHome, { recursive: true });
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("OpenCodeSessionProvider and OpenCode2SessionProvider", () => {
  it("separates V2 (including OpenCode 2.4 session_part and channel DBs) from V1 + legacy JSON without duplication or resurrected migrated rows", async () => {
    const db = new DatabaseSync(join(opencodeHome, "opencode.db"));
    db.exec(`
      CREATE TABLE kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL
      );
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT,
        model TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);

    const MIGRATED_AT = 1793527150000;
    db.prepare("INSERT INTO kv VALUES ('migration.v1-v2', ?, ?, ?)").run(
      JSON.stringify({ phase: "completed" }),
      MIGRATED_AT,
      MIGRATED_AT,
    );

    // V2 inline session (also mirrored in V1; must list ONLY under opencode2).
    db.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, ?, ?, ?, NULL)").run(
      V2_ID, project, "OpenCode V2 Refactor", JSON.stringify({ providerID: "anthropic", modelID: "claude-sonnet-4-5" }), 1793527200000, 1793527260000,
    );
    // OpenCode 2.4 session with empty `content: []` in `session_message` and external parts in `session_part`.
    db.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, ?, ?, ?, NULL)").run(
      V2_24_ID, project, "New session - 2026-12-30", null, 1793527300000, 1793527350000,
    );
    // Excluded V2 rows: subagent, archived, empty.
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)").run(SUB_ID, V2_ID, project, "Child subagent", 1793527210000, 1793527220000);
    db.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, NULL, ?, ?, ?)").run(V2_ARCHIVED_ID, project, "Archived V2", 1793527200000, 1793527210000, 1793527220000);
    db.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, NULL, ?, ?, NULL)").run(EMPTY_ID, project, "Empty session", 1793527205000, 1793527205000);

    const insV2Msg = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insV2Part = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)");
    insV2Msg.run("m1", V2_ID, "user", 1, 1793527201000, 1793527201000, JSON.stringify({ text: "Old turn before compaction" }));
    insV2Msg.run("m2", V2_ID, "compaction", 2, 1793527210000, 1793527210000, JSON.stringify({ summary: "Compacted" }));
    insV2Msg.run("m3", V2_ID, "user", 3, 1793527220000, 1793527220000, JSON.stringify({ text: "Ship the SQLite discovery query" }));
    insV2Msg.run("m4", V2_ID, "assistant", 4, 1793527230000, 1793527230000, JSON.stringify({
      model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
      content: [
        { type: "tool", tool: "bash", state: { status: "completed", input: { command: "pnpm test" }, output: "all passed" } },
        { type: "text", text: "Single-pass SQL shipped." },
      ],
    }));

    // OpenCode 2.4 external `session_part` rows (default title falls back to first user prompt).
    insV2Msg.run("m24-1", V2_24_ID, "user", 1, 1793527301000, 1793527301000, JSON.stringify({ text: "Hydrate 2.4 session parts" }));
    insV2Msg.run("m24-2", V2_24_ID, "assistant", 2, 1793527310000, 1793527310000, JSON.stringify({
      model: { providerID: "openai", modelID: "gpt-5.3" },
      content: [],
    }));
    insV2Part.run("m24-2", V2_24_ID, 0, "tool", 1793527311000, 1793527311000, JSON.stringify({
      type: "tool", name: "read", state: { status: "completed", input: { filePath: "a.ts" }, output: "contents" },
    }));
    insV2Part.run("m24-2", V2_24_ID, 1, "text", 1793527312000, 1793527360000, JSON.stringify({
      type: "text", text: "External session_part hydrated.",
    }));
    insV2Msg.run("ma-1", V2_ARCHIVED_ID, "user", 1, 1793527201000, 1793527201000, JSON.stringify({ text: "Should stay hidden" }));

    // V1 rows:
    // - V2_ID mirrored in V1 (excluded because present in session_v2)
    // - V1_STALE_ID predates MIGRATED_AT and was deleted from V2 (excluded so it never resurrects!)
    // - V1_ID was written AFTER MIGRATED_AT by OpenCode 1.x (kept under opencode!)
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL)").run(V2_ID, project, "Stale V1 mirror", 1793527200000, 1793527200000);
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL)").run(V1_STALE_ID, project, "Deleted V2 copy", 1793527000000, 1793527050000);
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL)").run(V1_ID, project, "", 1793527160000, 1793527190000);

    const insV1Msg = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)");
    const insV1Part = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)");
    insV1Msg.run("vm0", V2_ID, 1793527200000, 1793527200000, JSON.stringify({ role: "user" }));
    insV1Part.run("vp0", "vm0", V2_ID, 1793527200000, 1793527200000, JSON.stringify({ type: "text", text: "Stale V1 text" }));
    insV1Msg.run("vms", V1_STALE_ID, 1793527001000, 1793527001000, JSON.stringify({ role: "user" }));
    insV1Part.run("vps", "vms", V1_STALE_ID, 1793527001000, 1793527001000, JSON.stringify({ type: "text", text: "Deleted V2" }));

    insV1Msg.run("vm1", V1_ID, 1793527161000, 1793527161000, JSON.stringify({ role: "user" }));
    insV1Part.run("vp1", "vm1", V1_ID, 1793527161000, 1793527161000, JSON.stringify({ type: "text", text: "First V1 question" }));
    insV1Msg.run("vm2", V1_ID, 1793527162000, 1793527162000, JSON.stringify({ role: "assistant", providerID: "openai", modelID: "gpt-5.2" }));
    insV1Part.run("vp2", "vm2", V1_ID, 1793527162000, 1793527162000, JSON.stringify({ type: "text", text: "Earlier reply" }));
    insV1Msg.run("vm3", V1_ID, 1793527163000, 1793527163000, JSON.stringify({ role: "user" }));
    insV1Part.run("vp3", "vm3", V1_ID, 1793527163000, 1793527163000, JSON.stringify({ type: "text", text: "Follow-up V1 question" }));
    insV1Msg.run("vm4", V1_ID, 1793527164000, 1793527164000, JSON.stringify({ role: "assistant", providerID: "openai", modelID: "gpt-5.2" }));
    insV1Part.run("vp4a", "vm4", V1_ID, 1793527164000, 1793527164000, JSON.stringify({
      type: "tool", tool: "read", state: { status: "error", input: { path: "missing.ts" }, error: "File not found" },
    }));
    insV1Part.run("vp4b", "vm4", V1_ID, 1793527164500, 1793527164500, JSON.stringify({ type: "text", text: "Final V1 answer." }));
    db.close();

    // Beta V2 channel DB (`opencode-next.db`) discovered under opencode2 only.
    const nextId = "ses_NextChannelV2Session001";
    const nextDb = new DatabaseSync(join(opencodeHome, "opencode-next.db"));
    nextDb.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `);
    nextDb.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, NULL, ?, ?)").run(nextId, project, "Beta Channel V2", 1793527400000, 1793527410000);
    nextDb.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("nm1", nextId, "user", 1, 1793527401000, 1793527401000, JSON.stringify({ text: "Hello from opencode-next" }));
    nextDb.close();

    // Legacy pre-1.2 JSON storage session (also mirror V2_ID in storage/ to prove SQLite hides legacy duplicate).
    mkdirSync(join(opencodeHome, "storage", "session", "proj1"), { recursive: true });
    mkdirSync(join(opencodeHome, "storage", "message", LEGACY_JSON_ID), { recursive: true });
    mkdirSync(join(opencodeHome, "storage", "part", "lm1"), { recursive: true });
    mkdirSync(join(opencodeHome, "storage", "part", "lm2"), { recursive: true });
    writeFileSync(join(opencodeHome, "storage", "session", "proj1", `${V2_ID}.json`), JSON.stringify({ id: V2_ID, directory: project, title: "Dup legacy" }));
    writeFileSync(join(opencodeHome, "storage", "session", "proj1", `${LEGACY_JSON_ID}.json`), JSON.stringify({
      id: LEGACY_JSON_ID, directory: project, title: "Legacy JSON Chat", time: { created: 1793526900000, updated: 1793526910000 },
    }));
    writeFileSync(join(opencodeHome, "storage", "message", LEGACY_JSON_ID, "lm1.json"), JSON.stringify({ id: "lm1", role: "user", time: { created: 1793526901000 } }));
    writeFileSync(join(opencodeHome, "storage", "part", "lm1", "lp1.json"), JSON.stringify({ type: "text", text: "Pre-1.2 prompt" }));
    writeFileSync(join(opencodeHome, "storage", "message", LEGACY_JSON_ID, "lm2.json"), JSON.stringify({ id: "lm2", role: "assistant", providerID: "anthropic", modelID: "claude-3-7", time: { created: 1793526905000 } }));
    writeFileSync(join(opencodeHome, "storage", "part", "lm2", "lp2.json"), JSON.stringify({ type: "text", text: "Pre-1.2 answer." }));

    // Verify OpenCode 2 discovery & summaries.
    const v2Entries = discoverOpenCode2SessionEntries(opencodeHome);
    expect(v2Entries.map((e) => e.id)).toEqual([nextId, V2_24_ID, V2_ID]);

    // Case-sensitive Base62 normalization must preserve exact case.
    expect(OpenCode2SessionProvider.normalizeSessionId(`  ${V2_ID}  `)).toBe(V2_ID);
    expect(readOpenCode2TranscriptSync(opencodeHome, V2_ID.toLowerCase()).ok).toBe(false);

    const v2Summary = await OpenCode2SessionProvider.readSummary(opencodeHome, v2Entries[2]!);
    expect(v2Summary).toMatchObject({
      id: V2_ID,
      title: "OpenCode V2 Refactor",
      model: "anthropic/claude-sonnet-4-5",
      cwd: project,
      preview: "Single-pass SQL shipped.",
      previewRole: "bot",
    });

    const v24Summary = await OpenCode2SessionProvider.readSummary(opencodeHome, v2Entries[1]!);
    expect(v24Summary).toMatchObject({
      id: V2_24_ID,
      title: "Hydrate 2.4 session parts",
      model: "openai/gpt-5.3",
      preview: "External session_part hydrated.",
      previewRole: "bot",
    });

    const v2Read = readOpenCode2TranscriptSync(opencodeHome, V2_ID);
    expect(v2Read.ok).toBe(true);
    if (!v2Read.ok) return;
    expect(v2Read.session.agent).toBe("opencode2");
    expect(v2Read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output, m.tool?.ok])).toEqual([
      ["compaction", "bot", undefined, undefined, undefined, undefined],
      ["text", "user", "Ship the SQLite discovery query", undefined, undefined, undefined],
      ["activity", "bot", undefined, "bash", "all passed", true],
      ["text", "bot", "Single-pass SQL shipped.", undefined, undefined, undefined],
    ]);

    const v24Read = readOpenCode2TranscriptSync(opencodeHome, V2_24_ID);
    expect(v24Read.ok).toBe(true);
    if (!v24Read.ok) return;
    expect(v24Read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output])).toEqual([
      ["text", "user", "Hydrate 2.4 session parts", undefined, undefined],
      ["activity", "bot", undefined, "read", "contents"],
      ["text", "bot", "External session_part hydrated.", undefined, undefined],
    ]);

    // Verify OpenCode V1 discovery (post-migration V1 SQLite + non-duplicate legacy JSON; no V2 overlap, no stale V1 resurrection).
    const v1Entries = discoverOpenCodeSessionEntries(opencodeHome);
    expect(v1Entries.map((e) => e.id).sort()).toEqual([V1_ID, LEGACY_JSON_ID].sort());

    const v1Summary = await OpenCodeSessionProvider.readSummary(opencodeHome, v1Entries.find((e) => e.id === V1_ID)!);
    expect(v1Summary).toMatchObject({
      id: V1_ID,
      title: "First V1 question",
      model: "openai/gpt-5.2",
      cwd: project,
      preview: "Final V1 answer.",
      previewRole: "bot",
    });

    const v1Read = readOpenCodeTranscriptSync(opencodeHome, V1_ID);
    expect(v1Read.ok).toBe(true);
    if (!v1Read.ok) return;
    expect(v1Read.session.agent).toBe("opencode");
    expect(v1Read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output, m.tool?.ok])).toEqual([
      ["text", "user", "First V1 question", undefined, undefined, undefined],
      ["text", "bot", "Earlier reply", undefined, undefined, undefined],
      ["text", "user", "Follow-up V1 question", undefined, undefined, undefined],
      ["activity", "bot", undefined, "read", "File not found", false],
      ["text", "bot", "Final V1 answer.", undefined, undefined, undefined],
    ]);

    const legacySummary = await OpenCodeSessionProvider.readSummary(opencodeHome, v1Entries.find((e) => e.id === LEGACY_JSON_ID)!);
    expect(legacySummary).toMatchObject({
      id: LEGACY_JSON_ID,
      title: "Legacy JSON Chat",
      model: "anthropic/claude-3-7",
      preview: "Pre-1.2 answer.",
      previewRole: "bot",
    });
    const legacyRead = readOpenCodeTranscriptSync(opencodeHome, LEGACY_JSON_ID);
    expect(legacyRead.ok).toBe(true);
    if (!legacyRead.ok) return;
    expect(legacyRead.session.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Pre-1.2 prompt"],
      ["bot", "Pre-1.2 answer."],
    ]);
  });
});
