import { describe, expect, it } from "vitest";

import { contextCommandBlock, CONTEXT_COMMAND_HEADER, CONTEXT_COMMAND_MAX_CHARS, runContextCommand } from "./context-command.ts";

describe("context-command", () => {
  it("adds nothing when the bot has no command", async () => {
    expect(await runContextCommand({ message: "hello" })).toBe("");
    expect(await contextCommandBlock({ command: "   ", message: "hello" })).toBe("");
  });

  it("receives the message on stdin and returns the trimmed stdout", async () => {
    const out = await runContextCommand({ command: "cat", message: "what did we decide about deploy?" });
    expect(out).toBe("what did we decide about deploy?");
  });

  it("wraps the output under a header so the model knows where it came from", async () => {
    const block = await contextCommandBlock({ command: "echo note-from-notes", message: "anything" });
    expect(block).toBe(`${CONTEXT_COMMAND_HEADER}\nnote-from-notes`);
  });

  it("returns nothing when the command fails and the turn goes on", async () => {
    expect(await runContextCommand({ command: "exit 3", message: "x" })).toBe("");
  });

  it("kills a command that runs past its timeout", async () => {
    const started = Date.now();
    const out = await runContextCommand({ command: "sleep 5", message: "x", timeoutMs: 150 });
    expect(out).toBe("");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("caps a long output", async () => {
    const out = await runContextCommand({ command: "yes abcdefghij", message: "x", maxChars: 200, timeoutMs: 1_000 });
    expect(out.length).toBeLessThanOrEqual(200);
  });

  it("keeps a long default output within the limit", async () => {
    const out = await runContextCommand({ command: "seq 1 20000", message: "x", timeoutMs: 2_000 });
    expect(out.length).toBeLessThanOrEqual(CONTEXT_COMMAND_MAX_CHARS);
  });
});
