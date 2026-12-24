import { afterEach, describe, expect, it, vi } from "vitest";

import { recordEvents } from "../testing/events.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OpenAICompatDriver requests", () => {
  it("never follows a redirect with the Authorization header, on /models or on the chat call", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "redirect-check",
      displayName: "Redirect check",
      enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://example.test/v1", key: "fixture-key", model: "fixture-model" }),
      environment: {},
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "redirect-check", text: "hello" });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const modelsCall = calls.find((call) => call.url.endsWith("/models"));
      const chatCall = calls.find((call) => call.url.endsWith("/chat/completions"));
      expect(modelsCall?.init?.redirect).toBe("error");
      expect(chatCall?.init?.redirect).toBe("error");
    } finally {
      recorder.stop();
      await instance.dispose();
    }
  });
});
