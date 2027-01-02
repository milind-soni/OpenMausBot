import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import type { Message } from "../store.ts";
import { toolResultPrefix } from "../tool-results.ts";
import { pageMessage, TOOL_OUTPUT_PREVIEW } from "./message-pages.ts";

const step = (output: string | undefined, extra: Partial<Message> = {}): Message => ({
  id: "m1", role: "bot", kind: "activity", at: 1, text: "", turnId: "t1",
  tool: { name: "Read", ok: true, summary: "read notes.md", input: JSON.stringify({ path: "notes.md", text: "x".repeat(5_000) }), output },
  ...extra,
} as Message);

describe("pageMessage", () => {
  it("leaves a step whose output fits the preview exactly as stored", () => {
    for (const output of [undefined, "", "short", "y".repeat(TOOL_OUTPUT_PREVIEW)]) {
      const message = step(output);
      expect(pageMessage(message)).toBe(message);
    }
  });

  it("cuts a long output to its start, marks it clipped and keeps everything else", () => {
    const message = step("z".repeat(6_000));
    const paged = pageMessage(message) as Message;
    expect(paged.tool).toEqual({ ...message.tool, output: "z".repeat(TOOL_OUTPUT_PREVIEW), clipped: true });
    expect(paged.tool!.input).toBe(message.tool!.input);
    expect({ ...paged, tool: undefined }).toEqual({ ...message, tool: undefined });
    expect(message.tool!.output).toHaveLength(6_000);
    expect(message.tool).not.toHaveProperty("clipped");
  });

  it("never splits a surrogate pair at the cut", () => {
    const output = `${"a".repeat(TOOL_OUTPUT_PREVIEW - 1)}😀${"b".repeat(50)}`;
    const paged = pageMessage(step(output)) as Message;
    expect(paged.tool!.output).toBe("a".repeat(TOOL_OUTPUT_PREVIEW - 1));
    expect(paged.tool).toHaveProperty("clipped", true);
  });

  it("shows the start as it was written, whatever its letters", () => {
    for (const start of ["café ", "出力の行 ", "😀 ", "half a pair \ud83d and \ude00 "]) {
      const output = `x${start.repeat(2_000)}`;
      expect((pageMessage(step(output)) as Message).tool!.output).toBe(toolResultPrefix(output, TOOL_OUTPUT_PREVIEW));
    }
  });

  it("holds no more of a long output in memory than the start it shows", () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const heapUsed = () => { collect(); return process.memoryUsage().heapUsed; };
    // As messages.db gives it, in one piece: 100 of them are 20 MB.
    const stored = (index: number) => JSON.parse(JSON.stringify(step(`${index} `.padEnd(200_000, "line of output ")))) as Message;
    const before = heapUsed();
    const shown = Array.from({ length: 100 }, (_, index) => (pageMessage(stored(index)) as Message).tool!.output!);
    expect(heapUsed() - before).toBeLessThan(5_000_000);
    expect(shown.map((output) => output.length)).toEqual(shown.map(() => TOOL_OUTPUT_PREVIEW));
  });

  it("keeps whole the rows whose output is the reply itself", () => {
    const long = "r".repeat(6_000);
    const rows: Array<Partial<Message>> = [
      { relay: { kind: "told", email: "bob@example.com", name: "Bob" } },
      { roomRequest: { id: "q1", phase: "result" } },
      { comm: { groupId: "g1", withBotId: "b2", withName: "Ada", withColor: "blue" } },
      { threadRef: { botId: "b1", threadId: "th2", title: "Side job" } },
      { kind: "text" },
    ];
    for (const extra of rows) {
      const message = step(long, extra);
      expect(pageMessage(message)).toBe(message);
    }
  });

  it("keeps Telegram reference metadata on the server without changing the client message text", () => {
    const message: Message = { id: "m1", role: "user", kind: "text", at: 1, text: "Explain this", telegramReplyContext: "Earlier reference" };
    expect(pageMessage(message)).toEqual({ id: "m1", role: "user", kind: "text", at: 1, text: "Explain this" });
    expect(message.telegramReplyContext).toBe("Earlier reference");
  });

  it("still drops a screen's picture", () => {
    const screen = { id: "s1", role: "bot", kind: "screen", at: 1, text: "", png: "iVBOR" } as Message;
    expect(pageMessage(screen)).toEqual({ id: "s1", role: "bot", kind: "screen", at: 1, text: "", hasImage: true });
  });

  it("omits subagent activity entries from paged messages, records entryCount, and leaves the stored row intact", () => {
    const subagentRow = {
      id: "sub-1", role: "bot", kind: "subagent", at: 1, turnId: "t1",
      subagent: {
        agentId: "a1", parentItemId: "p1", description: "Audit repo", subagentType: "Explore",
        status: "done", startedAt: 100, completedAt: 500, model: "haiku",
        entries: [
          { kind: "text", text: "Checking files" },
          { kind: "tool", itemId: "tool-1", name: "Read", input: "a.ts", output: "x".repeat(5_000), ok: true },
        ],
        omittedEntries: 3, output: "Summary",
      },
    } as Message;
    const paged = pageMessage(subagentRow) as Message;
    expect(paged.subagent).toEqual({
      ...subagentRow.subagent,
      entries: [],
      entryCount: 2,
    });
    expect(subagentRow.subagent!.entries).toHaveLength(2);
    expect(subagentRow.subagent).not.toHaveProperty("entryCount");

    const emptyRow = { ...subagentRow, id: "sub-empty", subagent: { ...subagentRow.subagent!, entries: [] } } as Message;
    expect(pageMessage(emptyRow)).toBe(emptyRow);
  });
});
