import { describe, expect, it } from "vitest";

import {
  HOT_REPLAY_TURNS,
  MICRO_COMPACT_PREVIEW_BYTES,
  MICRO_COMPACT_THRESHOLD_BYTES,
  microCompactInTurn,
  microCompactToolMessage,
  microCompactTurnMessages,
} from "./chat-micro-compact.ts";
import { createChatReplay } from "./openai-chat-replay.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";

const bigPayload = (label: string, bytes = 8_000) => `${label}: ` + "x".repeat(bytes);

describe("chat-micro-compact", () => {
  it("leaves small tool outputs untouched and compacts large plain & JSON-envelope outputs idempotently", () => {
    const small: OpenAIChatMessage = { role: "tool", tool_call_id: "c1", content: "ok" };
    expect(microCompactToolMessage(small)).toEqual({ message: small, saved: 0 });

    const largePlain: OpenAIChatMessage = { role: "tool", tool_call_id: "c2", content: bigPayload("snapshot") };
    const first = microCompactToolMessage(largePlain);
    expect(first.saved).toBeGreaterThan(6_000);
    expect(typeof first.message.content).toBe("string");
    expect(first.message.content as string).toContain("snapshot: ");
    expect(first.message.content as string).toContain("[earlier tool output compacted:");
    // Strictly idempotent on repeated calls.
    expect(microCompactToolMessage(first.message)).toEqual({ message: first.message, saved: 0 });

    const envelope: OpenAIChatMessage = {
      role: "tool",
      tool_call_id: "c3",
      content: JSON.stringify({ ok: true, result: "你好世界🚀".repeat(500) }),
    };
    const compactedEnv = microCompactToolMessage(envelope);
    expect(compactedEnv.saved).toBeGreaterThan(2_000);
    const parsed = JSON.parse(compactedEnv.message.content as string) as { ok: boolean; result: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.result).toContain("[earlier tool output compacted:");
    // Head preview is valid UTF-8 without replacement characters.
    expect(parsed.result).not.toContain("\uFFFD");
    expect(Buffer.byteLength(parsed.result.split("\n[earlier tool output compacted:")[0]!, "utf8")).toBeLessThanOrEqual(MICRO_COMPACT_PREVIEW_BYTES);
  });

  it("keeps the newest HOT_REPLAY_TURNS verbatim in replay() and compacts aged-out turns once for prefix-cache stability", () => {
    const replay = createChatReplay();
    const transcript: Array<{ role: "user" | "assistant"; text: string }> = [];
    const model = "test-model";

    const addTurn = (n: number, toolBytes: number) => {
      const userText = `Turn ${n}`;
      const { record } = replay.replay("conv-1", transcript, model);
      const kept = record({ text: userText, sent: userText });
      const toolMsg: OpenAIChatMessage = { role: "tool", tool_call_id: `call-${n}`, content: bigPayload(`turn-${n}`, toolBytes) };
      const turnMsgs: OpenAIChatMessage[] = [
        { role: "assistant", content: null, tool_calls: [{ id: `call-${n}`, type: "function", function: { name: "browser_snapshot", arguments: "{}" } }] },
        toolMsg,
        { role: "assistant", content: `Reply ${n}` },
      ];
      replay.keepTurn(kept, model, turnMsgs, [`Reply ${n}`]);
      transcript.push({ role: "user", text: userText }, { role: "assistant", text: `Reply ${n}` });
    };

    // Turns 1 and 2 are within HOT_REPLAY_TURNS (= 2): both stay verbatim on Turn 3.
    addTurn(1, 6_000);
    addTurn(2, 6_000);
    const onTurn3 = replay.replay("conv-1", transcript, model).history;
    const turn1ToolOnTurn3 = onTurn3.find((m) => m.tool_call_id === "call-1")!;
    expect(turn1ToolOnTurn3.content as string).not.toContain("[earlier tool output compacted:");
    expect(Buffer.byteLength(turn1ToolOnTurn3.content as string)).toBeGreaterThan(6_000);

    // Add Turn 3: now Turn 1 ages out past HOT_REPLAY_TURNS while Turns 2 and 3 stay verbatim.
    addTurn(3, 6_000);
    const onTurn4 = replay.replay("conv-1", transcript, model).history;
    const turn1ToolOnTurn4 = onTurn4.find((m) => m.tool_call_id === "call-1")!;
    const turn2ToolOnTurn4 = onTurn4.find((m) => m.tool_call_id === "call-2")!;
    const turn3ToolOnTurn4 = onTurn4.find((m) => m.tool_call_id === "call-3")!;
    expect(turn1ToolOnTurn4.content as string).toContain("[earlier tool output compacted:");
    expect(turn2ToolOnTurn4.content as string).not.toContain("[earlier tool output compacted:");
    expect(turn3ToolOnTurn4.content as string).not.toContain("[earlier tool output compacted:");

    // On Turn 5, Turn 1 stays byte-identical to Turn 4 (prompt-cache stability!).
    addTurn(4, 100);
    const onTurn5 = replay.replay("conv-1", transcript, model).history;
    expect(onTurn5.find((m) => m.tool_call_id === "call-1")!.content).toBe(turn1ToolOnTurn4.content);
    expect(HOT_REPLAY_TURNS).toBe(2);
    expect(MICRO_COMPACT_THRESHOLD_BYTES).toBe(2_048);
  });

  it("compacts stale tool outputs inside a long multi-round turn while keeping the newest rounds verbatim", () => {
    const request: OpenAIChatMessage = { role: "user", content: "Investigate logs" };
    const messages: OpenAIChatMessage[] = [{ role: "system", content: "Sys" }, request];
    for (let round = 1; round <= 7; round++) {
      messages.push(
        { role: "assistant", content: null, tool_calls: [{ id: `r-${round}`, type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: `r-${round}`, content: bigPayload(`round-${round}`, 14_000) },
      );
    }

    const result = microCompactInTurn(messages, request);
    expect(result).not.toBeNull();
    expect(result!.compacted).toBe(3); // rounds 1..3 compacted; rounds 4..7 (newest 4) kept verbatim
    expect(result!.bytesSaved).toBeGreaterThan(35_000);
    for (let round = 1; round <= 3; round++) {
      expect(messages.find((m) => m.tool_call_id === `r-${round}`)!.content as string).toContain("[earlier tool output compacted:");
    }
    for (let round = 4; round <= 7; round++) {
      expect(messages.find((m) => m.tool_call_id === `r-${round}`)!.content as string).not.toContain("[earlier tool output compacted:");
    }
    // Calling again immediately is a no-op.
    expect(microCompactInTurn(messages, request)).toBeNull();
    expect(microCompactTurnMessages(messages).changed).toBe(true);
  });
});
