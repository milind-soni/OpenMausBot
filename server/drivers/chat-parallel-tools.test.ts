import { describe, expect, it } from "vitest";

import type { ChatToolResult, ChatToolSession } from "./chat-mcp-tools.ts";
import type { ChatToolCall } from "./openai-chat-protocol.ts";
import { dispatchToolBatch, partitionToolBatch } from "./chat-parallel-tools.ts";

const makeCall = (id: string, name: string, args: Record<string, unknown> = {}): ChatToolCall => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

describe("chat-parallel-tools", () => {
  it("partitions consecutive read-only runs into parallel groups while keeping mutating calls sequential", () => {
    const calls = [makeCall("1", "read_a"), makeCall("2", "read_b"), makeCall("3", "write_c"), makeCall("4", "read_d")];
    const groups = partitionToolBatch(calls, (call) =>
      call.function.name.startsWith("read_") ? { call, args: {}, title: call.function.name } : null,
    );
    expect(groups.map((g) => g.kind === "parallel" ? g.calls.map((c) => c.call.id) : g.call.id)).toEqual([["1", "2"], "3", "4"]);
  });

  it("executes consecutive read-only calls concurrently and preserves exact original completion order", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const started: string[] = [];
    const completed: string[] = [];
    const delays: Record<string, number> = { r1: 45, r2: 10, r3: 25, w1: 5 };

    const tools = {
      validate: () => {},
      view: (name: string, args: Record<string, unknown>) => ({ title: name, input: args, ask: false }),
      isReadOnly: (name: string) => name.startsWith("r"),
      execute: async (name: string): Promise<ChatToolResult> => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, delays[name] ?? 5));
        inFlight -= 1;
        return { ok: true, text: `done:${name}` };
      },
    } as unknown as ChatToolSession;

    const batch = [makeCall("c1", "r1"), makeCall("c2", "r2"), makeCall("c3", "r3"), makeCall("c4", "w1")];
    await dispatchToolBatch(
      batch,
      {
        tools,
        signal: new AbortController().signal,
        safeText: (s) => s,
        preview: () => undefined,
        isFullAccess: () => true,
        isFloored: () => false,
        isRepeatRefused: () => false,
        onStart: (item) => started.push(item.call.id),
        onImages: (res) => res,
        onComplete: (item, res) => completed.push(`${item.call.id}:${res.text}`),
      },
      async (call) => {
        started.push(call.id);
        const res = await tools.execute(call.function.name, {}, new AbortController().signal);
        completed.push(`${call.id}:${res.text}`);
      },
    );

    // All 3 read-only calls ran concurrently despite r2 finishing before r1, and completions stayed in exact order!
    expect(maxInFlight).toBe(3);
    expect(started).toEqual(["c1", "c2", "c3", "c4"]);
    expect(completed).toEqual(["c1:done:r1", "c2:done:r2", "c3:done:r3", "c4:done:w1"]);
  });
});
