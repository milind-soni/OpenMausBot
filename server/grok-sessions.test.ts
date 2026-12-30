import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  discoverGrokSessionEntries,
  GrokSessionProvider,
  readGrokTranscriptSync,
} from "./agent-sessions/providers/grok.ts";

let root: string;
let grokHome: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-grok-sessions-"));
  grokHome = join(root, ".grok");
  project = join(root, "grok-workspace");
  mkdirSync(join(grokHome, "sessions"), { recursive: true });
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("GrokSessionProvider", () => {
  it("coalesces updates.jsonl chunks, pairs tool calls/updates, and skips subagents", async () => {
    const encodedCwd = encodeURIComponent(project);
    const sessionDir = join(grokHome, "sessions", encodedCwd, "grok-sess-1");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "summary.json"), JSON.stringify({
      title: "Grok CLI Review",
      cwd: project,
      current_model_id: "grok-code-fast-1",
      created_at: "2026-11-01T10:00:00.000Z",
    }));
    writeFileSync(join(sessionDir, "updates.jsonl"), [
      { params: { _meta: { agentTimestampMs: 1793527201000 }, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Check " } } } },
      { params: { _meta: { agentTimestampMs: 1793527201100 }, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "the build." } } } },
      { params: { _meta: { agentTimestampMs: 1793527202000 }, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "bash", rawInput: { command: "pnpm build" } } } },
      { params: { _meta: { agentTimestampMs: 1793527202500 }, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "dist built" } } },
      { params: { _meta: { agentTimestampMs: 1793527203000 }, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build " } } } },
      { params: { _meta: { agentTimestampMs: 1793527203100 }, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "succeeded." } } } },
    ].map((row) => JSON.stringify(row)).join("\n"));

    // Subagent folder must be skipped.
    const subDir = join(grokHome, "sessions", encodedCwd, "subagents", "sub-1");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "chat_history.jsonl"), `${JSON.stringify({ role: "user", content: "Subagent work" })}\n`);

    const entries = discoverGrokSessionEntries(grokHome);
    expect(entries.map((e) => e.id)).toEqual(["grok-sess-1"]);

    const summary = await GrokSessionProvider.readSummary(grokHome, entries[0]!);
    expect(summary).toMatchObject({
      id: "grok-sess-1",
      title: "Grok CLI Review",
      cwd: project,
      model: "grok-code-fast-1",
      preview: "Build succeeded.",
      previewRole: "bot",
    });

    const read = readGrokTranscriptSync(grokHome, "grok-sess-1");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output, m.tool?.ok])).toEqual([
      ["text", "user", "Check the build.", undefined, undefined, undefined],
      ["activity", "bot", undefined, "bash", "dist built", true],
      ["text", "bot", "Build succeeded.", undefined, undefined, undefined],
    ]);
  });

  it("falls back to chat_history.jsonl and resolves cwd from .cwd or URL-decoded parent dir", async () => {
    const cwdDir = join(grokHome, "sessions", "encoded-dir");
    const sessionDir = join(cwdDir, "grok-chat-only");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(cwdDir, ".cwd"), `${project}\n`);
    writeFileSync(join(sessionDir, "chat_history.jsonl"), [
      { role: "user", content: "Inspect logs", timestamp: "2026-11-01T11:00:00.000Z" },
      {
        role: "assistant",
        content: "Running grep.",
        timestamp: "2026-11-01T11:00:01.000Z",
        tool_calls: [{ id: "c1", function: { name: "grep", arguments: JSON.stringify({ pattern: "ERR" }) } }],
      },
      { role: "tool", tool_call_id: "c1", content: "0 matches", timestamp: "2026-11-01T11:00:02.000Z" },
      { role: "assistant", content: "No errors found.", timestamp: "2026-11-01T11:00:03.000Z" },
    ].map((row) => JSON.stringify(row)).join("\n"));

    const entries = discoverGrokSessionEntries(grokHome);
    expect(entries.map((e) => e.id)).toEqual(["grok-chat-only"]);
    const read = readGrokTranscriptSync(grokHome, "grok-chat-only");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.cwd).toBe(project);
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output])).toEqual([
      ["text", "user", "Inspect logs", undefined, undefined],
      ["text", "bot", "Running grep.", undefined, undefined],
      ["activity", "bot", undefined, "grep", "0 matches"],
      ["text", "bot", "No errors found.", undefined, undefined],
    ]);
  });

  it("treats grokAgent as native and grokBuild as cross-agent replay", () => {
    const native = GrokSessionProvider.resolveSource({
      entry: { driver: "grokAgent" } as never,
      instanceId: "grok",
      dataDir: root,
      env: { GROK_HOME: grokHome },
      isNative: true,
    });
    expect(native).toMatchObject({ agent: "grok", home: grokHome, native: true, instanceId: "grok" });

    const grokBuild = GrokSessionProvider.resolveSource({
      entry: { driver: "grokBuild" } as never,
      instanceId: "grokBuild",
      dataDir: root,
      env: { GROK_HOME: grokHome },
      isNative: true,
    });
    expect(grokBuild).toMatchObject({ agent: "grok", home: grokHome, native: false, nonNativeReason: "cross-agent" });
  });
});
