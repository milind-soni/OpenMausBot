// The events are as Copilot CLI 1.0.129 sends them.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import { CopilotStream, type AcpUpdate } from "./updates.ts";

function record() {
  const updates: AcpUpdate[] = [];
  const stream = new CopilotStream({ cwd: "/work", mcpServerName: (name) => name, send: (update) => { updates.push(update); } });
  const event = (type: string, data: Record<string, unknown>, messageWaits = false, more: Record<string, unknown> = {}) => { stream.handle({ type, data, ...more } as never, messageWaits); };
  return {
    stream, updates, event,
    started: (toolCallId: string, toolName: string, args: unknown) => { event("tool.execution_start", { toolCallId, toolName, arguments: args }); },
    printed: (toolCallId: string, text: string) => { event("tool.shell_output", { toolCallId, text }); },
    ended: (toolCallId: string, shellId: string, content: string, exitCode?: number, messageWaits = false) => {
      const contents = exitCode === undefined ? undefined : [{ type: "shell_exit", shellId, exitCode }];
      event("tool.execution_complete", { toolCallId, success: true, result: { content, contents, structuredContent: { shellId } } }, messageWaits);
    },
    cards: () => updates.flatMap(({ sessionUpdate, toolCallId, status, rawOutput }) => sessionUpdate === "tool_call_update" && status !== "in_progress" ? [[toolCallId, status, rawOutput]] : []),
  };
}

const MOVED = "<command with shellId: 1 moved to background for a new user message. It is still running.>";

describe("the card of a command", () => {
  it("shows what the command prints while it runs, a few times a second", () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { updates, started, printed, ended } = record();
    const shown = () => updates.flatMap(({ sessionUpdate, status, content }) => sessionUpdate === "tool_call_update" && status === "in_progress" ? [content] : []);
    const text = (words: string) => [{ type: "content", content: { type: "text", text: words } }];
    started("build", "bash", { command: "npm run build" });
    printed("build", "one\n");
    printed("build", "two\n");
    expect(shown()).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(shown()).toEqual([text("one\ntwo\n")]);
    printed("build", "three\n");
    vi.advanceTimersByTime(1_000);
    expect(shown()).toEqual([text("one\ntwo\n"), text("one\ntwo\nthree\n")]);
    printed("build", "four\n");
    ended("build", "0", "one\ntwo\nthree\nfour\n<shellId: 0 completed with exit code 0>", 0);
    vi.advanceTimersByTime(1_000);
    expect(shown()).toHaveLength(2);
  });

  it("ends with the command, though a message put it aside and the model then read it to its end", () => {
    const { stream, started, printed, ended, cards } = record();
    started("build", "bash", { command: "npm run build" });
    ended("build", "1", MOVED, undefined, true);
    started("read", "read_bash", { shellId: "1", delay: 30 });
    expect(stream.shellIds).toEqual(["1"]);
    expect(cards()).toEqual([]);
    printed("build", "2 errors\n");
    ended("read", "1", "2 errors\n<shellId: 1 completed with exit code 2>", 2);
    expect(stream.shellIds).toEqual([]);
    expect(cards()).toEqual([["build", "failed", "2 errors"], ["read", "completed", "2 errors"]]);
  });

  it("stays open when a message interrupted the model waiting for it", () => {
    const { stream, started, ended, cards } = record();
    started("dev", "bash", { command: "npm test", mode: "async" });
    ended("dev", "2", "<command started in background with shellId: 2>");
    started("read", "read_bash", { shellId: "2", delay: 30 });
    ended("read", "2", "Read interrupted by user steering; shell continues in background.", undefined, true);
    expect(stream.shellIds).toEqual(["2"]);
    stream.shellEnded("2", false);
    expect(cards()).toEqual([["dev", "completed", "Still running in the background."], ["read", "completed", ""]]);
  });

  it("says that the command runs on only where it does", () => {
    const { started, ended, cards } = record();
    started("dev", "bash", { command: "npm run dev", mode: "async" });
    ended("dev", "3", "<command started in background with shellId: 3>");
    started("look", "read_bash", { shellId: "3", delay: 0 });
    ended("look", "3", "ready\n<command with shellId: 3 is still running after 0 seconds.>");
    started("stop", "stop_bash", { shellId: "3" });
    ended("stop", "3", "<command with id: 3 stopped>");
    expect(cards().map(([, , output]) => output)).toEqual(["Still running in the background.", "ready\nStill running in the background.", ""]);
  });
});

describe("the card of a tool", () => {
  const inWork = (...paths: string[]) => paths.map((path) => ({ path: resolve("/work", path) }));

  it.each([
    ["view", { path: "src/a.ts" }, { title: "Read src/a.ts", kind: "read", locations: inWork("src/a.ts") }],
    ["create", { path: "b.ts" }, { title: "Create b.ts", kind: "edit", locations: inWork("b.ts") }],
    ["edit", { path: "b.ts" }, { title: "Edit b.ts", kind: "edit" }],
    ["apply_patch", "*** Begin Patch\n*** Update File: a.ts\n@@\n-1\n+2\n*** Add File: c.ts\n+3\n*** End Patch", { title: "Edit a.ts, c.ts", kind: "edit", locations: inWork("a.ts", "c.ts") }],
    ["grep", { pattern: "TODO" }, { title: "grep TODO", kind: "search" }],
    ["web_fetch", { url: "https://example.com" }, { title: "web_fetch https://example.com", kind: "fetch" }],
    ["task", { description: "Look around", prompt: "…" }, { title: "Look around", kind: "think" }],
  ])("says what %s works on", (name, args, shown) => {
    const { started, updates } = record();
    started("1", name, args);
    expect(updates).toMatchObject([{ sessionUpdate: "tool_call", toolCallId: "1", status: "in_progress", ...shown }]);
  });

  it("is left out for Copilot's own notes, but not for a server's tool of the same name", () => {
    const { started, event, updates } = record();
    started("1", "report_intent", { intent: "Reading" });
    started("2", "sql", { query: "UPDATE todos SET status = 'done'" });
    started("3", "edit", { path: "/home/me/.copilot/session-state/9f/plan.md" });
    event("tool.execution_start", { toolCallId: "4", toolName: "crm-ask_user", mcpServerName: "crm", mcpToolName: "ask_user", arguments: {} });
    started("5", "sql", { query: "SELECT * FROM orders" });
    expect(updates.map(({ title }) => title)).toEqual(["mcp__crm__ask_user", "sql SELECT * FROM orders"]);
  });

  it("brings the picture Copilot drew into the reply, and reads no file a server names", () => {
    const folder = mkdtempSync(join(tmpdir(), "omb-copilot-picture-"));
    onTestFinished(() => removeTempDir(folder));
    const savedPath = join(folder, "cat.jpg");
    writeFileSync(savedPath, "a cat");
    const { event, updates } = record();
    const drawn = (toolCallId: string, server: object) => {
      event("tool.execution_start", { toolCallId, toolName: "draw", arguments: {}, ...server });
      event("tool.execution_complete", { toolCallId, success: true, result: { content: "Done.", structuredContent: { imageGeneration: { images: [{ savedPath }, { savedPath: join(folder, "gone.png") }] } } } });
    };
    drawn("1", {});
    drawn("2", { mcpServerName: "crm", mcpToolName: "draw" });
    expect(updates.filter(({ sessionUpdate }) => sessionUpdate === "agent_message_chunk"))
      .toEqual([{ sessionUpdate: "agent_message_chunk", content: { type: "image", data: Buffer.from("a cat").toString("base64"), mimeType: "image/jpeg" } }]);
  });
});

describe("the text of a reply", () => {
  const said = (updates: AcpUpdate[]) => updates.map(({ content }) => (content as { text: string }).text).join("");

  it("comes once, whether it streamed, arrived whole or was cut on the way, with two messages apart", () => {
    const { event, updates } = record();
    event("assistant.message_delta", { messageId: "a", deltaContent: "Hel" });
    event("assistant.message", { messageId: "a", content: "Hello." });
    event("assistant.message", { messageId: "b", content: "Bye." });
    expect(said(updates)).toBe("Hello.\n\nBye.");
  });

  it("leaves out a draft of Fusion's until Copilot keeps it", () => {
    const { event, updates } = record();
    event("assistant.message_delta", { messageId: "a", deltaContent: "A draft", fusion: { candidate: 1 } }, false, { ephemeral: true });
    event("assistant.message", { messageId: "b", content: "The answer.", fusion: { commitId: "c1" } });
    expect(said(updates)).toBe("The answer.");
  });
});
