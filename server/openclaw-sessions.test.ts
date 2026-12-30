import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  discoverOpenClawSessionEntries,
  isPrimaryOpenClawTranscriptFile,
  OpenClawSessionProvider,
  readOpenClawTranscriptSync,
} from "./agent-sessions/providers/openclaw.ts";

let root: string;
let openclawHome: string;
let legacyHome: string;
let project: string;

const MAIN_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LEGACY_UUID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SUBAGENT_UUID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CHECKPOINT_UUID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-openclaw-sessions-"));
  openclawHome = join(root, ".openclaw");
  legacyHome = join(root, ".clawdbot");
  project = join(root, "repo");
  mkdirSync(openclawHome, { recursive: true });
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("OpenClawSessionProvider", () => {
  it("discovers primary JSONL across .openclaw and legacy .clawdbot, enforces sessions-only depth guard, applies sessions.json sidecars, and resolves leaf/side/compaction trees", async () => {
    const mainSessions = join(openclawHome, "agents", "main", "sessions");
    const embeddedOther = join(openclawHome, "agents", "main", "embedded-tool");
    const legacySessions = join(legacyHome, "agents", "main", "sessions");
    mkdirSync(mainSessions, { recursive: true });
    mkdirSync(embeddedOther, { recursive: true });
    mkdirSync(legacySessions, { recursive: true });

    // Non-`sessions` sibling directory must never be entered (Orca #11394).
    writeFileSync(join(embeddedOther, "ignored-tool.jsonl"), `${JSON.stringify({
      type: "session", id: "ignored-tool", cwd: project, timestamp: "2026-11-01T10:00:00.000Z",
    })}\n`);

    // Primary transcript with compaction, branch/leaf navigation, side-append exclusion, and a large >512B toolResult.
    const hugeToolPayload = "line ".repeat(400);
    writeFileSync(join(mainSessions, `${MAIN_UUID}.jsonl`), [
      { type: "session", version: 3, id: MAIN_UUID, cwd: project, timestamp: "2026-11-01T10:00:00.000Z" },
      { type: "model_change", id: "mc1", parentId: null, provider: "anthropic", modelId: "claude-sonnet-4-5", timestamp: "2026-11-01T10:00:01.000Z" },
      { type: "message", id: "u1", parentId: "mc1", timestamp: "2026-11-01T10:00:02.000Z", message: { role: "user", content: "Old turn before compaction" } },
      { type: "compaction", id: "cmp1", parentId: "u1", firstKeptEntryId: "u2", timestamp: "2026-11-01T10:00:05.000Z" },
      { type: "message", id: "u2", parentId: "cmp1", timestamp: "2026-11-01T10:00:06.000Z", message: { role: "user", content: "Run openclaw diagnostics" } },
      {
        type: "message", id: "a2", parentId: "u2", timestamp: "2026-11-01T10:00:07.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          content: [
            { type: "toolCall", id: "call-1", name: "exec", arguments: { command: "openclaw doctor" } },
            { type: "text", text: "Diagnostics complete." },
          ],
        },
      },
      {
        type: "message", id: "tr2", parentId: "a2", timestamp: "2026-11-01T10:00:08.000Z",
        message: { role: "toolResult", toolCallId: "call-1", isError: false, content: [{ type: "text", text: `doctor ok ${hugeToolPayload}` }] },
      },
      // Abandoned branch off `tr2`
      { type: "message", id: "u-abandoned", parentId: "tr2", timestamp: "2026-11-01T10:00:09.000Z", message: { role: "user", content: "Abandoned branch prompt" } },
      // Leaf navigation rewinds active leaf back to `tr2`, then continues on `u3` -> `a3`
      { type: "leaf", id: "leaf-1", parentId: "u-abandoned", targetId: "tr2", timestamp: "2026-11-01T10:00:10.000Z" },
      { type: "message", id: "u3", parentId: "leaf-1", timestamp: "2026-11-01T10:00:11.000Z", message: { role: "user", content: "Summarize findings" } },
      { type: "message", id: "a3", parentId: "u3", timestamp: "2026-11-01T10:00:12.000Z", message: { role: "assistant", content: [{ type: "text", text: "Everything is healthy." }] } },
      // Side-append entry must not hijack the main active leaf.
      { type: "message", id: "side-1", parentId: "a3", appendMode: "side", timestamp: "2026-11-01T10:00:13.000Z", message: { role: "user", content: "Side note excluded" } },
    ].map((row) => JSON.stringify(row)).join("\n"));

    // Excluded artifacts in sessions/: subagent via sessions.json, compaction checkpoint, trajectory, reset archive, symlink.
    writeFileSync(join(mainSessions, `${SUBAGENT_UUID}.jsonl`), [
      { type: "session", version: 3, id: SUBAGENT_UUID, cwd: project, timestamp: "2026-11-01T10:00:00.000Z" },
      { type: "message", id: "su1", parentId: null, timestamp: "2026-11-01T10:00:01.000Z", message: { role: "user", content: "Subagent work" } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    writeFileSync(join(mainSessions, `${MAIN_UUID}.checkpoint.${CHECKPOINT_UUID}.jsonl`), "{\"type\":\"session\"}\n");
    writeFileSync(join(mainSessions, `${MAIN_UUID}.trajectory.jsonl`), "{\"type\":\"session\"}\n");
    writeFileSync(join(mainSessions, `${MAIN_UUID}.jsonl.reset.2026-11-01T10-00-00Z`), "{\"type\":\"session\"}\n");
    symlinkSync(join(mainSessions, `${MAIN_UUID}.jsonl`), join(mainSessions, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jsonl"));

    // Sidecar `sessions.json` enriches title on MAIN_UUID and marks SUBAGENT_UUID as spawnedBy.
    writeFileSync(join(mainSessions, "sessions.json"), JSON.stringify({
      "agent:main:primary": {
        sessionId: MAIN_UUID,
        label: "OpenClaw Doctor Run",
        modelProvider: "anthropic",
        model: "claude-sonnet-4-5",
      },
      "agent:main:subagent:1": {
        sessionId: SUBAGENT_UUID,
        spawnedBy: "agent:main:primary",
        spawnDepth: 1,
      },
    }));

    // Legacy `~/.clawdbot` session merged automatically.
    writeFileSync(join(legacySessions, `${LEGACY_UUID}.jsonl`), [
      { type: "session", version: 2, id: LEGACY_UUID, cwd: project, timestamp: "2026-10-20T08:00:00.000Z" },
      { type: "message", id: "lu1", timestamp: "2026-10-20T08:00:01.000Z", message: { role: "user", content: "Legacy clawdbot question" } },
      { type: "message", id: "la1", timestamp: "2026-10-20T08:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Legacy answer." }] } },
    ].map((row) => JSON.stringify(row)).join("\n"));

    expect(isPrimaryOpenClawTranscriptFile(`${MAIN_UUID}.jsonl`)).toBe(true);
    expect(isPrimaryOpenClawTranscriptFile(`${MAIN_UUID}.checkpoint.${CHECKPOINT_UUID}.jsonl`)).toBe(false);
    expect(isPrimaryOpenClawTranscriptFile(`${MAIN_UUID}.trajectory.jsonl`)).toBe(false);
    expect(isPrimaryOpenClawTranscriptFile("sessions.json")).toBe(false);

    const entries = discoverOpenClawSessionEntries(openclawHome);
    expect(entries.map((e) => e.id).sort()).toEqual([MAIN_UUID, LEGACY_UUID].sort());

    const mainEntry = entries.find((e) => e.id === MAIN_UUID)!;
    const summary = await OpenClawSessionProvider.readSummary(openclawHome, mainEntry);
    expect(summary).toMatchObject({
      id: MAIN_UUID,
      title: "OpenClaw Doctor Run",
      model: "anthropic/claude-sonnet-4-5",
      cwd: project,
    });

    const read = readOpenClawTranscriptSync(openclawHome, MAIN_UUID);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.ok])).toEqual([
      ["compaction", "bot", undefined, undefined, undefined],
      ["text", "user", "Run openclaw diagnostics", undefined, undefined],
      ["activity", "bot", undefined, "exec", true],
      ["text", "bot", "Diagnostics complete.", undefined, undefined],
      ["text", "user", "Summarize findings", undefined, undefined],
      ["text", "bot", "Everything is healthy.", undefined, undefined],
    ]);
    expect(read.session.messages[2]?.tool?.output).toContain("doctor ok");

    // `textOnly: true` fast buffer path preserves tree links across >512B toolResult while omitting tool activity.
    const textOnlyRead = readOpenClawTranscriptSync(openclawHome, MAIN_UUID, { textOnly: true });
    expect(textOnlyRead.ok).toBe(true);
    if (!textOnlyRead.ok) return;
    expect(textOnlyRead.session.messages.map((m) => [m.kind, m.role, m.text])).toEqual([
      ["compaction", "bot", undefined],
      ["text", "user", "Run openclaw diagnostics"],
      ["text", "bot", "Diagnostics complete."],
      ["text", "user", "Summarize findings"],
      ["text", "bot", "Everything is healthy."],
    ]);

    // Legacy parentless canonical rows read cleanly from `.clawdbot`.
    const legacyRead = readOpenClawTranscriptSync(openclawHome, LEGACY_UUID);
    expect(legacyRead.ok).toBe(true);
    if (!legacyRead.ok) return;
    expect(legacyRead.session.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Legacy clawdbot question"],
      ["bot", "Legacy answer."],
    ]);

    // Always cross-agent (no native OpenClaw driver in OpenMausBot).
    expect(OpenClawSessionProvider.resolveSource({
      entry: { driver: "claudeAgent" } as never,
      instanceId: "claude",
      dataDir: root,
      env: { OPENCLAW_STATE_DIR: openclawHome },
      isNative: false,
    })).toEqual({
      agent: "openclaw",
      home: openclawHome,
      native: false,
      nonNativeReason: "cross-agent",
    });
  });
});
