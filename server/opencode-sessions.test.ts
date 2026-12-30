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

let root: string;
let opencodeHome: string;
let project: string;

const V2_ID = "ses_31a302648ffejf6Lsjqf9doqEy";
const V1_ID = "ses_99ZzAbCdEfGhIjKlMnOpQrStUv";
const V1_STALE_ID = "ses_staleDeletedV2Copy000001";
const LEGACY_JSON_ID = "ses_legacyPre12JsonSession01";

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

describe("OpenCodeSessionProvider", () => {
  it("reads V1 SQLite and legacy JSON sessions without duplicating migrated V2 rows", async () => {
    const db = new DatabaseSync(join(opencodeHome, "opencode.db"));
    db.exec(`
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `);
    const MIGRATED_AT = 1793527150000;
    db.prepare("INSERT INTO kv VALUES ('migration.v1-v2', ?, ?, ?)").run(JSON.stringify({ phase: "completed" }), MIGRATED_AT, MIGRATED_AT);
    db.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, NULL, ?, ?, NULL)").run(V2_ID, project, "OpenCode V2", 1793527200000, 1793527260000);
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
