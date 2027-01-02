import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

const answer = () => new Response('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'
  + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
{ status: 200, headers: { "content-type": "text/event-stream" } });
const refused = (status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify({ error: { message: "Slow down" } }), { status, headers: { "content-type": "application/json", ...headers } });

beforeEach(() => {
  vi.stubEnv("FAKE_OPENAI_COMPAT_RETRY_SCALE", "1");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function startTurn(first: () => Response, until: RuntimeEvent["type"] = "turn.retrying") {
  let requests = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
    if (!String(url).endsWith("/chat/completions")) return new Response("", { status: 404 });
    requests += 1;
    return requests === 1 ? first() : answer();
  }));
  const instance = await OpenAICompatDriver.create({
    instanceId: "compat", displayName: "Compat", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://compat.example/v1", apiKeyEnv: "COMPAT_API_KEY", model: "compat-m3" }),
    environment: { COMPAT_API_KEY: "secret" },
  });
  const events: RuntimeEvent[] = [];
  instance.adapter.onEvent((event) => events.push(event));
  const sent = await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
  await vi.waitFor(() => expect(events.some((event) => event.type === until)).toBe(true));
  return { instance, events, turnId: sent.turnId, requests: () => requests };
}

describe("a provider's Retry-After", () => {
  it.each([
    [429, { "retry-after": "20" }, 20_000],
    [503, { "retry-after-ms": "12500" }, 12_500],
  ])("HTTP %i with %o waits what the provider asked before resending", async (status, headers, waitMs) => {
    const turn = await startTurn(() => refused(status, headers));
    expect(turn.events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, delayMs: waitMs });
    await vi.advanceTimersByTimeAsync(waitMs - 100);
    expect(turn.requests()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(turn.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true }));
    expect(turn.requests()).toBe(2);
    await turn.instance.dispose();
  });

  it.each([[429, "120"], [503, "3600"]])("waits at most a minute when HTTP %i asks for %s seconds", async (status, seconds) => {
    const turn = await startTurn(() => refused(status, { "retry-after": seconds }));
    expect(turn.events.find((event) => event.type === "turn.retrying")).toMatchObject({ delayMs: 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(turn.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true }));
    await turn.instance.dispose();
  });

  it("ends at once when a 429 asks for longer than all tries together", async () => {
    const turn = await startTurn(() => refused(429, { "retry-after": "121" }), "turn.completed");
    expect(turn.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
    expect(turn.events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(turn.requests()).toBe(1);
    await turn.instance.dispose();
  });

  it("keeps the usual backoff when no header is sent", async () => {
    const turn = await startTurn(() => refused(429, {}));
    const retrying = turn.events.find((event) => event.type === "turn.retrying");
    expect(retrying).toMatchObject({ attempt: 1 });
    expect(retrying?.type === "turn.retrying" && retrying.delayMs).toBeLessThanOrEqual(1_250);
    await vi.advanceTimersByTimeAsync(1_250);
    await vi.waitFor(() => expect(turn.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true }));
    await turn.instance.dispose();
  });

  it("stops waiting when the turn is interrupted", async () => {
    const turn = await startTurn(() => refused(429, { "retry-after": "60" }));
    await turn.instance.adapter.interruptTurn("thread", turn.turnId);
    await vi.waitFor(() => expect(turn.events.some((event) => event.type === "turn.completed")).toBe(true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(turn.requests()).toBe(1);
    await turn.instance.dispose();
  });
});
