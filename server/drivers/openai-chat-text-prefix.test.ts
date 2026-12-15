import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { estimateTokens, replyRoom } from "./chat-context-room.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";

afterEach(() => vi.unstubAllGlobals());

it("does not retake a shrinking history cut every turn of an append-only text conversation", async () => {
  const window = 4096;
  const requests: OpenAIChatMessage[][] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "fixture-model", context_length: window }] });
    if (!String(url).endsWith("/chat/completions")) return new Response("", { status: 404 });
    const body = JSON.parse(String(init?.body));
    requests.push(body.messages);
    const chunk = JSON.stringify({ choices: [{ index: 0, delta: { content: "Recorded." }, finish_reason: "stop" }] });
    return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }));
  const instance = await OpenAICompatDriver.create({
    instanceId: "text-prefix-fixture", displayName: "Text prefix", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "http://127.0.0.1:1/v1", apiKeyEnv: "FIXTURE_KEY", model: "fixture-model", tools: false }),
    environment: { FIXTURE_KEY: "fixture-key" },
  });
  const events: RuntimeEvent[] = [];
  instance.adapter.onEvent((event) => events.push(event));
  const transcript: NonNullable<SendTurnInput["transcript"]> = [];
  try {
    await instance.refreshModels?.();
    for (let index = 0; index < 20; index++) {
      const text = `Note ${index}: ${"word ".repeat(350)}`;
      const before = events.length;
      await instance.adapter.sendTurn({ threadId: "fixture-thread", text, transcript: [...transcript], system: "Record each note." });
      await vi.waitFor(() => expect(events.slice(before).find((event) => event.type === "turn.completed")).toMatchObject({ ok: true }));
      transcript.push({ role: "user", text }, { role: "assistant", text: "Recorded." });
    }
    expect(requests).toHaveLength(20);
    expect(requests.every((messages) => estimateTokens(messages) <= window - replyRoom(window))).toBe(true);
    expect(requests.some((messages) => messages.some((message) => String(message.content).includes("omitted to fit the provider's size limit")))).toBe(true);
    const resets = requests.slice(1).filter((next, index) => requests[index]!.some((message, at) => JSON.stringify(message) !== JSON.stringify(next[at]))).length;
    const changedBytes = requests.reduce((sum, messages, index) => {
      const previous = requests[index - 1] ?? [];
      let common = 0;
      while (common < previous.length && common < messages.length && JSON.stringify(previous[common]) === JSON.stringify(messages[common])) common++;
      return sum + Buffer.byteLength(JSON.stringify(messages.slice(common)));
    }, 0);
    expect(resets).toBeLessThanOrEqual(6);
    expect(changedBytes).toBeLessThan(80_000);
    for (let index = 0; index < requests.length; index++) {
      expect(requests[index]![0]).toEqual({ role: "system", content: "Record each note." });
      expect(requests[index]!.at(-1)).toEqual({ role: "user", content: transcript[index * 2]!.text });
    }
  } finally { await instance.dispose(); }
}, 30_000);
