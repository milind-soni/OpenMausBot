import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DeepSeekSessionProvider,
  discoverDeepSeekSessionEntries,
  readDeepSeekTranscriptSync,
} from "./agent-sessions/providers/deepseek.ts";

let root: string;
let dshHome: string;
let project: string;

function writeDshFrames(workspace: string, sessionId: string, rows: Array<Record<string, unknown>>): string {
  const dir = join(dshHome, "sessions", workspace, sessionId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.v4.jsonl.zstd");
  // Emit one zstd frame per row to mirror real dsh multi-frame append logs.
  const frames = rows.map((row) => zstdCompressSync(Buffer.from(`${JSON.stringify(row)}\n`, "utf8")));
  writeFileSync(file, Buffer.concat(frames));
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-deepseek-sessions-"));
  dshHome = join(root, ".dsh");
  project = join(root, "repo");
  mkdirSync(join(dshHome, "sessions"), { recursive: true });
  mkdirSync(project, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("DeepSeekSessionProvider", () => {
  it("reads multi-frame zstd logs, excludes subagents, deduplicates tool calls, and respects title precedence", async () => {
    writeDshFrames("ws-main", "dsh_session_1", [
      { type: "session", version: 4, id: "dsh_session_1", cwd: project, createdAt: "2026-11-01T10:00:00.000Z" },
      { type: "model/selection", time: "2026-11-01T10:00:00.500Z", data: { provider: "deepseek", model: "deepseek-reasoner" } },
      { type: "session/title", time: "2026-11-01T10:00:00.600Z", data: { title: "Fallback title", source: { kind: "fallback" } } },
      { type: "user/message", time: "2026-11-01T10:00:01.000Z", data: { source: { kind: "system" }, content: [{ type: "text", text: "Internal harness prompt" }] } },
      { type: "user/message", time: "2026-11-01T10:00:02.000Z", data: { source: { kind: "user" }, content: [{ type: "text", text: "Optimize the frame parser" }] } },
      {
        type: "assistant/message",
        time: "2026-11-01T10:00:03.000Z",
        data: {
          message: {
            source: { provider: "deepseek", model: "deepseek-reasoner" },
            content: [
              { type: "text", text: "Let me run the benchmark first." },
              { type: "tool-call", id: "call-1", name: "bash", arguments: JSON.stringify({ command: "pnpm vitest" }) },
            ],
          },
        },
      },
      // Duplicate tool/call event with same callId should update rather than duplicate.
      { type: "tool/call", time: "2026-11-01T10:00:03.500Z", data: { callId: "call-1", name: "bash", arguments: { command: "pnpm vitest" } } },
      { type: "tool/result", time: "2026-11-01T10:00:04.000Z", data: { message: { toolCallId: "call-1", content: [{ type: "text", text: "passed in 120ms" }], isError: false } } },
      { type: "assistant/message", time: "2026-11-01T10:00:05.000Z", data: { message: { content: "Benchmark complete." } } },
      { type: "session/title", time: "2026-11-01T10:00:06.000Z", data: { title: "Frame Parser Optimization", source: { kind: "ai" } } },
    ]);

    // Subagent log should be excluded from summary and refused on transcript read.
    writeDshFrames("ws-main", "dsh_subagent_1", [
      { type: "session", version: 4, id: "dsh_subagent_1", cwd: project, origin: "subagent", delegationDepth: 1, createdAt: "2026-11-01T10:00:02.000Z" },
      { type: "user/message", time: "2026-11-01T10:00:03.000Z", data: { content: "Subagent secret work" } },
    ]);

    const entries = discoverDeepSeekSessionEntries(dshHome);
    expect(entries.map((e) => e.id).sort()).toEqual(["dsh_session_1", "dsh_subagent_1"]);

    const mainEntry = entries.find((e) => e.id === "dsh_session_1")!;
    const subEntry = entries.find((e) => e.id === "dsh_subagent_1")!;

    expect(await DeepSeekSessionProvider.readSummary(dshHome, subEntry)).toBeNull();
    const summary = await DeepSeekSessionProvider.readSummary(dshHome, mainEntry);
    expect(summary).toMatchObject({
      id: "dsh_session_1",
      title: "Frame Parser Optimization",
      preview: "Benchmark complete.",
      previewRole: "bot",
      model: "deepseek/deepseek-reasoner",
      cwd: project,
    });

    const read = readDeepSeekTranscriptSync(dshHome, "dsh_session_1");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text, m.tool?.name, m.tool?.output, m.tool?.ok])).toEqual([
      ["text", "user", "Optimize the frame parser", undefined, undefined, undefined],
      ["text", "bot", "Let me run the benchmark first.", undefined, undefined, undefined],
      ["activity", "bot", undefined, "bash", "passed in 120ms", true],
      ["text", "bot", "Benchmark complete.", undefined, undefined, undefined],
    ]);

    const subRead = readDeepSeekTranscriptSync(dshHome, "dsh_subagent_1");
    expect(subRead.ok).toBe(false);
    if (!subRead.ok) expect(subRead.reason).toBe("empty");
  });

  it("trims pre-compaction messages at compaction/end boundary and keeps a single divider", () => {
    writeDshFrames("ws-comp", "dsh_compacted", [
      { type: "session", version: 4, id: "dsh_compacted", cwd: project, createdAt: "2026-11-01T10:00:00.000Z" },
      { type: "user/message", time: "2026-11-01T10:00:01.000Z", data: { content: "Old message before compaction" } },
      { type: "assistant/message", time: "2026-11-01T10:00:02.000Z", data: { message: { content: "Old reply" } } },
      { type: "compaction/summary", time: "2026-11-01T10:01:00.000Z", data: { compactionId: "cmp-1" } },
      { type: "compaction/end", time: "2026-11-01T10:01:00.500Z", data: { compactionId: "cmp-1" } },
      { type: "user/message", time: "2026-11-01T10:01:01.000Z", data: { content: "Fresh question after compaction" } },
      { type: "assistant/message", time: "2026-11-01T10:01:02.000Z", data: { message: { content: "Fresh answer." } } },
    ]);

    const read = readDeepSeekTranscriptSync(dshHome, "dsh_compacted");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((m) => [m.kind, m.role, m.text])).toEqual([
      ["compaction", "bot", undefined],
      ["text", "user", "Fresh question after compaction"],
      ["text", "bot", "Fresh answer."],
    ]);
  });
});
