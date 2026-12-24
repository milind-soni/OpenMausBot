import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderInstance } from "../contracts.ts";
import { applyClaudeInject, encodeInjectId, localHost, withLocalContext } from "./local-inject.ts";
import { forgetServedModels } from "./ollama-context.ts";

const servers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  forgetServedModels();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function fixture(initial: { context?: number; trained?: number; size?: number } = {}) {
  const model = "fixture:latest";
  const state = { context: (initial.context ?? 65_536) as number | null, pinned: undefined as number | undefined, fail: false };
  const requests: string[] = [];
  const created: Array<{ model: string; parameters: { num_ctx: number } }> = [];
  const server = createServer(async (req, res) => {
    requests.push(req.url!);
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    if (state.fail) return void res.writeHead(503).end("{}");
    if (req.url === "/api/show") return void res.end(JSON.stringify({
      model_info: { "fixture.context_length": initial.trained ?? 65_536 },
      parameters: state.pinned === undefined ? "" : `num_ctx ${state.pinned}`,
    }));
    if (req.url === "/api/ps") return void res.end(JSON.stringify({
      models: state.context === null ? [] : [{ name: model, context_length: state.context }],
    }));
    if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: [{ name: model, size: initial.size ?? 1024 ** 3 }] }));
    if (req.url === "/api/create") {
      created.push(JSON.parse(body));
      return void res.end('{"status":"success"}');
    }
    res.writeHead(404).end("{}");
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no fixture port");
  const origin = localHost("ollama")!.baseUrl.replace(/\/v1$/, "");
  const networkFetch = globalThis.fetch;
  vi.stubGlobal("fetch", ((input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(origin);
    url.port = String(address.port);
    return networkFetch(url, init);
  }) as typeof fetch);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const sent: Array<{ model: string | null; window: number | undefined }> = [];
  const instance = withLocalContext({ adapter: {
    sendTurn: async (input: { model?: string }) => {
      const env: Record<string, string | undefined> = {};
      const chosen = applyClaudeInject(env, input.model);
      const window = env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
      sent.push({ model: chosen.model, window: window === undefined ? undefined : Number(window) });
      return { turnId: "fixture-turn" };
    },
  } } as unknown as ProviderInstance);
  return {
    state, requests, created, sent, model,
    later: () => { now += 61_000; },
    turn: () => instance.adapter.sendTurn({ threadId: "fixture-thread", text: "Continue", model: encodeInjectId("ollama", model) }),
  };
}

it.each([null, 4_096])("refreshes the injected model after its running context becomes %s", async (context) => {
  const f = await fixture({ context: 16_384, trained: 16_384 });
  await f.turn();
  expect(f.sent[0]).toEqual({ model: f.model, window: 16_384 });
  f.state.context = context;
  const before = f.requests.length;
  await f.turn();
  expect(f.requests).toHaveLength(before);
  f.later();
  await f.turn();
  expect(f.created).toHaveLength(1);
  expect(f.sent[2]).toEqual({ model: f.created[0]!.model, window: f.created[0]!.parameters.num_ctx });
  expect(f.sent[2]!.model).toMatch(/-omb-\d+k$/);
});

it.each([
  { context: 131_072, size: 1024 ** 3 },
  { context: 262_144, size: 1024 ** 3 },
  { context: 32_768, size: Number.MAX_SAFE_INTEGER },
])("keeps an unloaded original model's $context-token window above the estimated cap", async ({ context, size }) => {
  const f = await fixture({ context, size, trained: 262_144 });
  await f.turn();
  expect(f.sent[0]).toEqual({ model: f.model, window: context });
  f.state.context = null;
  const before = f.requests.length;
  await f.turn();
  expect(f.requests).toHaveLength(before);
  f.later();
  await Promise.all([f.turn(), f.turn()]);
  f.later();
  await f.turn();
  expect(f.sent).toEqual(Array.from({ length: 5 }, () => ({ model: f.model, window: context })));
  expect(f.created).toEqual([]);
  expect(f.requests.filter((path) => path === "/api/ps")).toHaveLength(3);
});

it.each([262_144, 65_536, 4_096])("adopts the actual %s-token running context after preserving an unloaded model", async (context) => {
  const f = await fixture({ context: 131_072, trained: 262_144 });
  await f.turn();
  f.state.context = null;
  f.later();
  await f.turn();
  expect(f.sent[1]).toEqual({ model: f.model, window: 131_072 });
  f.state.context = context;
  f.later();
  await f.turn();
  if (context === 4_096) {
    expect(f.created).toHaveLength(1);
    expect(f.sent[2]).toEqual({ model: f.created[0]!.model, window: f.created[0]!.parameters.num_ctx });
  } else {
    expect(f.sent[2]).toEqual({ model: f.model, window: context });
    expect(f.created).toEqual([]);
  }
});

it("honors a new explicit Modelfile window after preserving an unloaded model", async () => {
  const f = await fixture({ context: 131_072, trained: 262_144 });
  await f.turn();
  f.state.context = null;
  f.later();
  await f.turn();
  expect(f.sent[1]).toEqual({ model: f.model, window: 131_072 });
  f.state.pinned = 16_384;
  f.later();
  await f.turn();
  expect(f.sent[2]).toEqual({ model: f.model, window: 16_384 });
  expect(f.created).toEqual([]);
});

it("picks up a changed explicit Modelfile window before the next injected turn", async () => {
  const f = await fixture();
  f.state.pinned = 32_768;
  await f.turn();
  f.state.pinned = 16_384;
  f.later();
  await f.turn();
  expect(f.sent).toEqual([{ model: f.model, window: 32_768 }, { model: f.model, window: 16_384 }]);
  expect(f.created).toEqual([]);
});

it("keeps the known injected window and failure backoff until a recheck succeeds", async () => {
  const f = await fixture();
  await f.turn();
  f.state.fail = true;
  f.later();
  await f.turn();
  expect(f.sent[1]).toEqual({ model: f.model, window: 65_536 });
  const failedAt = f.requests.length;
  expect(failedAt).toBeGreaterThan(3);
  await f.turn();
  expect(f.requests).toHaveLength(failedAt);
  expect(f.sent[2]).toEqual({ model: f.model, window: 65_536 });
  f.state.fail = false;
  f.state.pinned = 16_384;
  f.later();
  await f.turn();
  expect(f.sent[3]).toEqual({ model: f.model, window: 16_384 });
  expect(f.created).toEqual([]);
});

it("leaves the injected window unset when the first decision fails", async () => {
  const f = await fixture();
  f.state.fail = true;
  await f.turn();
  expect(f.sent[0]).toEqual({ model: f.model, window: undefined });
  const failedAt = f.requests.length;
  await f.turn();
  expect(f.requests).toHaveLength(failedAt);
  expect(f.sent[1]).toEqual(f.sent[0]);
});

it("retains the known injected window after failure-backoff timers expire", async () => {
  const f = await fixture();
  await f.turn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  f.state.fail = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    f.later();
    await f.turn();
    expect(f.sent.at(-1)).toEqual({ model: f.model, window: 65_536 });
    const failedAt = f.requests.length;
    await f.turn();
    expect(f.requests).toHaveLength(failedAt);
    await vi.advanceTimersByTimeAsync(61_000);
  }
  f.state.fail = false;
  f.state.pinned = 16_384;
  f.later();
  await f.turn();
  expect(f.sent.at(-1)).toEqual({ model: f.model, window: 16_384 });
  expect(f.created).toEqual([]);
});

it("retains a generated context name when a later existence check finds a busy server", async () => {
  const f = await fixture();
  f.state.context = null;
  await f.turn();
  const initial = f.sent[0];
  f.state.fail = true;
  f.later();
  await f.turn();
  expect(f.sent[1]).toEqual(initial);
  expect(f.created).toHaveLength(1);
  expect(f.requests.at(-1)).toBe("/api/show");
});
