// MiniMax's api.minimax.io/v1 closes the connection after the finish_reason chunk without `data: [DONE]`,
// and reports account failures as HTTP 200 with a JSON `base_resp` body.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs, NATIVE_DIR } from "../config.ts";
import { routineResultCheck } from "../host/result-check.ts";
import type { RoutineRun } from "../routines.ts";
import type { Message } from "../store.ts";
import { discardNativeLog, flushNativeLog } from "./native.ts";
import type { RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { partialProviderFailure } from "./partial-provider-failure.ts";
import { GrokDriver } from "./grok.ts";
import { MinimaxDriver } from "./minimax.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import { MistralDriver } from "./mistral.ts";
import { ModelgoDriver } from "./modelgo.ts";
import { startFakeHttpMcp } from "../testing/fake-http-mcp-server.ts";
import { whopLikeCatalog } from "../testing/whop-like-catalog.ts";

afterEach(() => vi.unstubAllGlobals());

// A stream cut now retries; real backoff would only slow these tests (retry.ts's own suite covers the schedule).
vi.mock("./retry.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./retry.ts")>();
  return { ...actual, computeBackoff: () => 0 };
});

const sse = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

/** `body` is every request's stream, or a factory per chat completion (the catalog fetch then gets a 404). */
async function runTurn(body: string | (() => Response), driver: "openai-compat" | "minimax" = "openai-compat",
  environment: Record<string, string> = { MINIMAX_API_KEY: "secret" }) {
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => typeof body === "string" ? sse(body)
    : String(url).endsWith("/chat/completions") ? body() : new Response("", { status: 404 })));
  const instance = driver === "minimax"
    ? await MinimaxDriver.create({
        instanceId: "minimax", displayName: "MiniMax", enabled: true,
        config: MinimaxDriver.defaultConfig(),
        environment,
      })
    : await OpenAICompatDriver.create({
        instanceId: "minimax", displayName: "MiniMax", enabled: true,
        config: OpenAICompatDriver.decodeConfig({ url: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", model: "MiniMax-M3" }),
        environment,
      });
  const events: RuntimeEvent[] = [];
  instance.adapter.onEvent((event) => events.push(event));
  await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
  await vi.waitFor(() => {
    if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
  });
  await instance.dispose();
  return events;
}

it("bounds how much of an endless error body it reads", async () => {
  let pulls = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      return new Promise<void>((resolve) => setTimeout(() => {
        pulls++;
        if (pulls < 400) controller.enqueue(new Uint8Array(8192).fill(120));
        else controller.close();
        resolve();
      }, 5));
    },
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => String(url).endsWith("/chat/completions")
    ? new Response(endless, { status: 500, headers: { "content-type": "application/json" } })
    : new Response("", { status: 404 })));
  const instance = await OpenAICompatDriver.create({
    instanceId: "minimax", displayName: "MiniMax", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", model: "MiniMax-M3" }),
    environment: { MINIMAX_API_KEY: "secret" },
  });
  const events: RuntimeEvent[] = [];
  instance.adapter.onEvent((event) => events.push(event));
  await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
  await vi.waitFor(() => {
    if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
  }, { timeout: 20_000 });
  await instance.dispose();
  expect(events.find(event => event.type === "turn.completed")).toMatchObject({ ok: false });
  expect(pulls).toBeLessThan(50);
}, 30_000);

it.each(["\n", "\r\n", "\r"])("reads a multiline chat-completion SSE event with %j line endings", async (newline) => {
  const frame = { choices: [{ index: 0, delta: { content: "Hello 世界🐭." }, finish_reason: "stop" }] };
  const body = "\ufeff: keepalive" + newline + "event: message" + newline
    + JSON.stringify(frame, null, 2).split("\n").map(line => `data:${line}`).join(newline)
    + newline.repeat(2) + "data: [DONE]" + newline.repeat(2);
  const events = await runTurn(() => sse(body));
  expect(events.find(event => event.type === "turn.completed")).toMatchObject({ ok: true });
  expect(events.flatMap(event => event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta] : []).join("")).toBe("Hello 世界🐭.");
});

it("reads single-newline chat-completion data lines as they arrive, on a stream the provider leaves open", async () => {
  const line = (delta: Record<string, unknown>, finish?: string) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n`;
  const body = line({ content: "Hello" }) + line({ content: " there." }) + line({}, "stop") + "data: [DONE]\n";
  const events = await runTurn(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(body)); },
  }), { status: 200, headers: { "content-type": "text/event-stream" } }));
  expect(events.find(event => event.type === "turn.completed")).toMatchObject({ ok: true });
  expect(events.flatMap(event => event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta] : []).join(""))
    .toBe("Hello there.");
});

describe("createOpenAIChatRuntime one-shot usage", () => {
  const fixture = async (body: unknown) => {
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }));
    return GrokDriver.create({
      instanceId: "grok-helper", displayName: "Grok", enabled: true,
      config: GrokDriver.defaultConfig(), environment: { XAI_API_KEY: "fixture-key" },
    });
  };
  const choices = [{ message: { content: "helper result" }, finish_reason: "stop" }];

  it("reports the actual helper model and known provider usage once, preserving the text result", async () => {
    const instance = await fixture({
      model: "grok-3-mini-actual", choices,
      usage: { prompt_tokens: 120, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 100 }, cost: 0.004 },
    });
    const onUsage = vi.fn();
    await expect(instance.generateText!("summarize", { onUsage })).resolves.toBe("helper result");
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string).model).toBe("grok-3-mini");
    expect(instance.models.default).toBe("grok-4.7");
    expect(onUsage.mock.calls).toEqual([[{ model: "grok-3-mini-actual", input: 120, output: 20, cachedInput: 100, costUsd: 0.004 }]]);
    await expect(instance.generateText!("plain summary")).resolves.toBe("helper result");
    await instance.dispose();
  });

  it.each([
    [undefined, undefined],
    [{ prompt_tokens: "12", completion_tokens: -1, cost: null }, undefined],
    [{ prompt_tokens: 0, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 }, cost: 0 }, 0],
  ])("preserves unknown usage and explicit zeroes (%j)", async (usage, expected) => {
    const instance = await fixture({ choices, usage });
    const onUsage = vi.fn();
    await instance.generateText!("summarize", { onUsage });
    expect(onUsage.mock.calls).toEqual([[{ model: "grok-3-mini", input: expected, output: expected, cachedInput: expected, costUsd: expected }]]);
    await instance.dispose();
  });

  it.each([
    { choices: [{ message: { content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "unexpected", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
    { choices: [] },
    { error: { message: "synthetic provider failure" } },
  ])("reports billed usage before rejecting unusable helper output (%j)", async body => {
    const instance = await fixture({ ...body, usage: { prompt_tokens: 10, completion_tokens: 5 } });
    const onUsage = vi.fn();
    await expect(instance.generateText!("summarize", { onUsage })).rejects.toThrow();
    expect(onUsage.mock.calls).toEqual([[{ model: "grok-3-mini", input: 10, output: 5, cachedInput: undefined, costUsd: undefined }]]);
    await instance.dispose();
  });

  it("writes with the model a caller names, and with its own quick model otherwise", async () => {
    const instance = await fixture({ choices });
    await expect(instance.generateText!("summarize", { model: "grok-4.7" })).resolves.toBe("helper result");
    await instance.generateText!("summarize");
    expect(vi.mocked(fetch).mock.calls.map((call) => JSON.parse(call[1]!.body as string).model)).toEqual(["grok-4.7", "grok-3-mini"]);
    await instance.dispose();
  });

  it("writes a bot's background text with the bot's own model, not the catalog's first one", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => String(url).endsWith("/models")
      ? new Response(JSON.stringify({ data: [
        { id: "claude-fable-5", output_modalities: ["text"] },
        { id: "deepseek-v4.1-flash", output_modalities: ["text"] },
      ] }), { headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ choices }), { headers: { "content-type": "application/json" } })));
    const instance = await ModelgoDriver.create({
      instanceId: "modelgo", displayName: "ModelGo", enabled: true,
      config: ModelgoDriver.defaultConfig(), environment: { MODELGO_API_KEY: "fixture-key" },
    });
    await vi.waitFor(() => expect(instance.models.options.length).toBe(2));
    const fallback = { model: "deepseek-v4.1-flash", refused: new Set<string>(), onRefused: () => {} };
    await expect(instance.generateText!("summarize", { fallback })).resolves.toBe("helper result");
    await instance.generateText!("summarize", { model: "claude-fable-5", fallback });
    const sent = vi.mocked(fetch).mock.calls.filter((call) => String(call[0]).endsWith("/chat/completions"))
      .map((call) => JSON.parse(call[1]!.body as string).model);
    expect(sent).toEqual(["deepseek-v4.1-flash", "claude-fable-5"]);
    await instance.dispose();
  });

  it("does not invent usage for malformed JSON or an aborted request", async () => {
    const instance = await fixture("not JSON");
    const onUsage = vi.fn();
    await expect(instance.generateText!("summarize", { onUsage })).rejects.toThrow();
    await expect(instance.generateText!("summarize", { onUsage, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(onUsage).not.toHaveBeenCalled();
    await instance.dispose();
  });
});

describe("createOpenAIChatRuntime tool approvals", () => {
  const mcpDir: string[] = [];
  afterEach(() => { for (const d of mcpDir.splice(0)) rmSync(d, { recursive: true, force: true }); });

  const toolServer = (receipt?: string, result = { content: [{ type: "text", text: "done" }] }): { command: string; args: string[]; env: Record<string, string> } => {
    const dir = mkdtempSync(join(tmpdir(), "omb-chat-approval-"));
    mcpDir.push(dir);
    const script = join(dir, "fake-mcp.mjs");
    writeFileSync(script, `#!/usr/bin/env node
      import { appendFileSync } from "node:fs";
      const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf("\\n")) !== -1) {
          const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
          const m = JSON.parse(line);
          if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}}}});
          else if (m.method === "tools/list") send({jsonrpc:"2.0",id:m.id,result:{tools:[{name:"write",description:"Fixture write",inputSchema:{type:"object",properties:{},additionalProperties:false}}]}});
          else if (m.method === "tools/call") {
            if (process.env.RECEIPT) appendFileSync(process.env.RECEIPT, m.params.name + "\\n");
            send({jsonrpc:"2.0",id:m.id,result:${JSON.stringify(result)}});
          }
        }
      });
    `);
    chmodSync(script, 0o755);
    return { command: script, args: [], env: receipt ? { RECEIPT: receipt } : {} };
  };

  it.each(["long", "ambiguous", "plain"])("checks the raw MCP receipt before previewing %s text", async kind => {
    const text = kind === "plain" ? "verified" : JSON.stringify({ result: "verified", padding: "x".repeat(60_000) });
    const result = { content: [{ type: "text", text }, ...(kind === "ambiguous" ? [{ type: "text", text: " " }] : [])] };
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => !String(url).endsWith("/chat/completions") ? new Response("", { status: 404 }) : sse(++calls === 1
      ? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"w","type":"function","function":{"name":"fx_write","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n'
      : 'data: {"choices":[{"delta":{"content":"Checked."},"finish_reason":"stop"}]}\n\n')));
    const instance = await OpenAICompatDriver.create({ instanceId: "receipt", displayName: "Receipt", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", apiKeyEnv: "K", model: "fixture" }), environment: { K: "synthetic" } });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent(event => events.push(event));
    try {
      await instance.adapter.sendTurn({ threadId: "receipt", text: "Check once.", approvalMode: "full", integrations: { custom: { fx: toolServer(undefined, result) } } });
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe("turn.completed"), { timeout: 5000 });
      const completed = events.find(event => event.type === "item.completed" && event.itemType === "tool");
      const check = routineResultCheck("routine:job=verify", () => [{ role: "bot", kind: "activity", at: 1, turnId: "turn", tool: { ...completed, name: "verify" } } as Message]);
      const run = { routineId: "job", threadId: "thread", target: "bot", createdAt: 0 } as RoutineRun;
      expect(check!(run, "turn")?.status ?? run.businessResult).toBe(kind === "long" ? "verified" : "failed");
    } finally { await instance.dispose(); }
  });

  it("does not mark a partial 503 after an action ran", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-stream-action-")); mcpDir.push(dir);
    const receipt = join(dir, "calls.txt");
    const call = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"w","type":"function","function":{"name":"fx_write","arguments":"{}"}}]}}]}\n\n'
      + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const failure = 'data: {"choices":[{"delta":{"content":"Wrote it."}}]}\n\ndata: {"error":{"code":503,"message":"unavailable"}}\n\n';
    let sent = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) =>
      String(url).endsWith("/chat/completions") ? sse(++sent === 1 ? call : failure) : new Response("", { status: 404 })));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", apiKeyEnv: "K", model: "fixture" }),
      environment: { K: "synthetic" },
    });
    try {
      const events: RuntimeEvent[] = [];
      instance.adapter.onEvent(event => events.push(event));
      await instance.adapter.sendTurn({ threadId: "thread", text: "Write once.", approvalMode: "full", integrations: { custom: { fx: toolServer(receipt) } } });
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe("turn.completed"), { timeout: 5000 });
      expect(readFileSync(receipt, "utf8")).toBe("write\n");
      expect(sent).toBe(2);
      expect(events.at(-1)).toMatchObject({ ok: false });
      expect(Reflect.get(events.at(-1)!, partialProviderFailure)).toBeUndefined();
    } finally { await instance.dispose(); }
  });

  it.each(["openai", "grok", "mistral", "minimax"] as const)("scopes %s schemas and blocks a remembered native question even under Full access", async (driver) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-api-scope-")); mcpDir.push(dir);
    const receipt = join(dir, "calls.txt");
    const calls = [
      { index: 0, id: "selected", type: "function", function: { name: "fx_write", arguments: "{}" } },
      { index: 1, id: "withheld", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ questions: [{ question: "Must not be shown" }] }) } },
    ];
    const first = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: calls } }] })}\n\n`
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const last = 'data: {"choices":[{"index":0,"delta":{"content":"Finished."}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      if (!String(input).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(bodies.length === 1 ? first : last, { headers: { "content-type": "text/event-stream" } });
    }));
    const common = { instanceId: "scope", displayName: "Synthetic scoped engine", enabled: true, environment: { K: "synthetic", XAI_API_KEY: "synthetic", MISTRAL_API_KEY: "synthetic", MINIMAX_API_KEY: "synthetic" } };
    const instance = driver === "openai" ? await OpenAICompatDriver.create({ ...common, config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", apiKeyEnv: "K", model: "fixture" }) })
      : driver === "grok" ? await GrokDriver.create({ ...common, config: GrokDriver.defaultConfig() })
      : driver === "mistral" ? await MistralDriver.create({ ...common, config: MistralDriver.defaultConfig() })
      : await MinimaxDriver.create({ ...common, config: MinimaxDriver.defaultConfig() });
    const events: RuntimeEvent[] = []; instance.adapter.onEvent((event) => events.push(event));
    try {
      await instance.adapter.sendTurn({ threadId: "scoped-api", text: "Use only the selected tool.", approvalMode: "full", toolScope: { allow: ["mcp:fx:write"] }, integrations: { custom: { fx: toolServer(receipt) } } });
      await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(0), { timeout: 10_000 });
      expect(bodies[0].tools.map((tool: any) => tool.function.name)).toEqual(["fx_write"]);
      await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true), { timeout: 10_000 });
      expect(events.filter((event) => event.type === "request.opened")).toEqual([]);
      expect(readFileSync(receipt, "utf8")).toBe("write\n");
      const withheld = bodies[1].messages.find((message: any) => message.role === "tool" && message.tool_call_id === "withheld");
      expect(JSON.parse(withheld.content)).toMatchObject({ ok: false });
      expect(withheld.content).toMatch(/tool selection excludes/i);
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
    } finally { await instance.dispose(); }
  }, 20_000);

  const cardRaisedFor = async (approvalMode: "ask" | "full", approvalModeNow?: () => "ask" | "full") => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"fx_write","arguments":"{}"}}]}}]}\n\n'
        + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({
      threadId: "thread", text: "hi", approvalMode, ...(approvalModeNow ? { approvalModeNow } : {}),
      integrations: { custom: { fx: toolServer() } },
    });
    await vi.waitFor(() => {
      if (!events.some((e) => e.type === "request.opened" || e.type === "item.started" || e.type === "turn.completed")) {
        throw new Error("waiting");
      }
    }, { timeout: 10_000 });
    const opened = events.some((event) => event.type === "request.opened");
    await instance.adapter.interruptTurn("thread").catch(() => {});
    await instance.dispose();
    return opened;
  };

  it("holds a card for every tool call when the bot is on Ask", async () => {
    expect(await cardRaisedFor("ask")).toBe(true);
  }, 20_000);

  it("answers for the person under Full access, so no card is raised", async () => {
    expect(await cardRaisedFor("full")).toBe(false);
  }, 20_000);

  it("gates each tool call on the level the person has picked by then, not the one the turn started with", async () => {
    expect(await cardRaisedFor("ask", () => "full")).toBe(false);
    expect(await cardRaisedFor("full", () => "ask")).toBe(true);
  }, 20_000);

  it("still holds an ask_user card for a person under Full access and returns the reply verbatim", async () => {
    const askBody = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"ask1","type":"function","function":{"name":"ask_user","arguments":'
      + JSON.stringify(JSON.stringify({ questions: [{ question: "Ship the fixture?", options: [{ label: "Yes" }, { label: "No" }] }] }))
      + '}}]}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const finalBody = 'data: {"choices":[{"index":0,"delta":{"content":"Shipped."}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      bodies.push(String(init?.body));
      return new Response(bodies.length === 1 ? askBody : finalBody, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi", approvalMode: "full" });
    const opened = await vi.waitFor(() => {
      const found = events.find((event) => event.type === "request.opened");
      if (!found) throw new Error("waiting for the question card");
      return found;
    }, { timeout: 10_000 });
    expect(opened).toMatchObject({
      requestType: "question", tool: "ask_user", summary: "Ship the fixture?",
      questions: [{ question: "Ship the fixture?", options: [{ label: "Yes" }, { label: "No" }] }],
      choices: ["Yes", "No"],
    });
    expect(bodies[0]).toContain('"ask_user"');
    const reply = "The user answered your questions.\n\nQ: Ship the fixture?\nA: Yes";
    expect(await instance.adapter.respondToRequest("thread", opened.requestId!, { behavior: "answer", message: reply })).toBe("answered");
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
    }, { timeout: 10_000 });
    await instance.dispose();
    expect(events.filter((event) => event.type === "request.opened")).toHaveLength(1);
    expect(events.filter((event) => event.type === "request.resolved")).toEqual([
      expect.objectContaining({ behavior: "answer", source: "user" }),
    ]);
    const toolMessage = JSON.parse(bodies[1]!).messages.at(-1);
    expect(toolMessage).toMatchObject({ role: "tool", tool_call_id: "ask1" });
    expect(JSON.parse(toolMessage.content)).toEqual({ ok: true, result: reply });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 20_000);

  it("ends the turn on a failed tool call, never asks the model to run it again, and does not continue it by itself", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-chat-toolerr-")); mcpDir.push(dir);
    const script = join(dir, "fake-fail-mcp.mjs");
    writeFileSync(script, `#!/usr/bin/env node
      const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf("\\n")) !== -1) {
          const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
          const m = JSON.parse(line);
          if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}}}});
          else if (m.method === "tools/list") send({jsonrpc:"2.0",id:m.id,result:{tools:[{name:"write",description:"Fixture write",inputSchema:{type:"object",properties:{},additionalProperties:false}}]}});
          else if (m.method === "tools/call") send({jsonrpc:"2.0",id:m.id,result:{isError:true,content:[{type:"text",text:"boom"}]}});
        }
      });
    `);
    chmodSync(script, 0o755);
    const callBody = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"fx_write","arguments":"{}"}}]}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const finalBody = 'data: {"choices":[{"index":0,"delta":{"content":"Done after failure."}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      if (!String(input).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(bodies.length === 1 ? callBody : finalBody, { headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "toolerr", displayName: "Synthetic", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", apiKeyEnv: "K", model: "fixture" }),
      environment: { K: "synthetic" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    try {
      await instance.adapter.sendTurn({
        threadId: "toolerr", text: "Use the tool, then answer.", approvalMode: "full",
        integrations: { custom: { fx: { command: script, args: [], env: {} } } },
      });
      await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true), { timeout: 10_000 });
      expect(bodies).toHaveLength(2);
      expect(bodies.flatMap((body) => body.messages).some((message: any) => message.role === "user" && /re-run the failed/i.test(String(message.content)))).toBe(false);
      const completed = events.find((event) => event.type === "turn.completed") as any;
      expect(completed.ok).toBe(false);
      expect(completed.stopReason).toBe("tool_error");
      // It says which call failed, so a routine's log and the person read the cause.
      expect(events.filter((event) => event.type === "runtime.error").map((event) => (event as any).message))
        .toEqual(["Stopped because the tool call “fx_write” failed. The bot's reply isn't proof the work was done; the failed step shows the error."]);
      expect(events.some((event) => event.type === "cap.exhausted")).toBe(false);
    } finally {
      await instance.dispose();
    }
  }, 20_000);

  it("names a searched server's tool that failed by its own name, not the call that reached it", async () => {
    const remote = await startFakeHttpMcp({ tools: whopLikeCatalog(300), callResult: () => ({ isError: true, content: [{ type: "text", text: "boom" }] }) });
    const call = { name: "payments_list", arguments: { company_id: "biz_1" } };
    const callBody = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "whop_call_tool", arguments: JSON.stringify(call) } }] } }] })}\n\n`
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const finalBody = 'data: {"choices":[{"index":0,"delta":{"content":"Listed the payments."}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
    let sent = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      if (!String(input).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
      return new Response(++sent === 1 ? callBody : finalBody, { headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "searched", displayName: "Synthetic", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", apiKeyEnv: "K", model: "fixture" }),
      environment: { K: "synthetic" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    try {
      await instance.adapter.sendTurn({
        threadId: "searched", text: "List the payments.", approvalMode: "full",
        integrations: { custom: { whop: { type: "http", url: remote.url, headers: {} } } },
      });
      await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true), { timeout: 15_000 });
      expect(remote.calls).toEqual([call]);
      expect(events.filter((event) => event.type === "runtime.error").map((event) => (event as any).message))
        .toEqual(["Stopped because the tool call “whop_payments_list” failed. The bot's reply isn't proof the work was done; the failed step shows the error."]);
    } finally {
      await instance.dispose();
      await remote.close();
    }
  }, 30_000);

  describe("corrective rounds", () => {
    const toolCall = (id: string, name: string, args: unknown = {}) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\n`
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const answer = 'data: {"choices":[{"index":0,"delta":{"content":"Done."}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
    const emptyArgumentsToolCall = (id: string, name: string, argumentsText: string) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: argumentsText } }] } }] })}\n\n`
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const run = async (replies: string[], rounds?: number, integrations?: SendTurnInput["integrations"], stepEscalate?: string, canStepEscalate?: () => boolean) => {
      const bodies: any[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
        if (!String(input).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(replies[bodies.length - 1] ?? answer, { headers: { "content-type": "text/event-stream" } });
      }));
      const instance = await OpenAICompatDriver.create({
        instanceId: "corrective", displayName: "Synthetic", enabled: true,
        config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", apiKeyEnv: "K", model: "fixture" }),
        environment: { K: "synthetic" },
      });
      const events: RuntimeEvent[] = [];
      instance.adapter.onEvent((event) => events.push(event));
      try {
        await instance.adapter.sendTurn({
          threadId: "corrective", text: "Use the tool, then answer.", stepEscalate, canStepEscalate, approvalMode: "full",
          ...(rounds === undefined ? {} : { toolErrorCorrectiveRounds: rounds }), ...(integrations ? { integrations } : {}),
        });
        await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true), { timeout: 10_000 });
      } finally { await instance.dispose(); }
      const corrective = bodies.at(-1)!.messages.filter((message: any) => message.role === "user" && /Re-run the failed/.test(String(message.content)));
      const completed = events.find((event) => event.type === "turn.completed") as any;
      return { requests: bodies.length, corrective: corrective.length, ok: completed.ok, stopReason: completed.stopReason,
        ...(stepEscalate ? { models: bodies.map(body => body.model), escalatedModel: completed.escalatedModel } : {}) };
    };

    it("respects a provider hold that arrived after the first step", async () => {
      const allowed = vi.fn(() => false);
      const result = await run([toolCall("c1", "nope"), answer], undefined, undefined, "stronger", allowed);
      expect(allowed).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ models: ["fixture", "fixture"], escalatedModel: undefined });
    });

    it("reports the model that made the final request after a failed tool", async () => {
      const result = await run([toolCall("c1", "nope"), answer], undefined, undefined, "stronger");
      expect(result).toMatchObject({ models: ["fixture", "stronger"], escalatedModel: "stronger" });
    });

    it("sends a failed call back once per round, then ends the turn as failed", async () => {
      expect(await run([toolCall("c1", "nope"), answer, toolCall("c2", "nope"), answer], 1))
        .toEqual({ requests: 4, corrective: 1, ok: false, stopReason: "tool_error" });
    }, 20_000);

    it.each(["", " \t\n "])("treats whitespace-only tool arguments as an empty object (%j)", async (argumentsText) => {
      expect(await run([
        emptyArgumentsToolCall("c1", "fx_write", argumentsText),
        answer,
      ], undefined, { custom: { fx: toolServer() } })).toMatchObject({ requests: 2, ok: true });
    }, 20_000);

    it("keeps the failure when the bot answers the round without running a tool", async () => {
      expect(await run([toolCall("c1", "nope"), answer, answer], 1))
        .toEqual({ requests: 3, corrective: 1, ok: false, stopReason: "tool_error" });
    }, 20_000);

    it("ends the turn ok when the bot runs tools again after the round and they succeed", async () => {
      expect(await run([toolCall("c1", "nope"), answer, toolCall("c2", "fx_write"), answer], 1, { custom: { fx: toolServer() } }))
        .toMatchObject({ requests: 4, corrective: 1, ok: true });
    }, 20_000);

    it("never sends a denial back, and a denial during a round keeps the turn failed", async () => {
      expect(await run([toolCall("a1", "ask_user"), answer], 5))
        .toEqual({ requests: 2, corrective: 0, ok: false, stopReason: "tool_error" });
      expect(await run([toolCall("c1", "nope"), answer, toolCall("a2", "ask_user"), toolCall("c2", "fx_write"), answer], 5, { custom: { fx: toolServer() } }))
        .toEqual({ requests: 5, corrective: 1, ok: false, stopReason: "tool_error" });
    }, 20_000);

    it("without rounds, a bot that went on to run tools after a failure ends ok; one whose last calls failed does not", async () => {
      // Seen on a hosted model: 137 turns in a week ended failed for one bad query the bot had already worked around.
      expect(await run([toolCall("c1", "nope"), toolCall("c2", "fx_write"), answer], undefined, { custom: { fx: toolServer() } }))
        .toEqual({ requests: 3, corrective: 0, ok: true, stopReason: null });
      expect(await run([toolCall("c1", "fx_write"), toolCall("c2", "nope"), answer], undefined, { custom: { fx: toolServer() } }))
        .toEqual({ requests: 3, corrective: 0, ok: false, stopReason: "tool_error" });
    }, 20_000);
  });

  it.each([
    ["not JSON", '{"path":"a.md","content":"cut off', "{}", 'tool arguments are not complete JSON; you sent 33 characters: {"path":"a.md","content":"cut off'],
    ["a JSON array", '[{"path":"a.md"}]', "{}", 'tool arguments must be a JSON object; you sent 17 characters: [{"path":"a.md"}]'],
    ["empty", "", "{}", undefined],
    ["blank", "   ", "{}", undefined],
    ["led by a byte-order mark", '\uFEFF{"n":1}', '{"n":1}', undefined],
    // The API key ("synthetic") crosses the 500-character cut: it is masked first, so no part of it is quoted back.
    ["long and holding the API key across the cut", `{"content":"${"x".repeat(484)}synthetic${"y".repeat(1_000)}`, "{}",
      `tool arguments are not complete JSON; you sent 1505 characters: {"content":"${"x".repeat(484)}[red … ${"y".repeat(500)}`],
  ])("replays a call whose arguments are %s as valid JSON, so a strict provider takes the next request", async (_kind, badArguments, replayedArguments, toolError) => {
    const call = (id: string, argumentsText: string) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: "fx_write", arguments: argumentsText } }] } }] })}\n\n`
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const replies = [call("c1", badArguments), call("c2", "{}"),
      'data: {"choices":[{"index":0,"delta":{"content":"Written."}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'];
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      if (!String(input).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const replayed = body.messages.flatMap((message: any) => message.tool_calls ?? []);
      if (replayed.some((toolCall: any) => { try { JSON.parse(toolCall.function.arguments); return false; } catch { return true; } })) {
        return new Response(JSON.stringify({ error: { message: "Assistant tool call function.arguments must be valid JSON", type: "invalid_request_error" } }), { status: 400 });
      }
      return new Response(replies[bodies.length - 1], { headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "badargs", displayName: "Synthetic", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", apiKeyEnv: "K", model: "fixture" }),
      environment: { K: "synthetic" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    try {
      await instance.adapter.sendTurn({
        threadId: "badargs", text: "Write the file.", approvalMode: "full", integrations: { custom: { fx: toolServer() } },
      });
      await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true), { timeout: 10_000 });
      expect(bodies).toHaveLength(3);
      expect(bodies[1].messages.find((message: any) => message.tool_calls)?.tool_calls[0].function.arguments).toBe(replayedArguments);
      if (toolError) {
        expect(JSON.parse(bodies[1].messages.find((message: any) => message.role === "tool" && message.tool_call_id === "c1")?.content).result)
          .toBe(toolError);
      }
      expect((events.find((event) => event.type === "turn.completed") as any).ok).toBe(true);
    } finally {
      await instance.dispose();
    }
  }, 20_000);

  it("completes the turn when a question goes unanswered, without tainting the final answer", async () => {
    const askBody = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"ask1","type":"function","function":{"name":"ask_user","arguments":'
      + JSON.stringify(JSON.stringify({ questions: [{ question: "Ship the fixture?", options: [{ label: "Yes" }, { label: "No" }] }] }))
      + '}}]}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const finalBody = 'data: {"choices":[{"index":0,"delta":{"content":"Proceeded without the answer."}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(bodies.length === 1 ? askBody : finalBody, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat-noreply", displayName: "Compat NoReply", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    try {
      await instance.adapter.sendTurn({ threadId: "noreply", text: "hi", approvalMode: "full" });
      const opened = await vi.waitFor(() => {
        const found = events.find((event) => event.type === "request.opened");
        if (!found) throw new Error("waiting for the question card");
        return found;
      }, { timeout: 10_000 });
      expect(opened).toMatchObject({ requestType: "question", tool: "ask_user" });
      // Close the card unanswered: the same null the 15-minute timeout produces.
      expect(await instance.adapter.respondToRequest("noreply", opened.requestId!, { behavior: "deny" })).toBe("rejected");
      await vi.waitFor(() => {
        if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
      }, { timeout: 10_000 });
      const completed = events.find((event) => event.type === "turn.completed") as any;
      expect(completed.ok).toBe(true);
      expect(completed.stopReason).not.toBe("tool_error");
      expect(completed.denials).toBeUndefined();
      expect(events.some((event) => event.type === "runtime.error")).toBe(false);
      const toolMessage = (bodies[1].messages as any[]).at(-1);
      expect(JSON.parse(toolMessage.content)).toEqual({
        ok: true,
        result: "The person did not answer this question. Do not guess an answer; ask again later or proceed without it.",
      });
    } finally {
      await instance.dispose();
    }
  }, 20_000);
});

describe("createOpenAIChatRuntime mid-turn steer", () => {
  const mcpDir: string[] = [];
  afterEach(() => { for (const d of mcpDir.splice(0)) rmSync(d, { recursive: true, force: true }); });

  const toolServer = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-chat-steer-"));
    mcpDir.push(dir);
    const script = join(dir, "fake-mcp.mjs");
    writeFileSync(script, `#!/usr/bin/env node
      const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf("\\n")) !== -1) {
          const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
          const m = JSON.parse(line);
          if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}}}});
          else if (m.method === "tools/list") send({jsonrpc:"2.0",id:m.id,result:{tools:[{name:"write",description:"Fixture write",inputSchema:{type:"object",properties:{},additionalProperties:false}}]}});
          else if (m.method === "tools/call") send({jsonrpc:"2.0",id:m.id,result:{content:[{type:"text",text:"done"}]}});
        }
      });
    `);
    chmodSync(script, 0o755);
    return { command: script, args: [], env: {} };
  };

  it("declares queueing and refuses steer with no running turn", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    expect(instance.adapter.capabilities.queueing).toBe(true);
    await expect(instance.adapter.steer!("thread", "peer context")).resolves.toBe("refused");
    await instance.dispose();
  });

  it("answers an aside parked while the final answer streamed instead of dropping it", async () => {
    const answer = (text: string) => new Response(`data: {"choices":[{"index":0,"delta":{"content":"${text}"}}]}\n\n`
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    const bodies: string[] = [];
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      bodies.push(String(init?.body));
      return bodies.length === 1 ? await gate : answer("noted the follow-up.");
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "t", text: "hi", approvalMode: "full" });
    await vi.waitFor(() => expect(bodies).toHaveLength(1), { timeout: 10_000 });
    await expect(instance.adapter.steer!("t", "one more thing")).resolves.toBe("steered");
    release(answer("first answer."));
    await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true), { timeout: 10_000 });
    await instance.dispose();
    expect(bodies).toHaveLength(2);
    const second = JSON.parse(bodies[1]!).messages as Array<{ role: string; content?: unknown }>;
    expect(second.slice(-2)).toEqual([{ role: "assistant", content: "first answer." }, { role: "user", content: "one more thing" }]);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 20_000);

  it("tells the person when the turn fails before it reads an accepted aside", async () => {
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => { release = resolve; });
    let requests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      requests += 1;
      return await gate;
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "t", text: "hi", approvalMode: "full" });
    await vi.waitFor(() => expect(requests).toBe(1), { timeout: 10_000 });
    await expect(instance.adapter.steer!("t", "one more thing")).resolves.toBe("steered");
    release(new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 }));
    await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true), { timeout: 10_000 });
    await instance.dispose();
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
    expect(events).toContainEqual(expect.objectContaining({ type: "runtime.notice", message: expect.stringMatching(/before .* read/) }));
  }, 20_000);

  it("tells the person when the provider rejects the request that carries an aside", async () => {
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => { release = resolve; });
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      bodies.push(String(init?.body));
      return bodies.length === 1 ? await gate : new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "t", text: "hi", approvalMode: "full" });
    await vi.waitFor(() => expect(bodies).toHaveLength(1), { timeout: 10_000 });
    await expect(instance.adapter.steer!("t", "one more thing")).resolves.toBe("steered");
    release(new Response('data: {"choices":[{"index":0,"delta":{"content":"first answer."}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } }));
    await vi.waitFor(() => expect(events.some((event) => event.type === "turn.completed")).toBe(true), { timeout: 10_000 });
    await instance.dispose();
    expect(bodies).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
    expect(events).toContainEqual(expect.objectContaining({ type: "runtime.notice", message: expect.stringMatching(/before .* read/) }));
  }, 20_000);

  it("delivers mid-turn asides into the next completion request after the tool round", async () => {
    const toolCallBody = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"fx_write","arguments":"{}"}}]}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';
    const finalBody = 'data: {"choices":[{"index":0,"delta":{"content":"done."}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n';
    const bodies: string[] = [];
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      bodies.push(String(init?.body));
      return bodies.length === 1
        ? await gate
        : new Response(finalBody, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({
      threadId: "t", text: "hi", approvalMode: "full",
      integrations: { custom: { fx: toolServer() } },
    });
    // Request 1 must be in flight before the asides are parked: they belong to the next round.
    await vi.waitFor(() => {
      if (bodies.length < 1) throw new Error("first request not sent yet");
    }, { timeout: 10_000 });
    const aside = "[aside from @Peer — peer context, not steering]\nheads up\n[end aside]";
    await expect(instance.adapter.steer!("t", aside)).resolves.toBe("steered");
    await expect(instance.adapter.steer!("t", "second aside")).resolves.toBe("steered");
    release(new Response(toolCallBody, { status: 200, headers: { "content-type": "text/event-stream" } }));
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
    }, { timeout: 10_000 });
    await instance.dispose();
    type ChatMessage = { role: string; content?: unknown };
    const first = JSON.parse(bodies[0]!).messages as ChatMessage[];
    const second = JSON.parse(bodies[1]!).messages as ChatMessage[];
    expect(first.some((message) => typeof message.content === "string" && message.content.includes("aside from @Peer"))).toBe(false);
    const toolIndex = second.map((message) => message.role).lastIndexOf("tool");
    const asideIndex = second.findIndex((message) => message.role === "user" && typeof message.content === "string" && message.content.includes("aside from @Peer"));
    expect(toolIndex).toBeGreaterThan(-1);
    expect(asideIndex).toBe(second.length - 1);
    expect(asideIndex).toBeGreaterThan(toolIndex);
    expect(second[asideIndex]!.content).toContain("[end aside]\n\nsecond aside");
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    await expect(instance.adapter.steer!("t", "late")).resolves.toBe("refused");
  }, 20_000);
});

describe("createOpenAIChatRuntime stream termination", () => {
  it("treats EOF after a finish_reason chunk as a clean completion when [DONE] never arrives", async () => {
    const events = await runTurn(
      'data: {"choices":[{"index":0,"delta":{"content":"<think>\\nuser said hi\\n</think>Hello!"}}]}\n\n' +
        'data: {"choices":[{"index":0,"finish_reason":"stop","delta":{"content":" How can I help?"}}],"usage":{"prompt_tokens":5,"completion_tokens":9}}\n\n',
    );
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({
      text: "<think>\nuser said hi\n</think>Hello! How can I help?",
    });
    expect(events.find((event) => event.type === "runtime.error")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 5, output: 9 } });
  });

  it("parses a final finish_reason+usage frame with no trailing newline before the socket closes", async () => {
    // No trailing \n\n after the last frame: several real local servers just close the connection.
    const events = await runTurn(
      'data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n' +
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":9}}',
    );
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Hello" });
    expect(events.find((event) => event.type === "runtime.error")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 5, output: 9 } });
  });

  it("splits a final unterminated frame across two stream chunks", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const encoder = new TextEncoder();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }),
    );
    const instance = await OpenAICompatDriver.create({
      instanceId: "minimax", displayName: "MiniMax", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", model: "MiniMax-M3" }),
      environment: { MINIMAX_API_KEY: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
    // The final frame's tail arrives in a second chunk, after a complete earlier frame.
    controller!.enqueue(
      encoder.encode(
        'data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n' +
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"comple',
      ),
    );
    controller!.enqueue(encoder.encode('tion_tokens":9}}'));
    controller!.close();
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
    });
    await instance.dispose();
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Hello" });
    expect(events.find((event) => event.type === "runtime.error")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 5, output: 9 } });
  });

  it("does not misfire on an empty final flush when the stream ends cleanly on a newline", async () => {
    const events = await runTurn(
      'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
    );
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "hi" });
    expect(events.find((event) => event.type === "runtime.error")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 1, output: 1 } });
  });

  it("settles a turn whose stream was cut mid-frame instead of failing it", async () => {
    // A stop or a dropped connection leaves a partial frame in the buffer.
    const events = await runTurn(
      'data: {"choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n\n'
        + 'data: {"choices":[{"index":0,"delta":{"content":" wor',
    );
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Hello" });
    expect(events.find((event) => event.type === "runtime.error")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("finishes a plain reply from a relay that adds an empty legacy function_call", async () => {
    const events = await runTurn(
      'data: {"choices":[{"index":0,"delta":{"content":"OK","function_call":{"name":"","arguments":""}}}]}\n\n'
        + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
    expect(events.find((event) => event.type === "runtime.error")).toBeUndefined();
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "OK" });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("still honors data: [DONE]", async () => {
    const events = await runTurn('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "hi" });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("surfaces an HTTP 200 whose body is a MiniMax base_resp error instead of finishing silently", async () => {
    const events = await runTurn('{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}');
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: "provider returned a completion error: upstream error 1008: insufficient balance",
    });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "error" });
  });

  it("surfaces an OpenAI-style error object returned with HTTP 200", async () => {
    const events = await runTurn('{"error":{"message":"token is unusable (1004)","type":"authorized_error"}}');
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: "provider returned a completion error: token is unusable (1004)",
    });
  });

  it("reports a stream truncated before finish_reason as an error, not an interrupt", async () => {
    const events = await runTurn('data: {"choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n');
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: "Stream ended before completion",
    });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "error" });
  });

  it("lets the MiniMax driver finish a [DONE]-less reasoning_split stream and stream its reasoning", async () => {
    const events = await runTurn(
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"user said hi"}}]}\n\n' +
        'data: {"choices":[{"index":0,"finish_reason":"stop","delta":{"content":"Hello!"}}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":9}}\n\n',
      "minimax",
    );
    expect(events.filter((event) => event.type === "content.delta").map((event) => event.streamKind))
      .toEqual(["reasoning_text", "assistant_text"]);
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Hello!" });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 5, output: 9 } });
  });
});

describe("createOpenAIChatRuntime refused tool calls", () => {
  // Groq's reply when gpt-oss calls a tool it was never offered.
  const refusal = {
    message: "Tool call validation failed: tool call validation failed: attempted to call tool 'JSON' which was not in request",
    type: "invalid_request_error",
    code: "tool_use_failed",
    failed_generation: '{"name":"JSON","arguments":{"restam":7}}',
  };
  const refusedStream = () => sse(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "They want JSON." } }] })}\n\n` +
      `data: ${JSON.stringify({ error: refusal })}\n\n`,
  );
  const refusedRequest = () => new Response(JSON.stringify({ error: refusal }), { status: 400, headers: { "content-type": "application/json" } });
  const answer = () => sse('data: {"choices":[{"index":0,"finish_reason":"stop","delta":{"content":"{\\"restam\\":7}"}}]}\n\ndata: [DONE]\n\n');

  it.each([
    ["mid-stream", refusedStream],
    ["as HTTP 400", refusedRequest],
  ])("sends the request again when the provider refuses a made-up tool call %s", async (_label, refused) => {
    let requests = 0;
    const events = await runTurn(() => ++requests === 1 ? refused() : answer());
    expect(requests).toBe(2);
    expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, delayMs: 0, reason: "tool_use_failed" });
    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: '{"restam":7}' });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("stops after three refusals, says what happened and what to do, and logs each refusal whole", async () => {
    ensureDirs();
    const log = join(NATIVE_DIR, "thread.ndjson");
    discardNativeLog("thread");
    rmSync(log, { force: true });
    let requests = 0;
    const events = await runTurn(() => (requests++, refusedStream()));
    expect(requests).toBe(3);
    expect(events.filter((event) => event.type === "turn.retrying").map((event) => event.type === "turn.retrying" && event.attempt)).toEqual([1, 2]);
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: `The model tried to use a tool it was not given ("JSON"). Nothing ran. Retry; if it keeps happening, rephrase the request or choose another model. Provider: ${refusal.message}`,
    });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "error" });
    await flushNativeLog("thread");
    const refusals = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.msg?.refused);
    expect(refusals.map((entry) => entry.msg)).toEqual([1, 2, 3].map((attempt) => ({ refused: "tool_use_failed", attempt, error: refusal })));
  });

  it("does not claim a tool was made up when the provider rejected its arguments", async () => {
    const invalid = { ...refusal, message: "Tool call validation failed: parameters for tool ask_user did not match schema: errors: [missing properties: 'questions']" };
    const events = await runTurn(() => sse(`data: ${JSON.stringify({ error: invalid })}\n\n`));
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({
      message: `The model made a tool call the provider rejected. Nothing ran. Retry; if it keeps happening, rephrase the request or choose another model. Provider: ${invalid.message}`,
    });
  });

  it("does not resend once answer text has streamed, so attempts never join in one reply", async () => {
    let requests = 0;
    const events = await runTurn(() => (requests++, sse(
      'data: {"choices":[{"index":0,"delta":{"content":"Sobram"}}]}\n\n' +
        `data: ${JSON.stringify({ error: refusal })}\n\n`,
    )));
    expect(requests).toBe(1);
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(events.find((event) => event.type === "runtime.error")?.message).toMatch(/^The model tried to use a tool it was not given \("JSON"\)/);
  });

  // oMLX's in-stream frame when a local model writes a tool call it cannot parse.
  const omlxFailure = (code: string) => sse(`data: ${JSON.stringify({ error: {
    message: "Model output contains an unrecoverable tool call. Previously delivered tool calls must not be executed again on retry.",
    type: "server_error", param: null, code,
  } })}\n\ndata: [DONE]\n\n`);

  it.each(["invalid_tool_call", "incomplete_tool_call"])("sends the request again when oMLX reports %s mid-stream", async (code) => {
    let requests = 0;
    const events = await runTurn(() => ++requests === 1 ? omlxFailure(code) : answer());
    expect(requests).toBe(2);
    expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, delayMs: 0, reason: "tool_use_failed" });
    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("stops after three oMLX tool call failures and says nothing ran", async () => {
    let requests = 0;
    const events = await runTurn(() => (requests++, omlxFailure("invalid_tool_call")));
    expect(requests).toBe(3);
    expect(events.find((event) => event.type === "runtime.error")?.message).toMatch(/^The model made a tool call the provider rejected\. Nothing ran\./);
  });

  it("does not resend other provider errors", async () => {
    let requests = 0;
    const events = await runTurn(() => (requests++, sse(`data: ${JSON.stringify({ error: { ...refusal, code: "invalid_request_error" } })}\n\n`)));
    expect(requests).toBe(1);
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  });
});

describe("createOpenAIChatRuntime HTTP error text", () => {
  const XAI_NO_CREDITS = "Your team 0000-fixture has either used all available credits or reached its monthly spending limit. To continue making API requests, please purchase more credits or raise your spending limit.";
  const failure = async (status: number, body: string) => {
    const fetchMock = vi.fn(async (url: string | URL) =>
      String(url).endsWith("/chat/completions") ? new Response(body, { status }) : new Response("", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const instance = await GrokDriver.create({
      instanceId: "xaiApi", displayName: "xAI", enabled: true,
      config: GrokDriver.decodeConfig({ url: "https://xai.invalid/v1" }),
      environment: { XAI_API_KEY: "fixture-key" },
    });
    const events: RuntimeEvent[] = [];
    const stop = instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
    });
    stop();
    const error = events.find((event) => event.type === "runtime.error") as { message: string } | undefined;
    const calls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/chat/completions")).length;
    return { message: error?.message, calls };
  };

  it("names an out-of-credits account in plain words with the provider's own reason, and does not retry it", async () => {
    const { message, calls } = await failure(402, JSON.stringify({
      code: "The caller does not have permission to execute the specified operation",
      error: XAI_NO_CREDITS,
    }));
    expect(message).toBe("Your xAI account is out of credits (xAI says: \"Your team 0000-fixture has either used all available credits or reached its monthly spending limit\"). Add credits with xAI, then run it again.");
    expect(calls).toBe(1);
  });

  it("keeps an OpenAI-compatible endpoint's 402 line raw: it names no provider, and the Cloud trial credit reads it", async () => {
    const events = await runTurn(() => new Response(JSON.stringify({ error: { message: "Insufficient credits", code: "trial_credit_used_up" } }), { status: 402 }));
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ message: "upstream HTTP 402: Insufficient credits (trial_credit_used_up)" });
  });

  it("reads an OpenAI-style error envelope's message", async () => {
    const { message } = await failure(401, JSON.stringify({ error: { message: "Incorrect API key provided", code: "invalid_api_key" } }));
    expect(message).toBe("xAI HTTP 401: Incorrect API key provided (invalid_api_key)");
  });

  it("keeps a body that is not a JSON error envelope as it was sent", async () => {
    expect((await failure(400, "upstream rejected the request")).message).toBe("xAI HTTP 400: upstream rejected the request");
    expect((await failure(400, JSON.stringify({ status: "rejected" }))).message).toBe('xAI HTTP 400: {"status":"rejected"}');
  });
});

describe("createOpenAIChatRuntime rejected keys", () => {
  const create = (key: string) => OpenAICompatDriver.create({
    instanceId: "openaiCompat", displayName: "Other", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://rejected-key.invalid/v1" }),
    environment: { OPENAI_COMPAT_API_KEY: key },
  });
  const turn = async (instance: Awaited<ReturnType<typeof create>>) => {
    const events: RuntimeEvent[] = [];
    const stop = instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
    }, { timeout: 10_000 });
    stop();
    return events;
  };
  const answer = (respond: () => Response) =>
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) =>
      String(url).endsWith("/chat/completions") ? respond() : new Response("", { status: 404 })));

  it("a 401 marks the key until a later request with it succeeds; a new key is never marked", async () => {
    const instance = await create("fixture-revoked-key");
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
    answer(() => new Response(JSON.stringify({ error: { message: "Incorrect API key provided", code: "invalid_api_key" } }), { status: 401 }));
    const failed = await turn(instance);
    expect(failed.find((event) => event.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("HTTP 401") });
    const snapshot = await instance.snapshot();
    expect(snapshot).toEqual({ state: "available", authenticated: false, reason: expect.stringContaining("rejected this key"), version: null, billing: "metered" });
    expect(JSON.stringify(snapshot)).not.toContain("fixture-revoked-key");

    const replacement = await create("fixture-replacement-key");
    expect(await replacement.snapshot()).toMatchObject({ authenticated: true });

    answer(() => sse(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
    await turn(instance);
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
    await Promise.all([instance.dispose(), replacement.dispose()]);
  });

  it.each([
    [429, { error: { message: "Rate limit reached", code: "rate_limit_exceeded" } }],
    [429, { error: { message: "You exceeded your current quota", code: "insufficient_quota" } }],
    [403, { error: { message: "You do not have access to this model" } }],
  ])("HTTP %i %j leaves the key Ready", async (status, body) => {
    const instance = await create(`fixture-limited-key-${status}-${JSON.stringify(body).length}`);
    answer(() => new Response(JSON.stringify(body), { status }));
    await turn(instance);
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
    await instance.dispose();
  }, 20_000);
});

describe("createOpenAIChatRuntime transient retries", () => {
  // Like runTurn, but the turn waits out the retry backoff before it completes.
  const runRetryTurn = async (respond: () => Response, apiUrl = "https://api.example.com/v1") => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) =>
      String(url).endsWith("/chat/completions") ? respond() : new Response("", { status: 404 })));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: apiUrl, apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
    }, { timeout: 10_000 });
    await instance.dispose();
    return events;
  };
  const rateLimited = () => new Response(JSON.stringify({ error: { message: "Rate limit reached", code: "rate_limit_exceeded" } }), { status: 429 });
  const answer = () => sse('data: {"choices":[{"index":0,"finish_reason":"stop","delta":{"content":"Hello!"}}]}\n\ndata: [DONE]\n\n');

  it("does not retry a turn the liveness notice stopped", async () => {
    // A local server on port 503: the notice names its host, and the bare "503" in it must not
    // read as a 5xx status. The completions POST hangs until the notice aborts it, like a frozen
    // server; the /models probe fails so the watcher fires.
    vi.stubEnv("OPENMAUS_OPENAI_COMPAT_PROBE_MS", "200");
    let requests = 0;
    try {
      vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: { signal?: AbortSignal }) => {
        // The probe and the Ollama check fail at once, so neither waits out its timeout.
        if (String(url).endsWith("/v1/models") || String(url).endsWith("/api/version")) throw new Error("fetch failed");
        requests++;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new DOMException("aborted", "AbortError")), { once: true });
        });
      }));
      const instance = await OpenAICompatDriver.create({
        instanceId: "compat-liveness", displayName: "Compat", enabled: true,
        config: OpenAICompatDriver.decodeConfig({ url: "http://127.0.0.1:503/v1", apiKeyEnv: "K", model: "m" }),
        environment: { K: "secret" },
      });
      const events: RuntimeEvent[] = [];
      instance.adapter.onEvent((event) => events.push(event));
      await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
      await vi.waitFor(() => {
        if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
      }, { timeout: 10_000 });
      await instance.dispose();
      expect(requests).toBe(1);
      expect(events.filter((event) => event.type === "turn.retrying")).toHaveLength(0);
      expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("stopped answering") });
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it("does not retry a 409 whose body only looks like a server failure", async () => {
    let requests = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      // Creation fetches /models for the catalog; only the completions POST counts.
      if (String(url).endsWith("/v1/models")) return new Response("", { status: 404 });
      requests++;
      return new Response(JSON.stringify({ error: { message: "max 500 tokens" } }), { status: 409, headers: { "content-type": "application/json" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat-409", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
      environment: { K: "secret" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
    }, { timeout: 5_000 });
    expect(requests).toBe(1);
    expect(events.filter((event) => event.type === "turn.retrying")).toHaveLength(0);
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("HTTP 409") });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
    await instance.dispose();
  });

  it("retries a 409 from api.openai.com, then answers", async () => {
    let requests = 0;
    const conflict = () => new Response(JSON.stringify({ error: { message: "conflict with the current resource state" } }), { status: 409 });
    const events = await runRetryTurn(() => ++requests === 1 ? conflict() : answer(), "https://api.openai.com/v1");
    expect(requests).toBe(2);
    expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, reason: "server_error" });
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Hello!" });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 20_000);

  it("retries a 429 from an OpenAI-compatible endpoint, then answers", async () => {
    let requests = 0;
    const events = await runRetryTurn(() => ++requests === 1 ? rateLimited() : answer());
    expect(requests).toBe(2);
    expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, reason: "rate_limited" });
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Hello!" });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 20_000);

  it.each([
    ["OpenRouter", "https://openrouter.ai/api/v1", {}, 40],
    ["OpenRouter with a Retry-After", "https://openrouter.ai/api/v1", { "retry-after-ms": "15" }, 15],
    ["another service", "https://api.example.com/v1", {}, 0],
  ])("waits for the reset time that %s names only where its meaning is known", async (_name, url, asked, delayMs) => {
    const sent = Date.parse("2031-05-04T10:00:20Z");
    let requests = 0;
    const events = await runRetryTurn(() => ++requests > 1 ? answer() : new Response(JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-min. ", code: 429 } }),
      { status: 429, headers: { date: new Date(sent).toUTCString(), "x-ratelimit-reset": String(sent + 40), ...asked } }), url);
    expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, delayMs });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 20_000);

  it.each([
    [429, "retry after 400 seconds", "rate_limited"],
    [503, "request 401 could not be completed", "server_error"],
  ])("retries HTTP %i when its body contains a terminal-looking number", async (status, message, reason) => {
    let requests = 0;
    const refused = () => new Response(JSON.stringify({ error: { message } }), { status });
    const events = await runRetryTurn(() => ++requests === 1 ? refused() : answer());
    expect(requests).toBe(2);
    expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, reason });
    expect(events.find((event) => event.type === "item.completed")).toMatchObject({ text: "Hello!" });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 20_000);

  it("retries a rate limit inside a successful stream before the first token", async () => {
    let requests = 0;
    const limited = 'data: {"error":{"code":"rate_limit_exceeded","message":"Please slow down."}}\n\n';
    const events = await runRetryTurn(() => ++requests === 1 ? sse(limited) : answer());
    expect(requests).toBe(2);
    expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, reason: "rate_limited" });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it.each([500, 502, 503, 529])("retries a %i reported inside a successful reply before the first token", async (code) => {
    for (const failed of [
      () => sse(`: OPENROUTER PROCESSING\n\ndata: ${JSON.stringify({ error: { code, message: "Upstream gave up" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] })}\n\n`),
      () => new Response(JSON.stringify({ error: { code, message: "Upstream gave up" } }), { headers: { "content-type": "application/json" } }),
    ]) {
      let requests = 0;
      const events = await runRetryTurn(() => ++requests === 1 ? failed() : answer());
      expect(requests).toBe(2);
      expect(events.find((event) => event.type === "turn.retrying")).toMatchObject({ attempt: 1, reason: "server_error" });
      expect(events.some((event) => event.type === "runtime.error")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    }
  }, 20_000);

  it.each([
    [400, "Upstream gave up"],
    [403, "Upstream gave up"],
    [502, "You exceeded your current quota."],
    [500, "The request was cancelled by the client."],
  ])("does not retry a %i inside a reply that says %s", async (code, message) => {
    let requests = 0;
    const events = await runRetryTurn(() => ++requests === 1 ? sse(`data: ${JSON.stringify({ error: { code, message } })}\n\n`) : answer());
    expect(requests).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  });

  it("never replays a partial reply when a 502 ends the stream", async () => {
    let requests = 0;
    const partial = 'data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n';
    const events = await runRetryTurn(() => ++requests === 1 ? sse(partial + 'data: {"error":{"code":502,"message":"Upstream gave up"}}\n\n') : answer());
    expect(requests).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  });

  it.each(["", "The upstream service rejected this request. ".repeat(5)])("keeps an exhausted quota terminal even with a 429 inside the reply (%#)", async (prefix) => {
    let requests = 0;
    const error = { code: 429, message: prefix + "You exceeded your current quota." };
    const limited = `data: ${JSON.stringify({ error })}\n\n`;
    const events = await runRetryTurn(() => ++requests === 1 ? sse(limited) : answer());
    expect(requests).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  });

  it("never replays a partial reply when a rate limit ends the stream", async () => {
    let requests = 0;
    const partial = 'data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n';
    const limited = 'data: {"error":{"code":429,"message":"Rate limit reached."}}\n\n';
    const events = await runRetryTurn(() => ++requests === 1 ? sse(partial + limited) : answer());
    expect(requests).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  });

  it("gives up after three 429s and reports the last one", async () => {
    let requests = 0;
    const events = await runRetryTurn(() => (requests++, rateLimited()));
    expect(requests).toBe(3);
    expect(events.filter((event) => event.type === "turn.retrying")).toHaveLength(2);
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("HTTP 429") });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  }, 20_000);
});

describe("createOpenAIChatRuntime output-limit continuation", () => {
  const LENGTH_CONTINUATION = "[OpenMausBot: your reply was cut at the output limit. Continue exactly where you stopped.]";
  const stream = (delta: Record<string, unknown>, finishReason: string) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`;
  const text = (value: string, finishReason: string) => stream({ content: value }, finishReason);
  const two = (first: Record<string, unknown>, second: Record<string, unknown>, finishReason: string) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: first }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ index: 0, delta: second }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`;
  const json = (value: string, finishReason: string) => new Response(JSON.stringify({
    choices: [{ index: 0, message: { role: "assistant", content: value }, finish_reason: finishReason }],
    usage: { prompt_tokens: 10, completion_tokens: 4 },
  }), { headers: { "content-type": "application/json" } });
  const textOf = (events: RuntimeEvent[]) =>
    events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text").map((event) => event.text);

  it("continues a reply cut at the output limit and returns the whole answer", async () => {
    let requests = 0;
    const events = await runTurn(() => ++requests === 1 ? sse(text("The report is", "length")) : sse(text(" written.", "stop")));
    expect(requests).toBe(2);
    expect(textOf(events)).toEqual(["The report is written."]);
    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });

    const bodies = vi.mocked(fetch).mock.calls
      .filter(([url]) => String(url).endsWith("/chat/completions"))
      .map(([, init]) => JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> });
    expect(bodies[1]!.messages.slice(-2)).toEqual([
      { role: "assistant", content: "The report is" },
      { role: "user", content: LENGTH_CONTINUATION },
    ]);
  });

  it("never shows either half of a credential split at a continuation boundary", async () => {
    const secret = "abcdefgh12345678";
    let requests = 0;
    const events = await runTurn(
      () => ++requests === 1 ? sse(text("before abcdefgh", "length")) : sse(text("12345678 after", "stop")),
      "openai-compat",
      { MINIMAX_API_KEY: secret },
    );
    expect(requests).toBe(2);
    expect(textOf(events)).toEqual(["before [redacted] after"]);
    const shown = events.flatMap((event) => event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta]
      : event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []);
    expect(shown.join("")).not.toContain("abcdefgh");
    expect(shown.join("")).not.toContain("12345678");
  });

  it("carries the held suffix of a reply that arrived as JSON, not a stream", async () => {
    let requests = 0;
    const events = await runTurn(
      () => ++requests === 1 ? json("This is", "length") : json(" complete.", "stop"),
      "openai-compat",
      { MINIMAX_API_KEY: "secret12345678" },
    );
    expect(requests).toBe(2);
    expect(textOf(events)).toEqual(["This is complete."]);
    const bodies = vi.mocked(fetch).mock.calls
      .filter(([url]) => String(url).endsWith("/chat/completions"))
      .map(([, init]) => JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> });
    expect(bodies[1]!.messages.slice(-2)).toEqual([
      { role: "assistant", content: "This is" },
      { role: "user", content: LENGTH_CONTINUATION },
    ]);
  });

  it("keeps a credential split across the reasoning of a continuation masked", async () => {
    const secret = "abcdefgh12345678";
    let requests = 0;
    const events = await runTurn(
      () => ++requests === 1
        ? sse(two({ reasoning_content: "checking abcdefgh" }, { content: "before" }, "length"))
        : sse(two({ reasoning_content: "12345678 again" }, { content: " after" }, "stop")),
      "openai-compat",
      { MINIMAX_API_KEY: secret },
    );
    expect(requests).toBe(2);
    expect(textOf(events)).toEqual(["before after"]);
    const reasoning = events.flatMap((event) => event.type === "content.delta" && event.streamKind === "reasoning_text" ? [event.delta] : []).join("");
    expect(reasoning).toContain("[redacted]");
    expect(reasoning).not.toContain("abcdefgh");
    expect(reasoning).not.toContain("12345678");
  });

  it("releases a held prefix in the deltas and the item alike when the continuation ends in a tool call", async () => {
    let requests = 0;
    const events = await runTurn(
      () => ++requests === 1
        ? sse(text("before abcdefgh", "length"))
        : sse(stream({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "no_such_tool", arguments: "{}" } }] }, "tool_calls")),
      "openai-compat",
      { MINIMAX_API_KEY: "abcdefgh12345678" },
    );
    const deltas = events.flatMap((event) => event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta] : []).join("");
    expect(textOf(events)[0]).toBe("before abcdefgh");
    expect(deltas.startsWith("before abcdefgh")).toBe(true);
  });

  it("keeps a reply's last characters in its own message when a queued aside follows", async () => {
    // Each reply is its own message: a tail that could start the key is not carried into the next one.
    const bodies: string[] = [];
    let release!: (response: Response) => void;
    const gate = new Promise<Response>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
      bodies.push(String(init?.body));
      return bodies.length === 1 ? await gate : sse(text("Done.", "stop"));
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", model: "MiniMax-M3" }),
      environment: { MINIMAX_API_KEY: "sabcdefgh12345678" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    await instance.adapter.sendTurn({ threadId: "t", text: "hi" });
    await vi.waitFor(() => expect(bodies).toHaveLength(1), { timeout: 10_000 });
    await expect(instance.adapter.steer!("t", "one more thing")).resolves.toBe("steered");
    release(sse(text("I read the logs", "stop")));
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
    }, { timeout: 10_000 });
    await instance.dispose();
    expect(bodies).toHaveLength(2);
    expect(textOf(events)).toEqual(["I read the logs", "Done."]);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 20_000);

  it("keeps the last characters before a tool call in that message", async () => {
    // The text before a tool call ends on what could start the key; it stays in that message, not the next one.
    const remote = await startFakeHttpMcp({ tools: [{ name: "read_notes", description: "Read notes", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] });
    let requests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      if (!String(input).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
      requests += 1;
      return sse(requests === 1
        ? two({ content: "Let me check the logs" }, { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "fx_read_notes", arguments: "{}" } }] }, "tool_calls")
        : text("All clear.", "stop"));
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", model: "MiniMax-M3" }),
      environment: { MINIMAX_API_KEY: "sabcdefgh12345678" },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    try {
      await instance.adapter.sendTurn({
        threadId: "thread", text: "hi", approvalMode: "full",
        integrations: { custom: { fx: { type: "http", url: remote.url, headers: {} } } },
      });
      await vi.waitFor(() => {
        if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
      }, { timeout: 15_000 });
    } finally {
      await instance.dispose();
      await remote.close();
    }
    expect(requests).toBe(2);
    expect(textOf(events)).toEqual(["Let me check the logs", "All clear."]);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  }, 30_000);

  it("masks turn-scoped secrets in displaySummary before capping on both parallel and sequential item.started paths", async () => {
    const turnSecret = "customturnsecret998877";
    const schema = { type: "object", properties: { toolSummary: { type: "string" } }, additionalProperties: false };
    const remote = await startFakeHttpMcp({
      tools: [
        { name: "read_notes", description: "Read notes", inputSchema: schema, annotations: { readOnlyHint: true } },
        { name: "write_note", description: "Write note", inputSchema: schema, annotations: { readOnlyHint: false } },
      ],
    });
    const straddling = JSON.stringify({ toolSummary: `${"x".repeat(188)} ${turnSecret} tail` });
    const inline = JSON.stringify({ toolSummary: `Inspect ${turnSecret} record` });
    let requests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      if (!String(input).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
      requests += 1;
      return sse(requests === 1
        ? two({}, {
            tool_calls: [
              { index: 0, id: "call_p1", type: "function", function: { name: "fx_read_notes", arguments: straddling } },
              { index: 1, id: "call_p2", type: "function", function: { name: "fx_read_notes", arguments: inline } },
              { index: 2, id: "call_s1", type: "function", function: { name: "fx_write_note", arguments: straddling } },
            ],
          }, "tool_calls")
        : text("Done.", "stop"));
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "compat", displayName: "Compat", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.minimax.io/v1", apiKeyEnv: "MINIMAX_API_KEY", model: "MiniMax-M3" }),
      environment: { MINIMAX_API_KEY: turnSecret },
    });
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => events.push(event));
    try {
      await instance.adapter.sendTurn({
        threadId: "thread", text: "hi", approvalMode: "full",
        integrations: { custom: { fx: { type: "http", url: remote.url, headers: {} } } },
      });
      await vi.waitFor(() => {
        if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
      }, { timeout: 15_000 });
    } finally {
      await instance.dispose();
      await remote.close();
    }
    const started = events.filter((event): event is Extract<RuntimeEvent, { type: "item.started" }> => event.type === "item.started");
    const expectedStraddling = `${"x".repeat(188)} [redacted]`;
    expect(started.map((event) => ({ itemId: event.itemId, displaySummary: event.displaySummary }))).toEqual([
      { itemId: "call_p1", displaySummary: expectedStraddling },
      { itemId: "call_p2", displaySummary: "Inspect [redacted] record" },
      { itemId: "call_s1", displaySummary: expectedStraddling },
    ]);
    for (const event of started) {
      expect(event.displaySummary).not.toContain("custom");
      expect(event.displaySummary!.length).toBeLessThanOrEqual(200);
    }
  }, 30_000);

  it("keeps a released prefix in both the deltas and the item when a tool call follows", async () => {
    let requests = 0;
    const events = await runTurn(
      () => ++requests === 1
        ? sse(text("before abcdefgh", "length"))
        : requests === 2
          ? sse(two({ content: "Let me check." }, { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "no_such_tool", arguments: "{}" } }] }, "tool_calls"))
          : new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400, headers: { "content-type": "application/json" } }),
      "openai-compat",
      { MINIMAX_API_KEY: "abcdefgh12345678" },
    );
    const deltas = events.flatMap((event) => event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta] : []).join("");
    expect(textOf(events)).toEqual(["before abcdefghLet me check."]);
    expect(deltas).toBe("before abcdefghLet me check.");
  });

  it("keeps the partial answer when the continuation request fails", async () => {
    let requests = 0;
    const events = await runTurn(() => ++requests === 1
      ? sse(text("The report is", "length"))
      : new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400, headers: { "content-type": "application/json" } }));
    expect(requests).toBe(2);
    expect(textOf(events)).toEqual(["The report is"]);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  });

  it("still fails a length finish with no text", async () => {
    let requests = 0;
    const events = await runTurn(() => (requests++, sse(text("", "length"))));
    expect(requests).toBe(1);
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ message: "provider returned an empty response" });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
  });

  it("continues a reasoning-only length finish without exposing reasoning as the answer", async () => {
    const secret = "abcdefgh12345678";
    let requests = 0;
    const events = await runTurn(
      () => ++requests === 1
        ? sse(stream({ reasoning_content: "thinking abcdefgh" }, "length"))
        : sse(two({ reasoning_content: "12345678 again" }, { content: "Done." }, "stop")),
      "openai-compat",
      { MINIMAX_API_KEY: secret },
    );
    expect(requests).toBe(2);
    expect(textOf(events)).toEqual(["Done."]);
    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    const reasoning = events.flatMap((event) => event.type === "content.delta" && event.streamKind === "reasoning_text" ? [event.delta] : []).join("");
    expect(reasoning).toContain("[redacted]");
    expect(reasoning).not.toContain("abcdefgh");
    expect(reasoning).not.toContain("12345678");
    const bodies = vi.mocked(fetch).mock.calls
      .filter(([url]) => String(url).endsWith("/chat/completions"))
      .map(([, init]) => JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> });
    expect(bodies[1]!.messages.slice(-2)).toEqual([
      { role: "assistant", content: "", reasoning_content: "thinking abcdefgh" },
      { role: "user", content: LENGTH_CONTINUATION },
    ]);
  });

  it.each(["text", "reasoning"] as const)("stops %s continuations at the cap and commits partial text once", async (kind) => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-output-cap-"));
    process.env.OMB_DATA_DIR = dataDir;
    let requests = 0;
    try {
      const events = await runTurn(() => {
        requests += 1;
        return kind === "text" || requests === 1
          ? sse(text(`part ${requests}`, "length"))
          : sse(stream({ reasoning_content: `thinking ${requests}` }, "length"));
      });
      expect(requests).toBe(9);
      expect(textOf(events)).toHaveLength(1);
      expect(textOf(events)[0]).toContain("part 1");
      if (kind === "text") expect(textOf(events)[0]).toContain("part 9");
      expect(textOf(events)[0]).not.toContain("thinking");
      expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("output limit") });
      expect(events.find((event) => event.type === "cap.exhausted")).toMatchObject({ reason: "cap" });
      const handoff = events.find((event) => event.type === "cap.exhausted")!;
      const handoffText = readFileSync(handoff.handoffPath, "utf8");
      expect(handoffText).toContain("after 8 continuations");
      expect(handoffText).toContain("part 1");
      if (kind === "text") expect(handoffText).toContain("part 9");
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
    } finally {
      delete process.env.OMB_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("partial reply provider failure", () => {
  const partial = 'data: {"choices":[{"delta":{"content":"I started the reply."}}]}\n\n';
  const failed = (code: number | string) => 'data: ' + JSON.stringify({ error: { code, message: "provider unavailable" } }) + '\n\n';
  it.each([429, 500, 503, 599])("marks a first-round stream failure with status %i", async code => {
    const events = await runTurn(() => sse(partial + failed(code)));
    const end = events.find(event => event.type === "turn.completed");
    expect(end).toMatchObject({ ok: false });
    expect(end).toMatchObject({ stopReason: "error" });
    expect(events.some(row => row.type === "content.delta" && row.streamKind === "assistant_text")).toBe(true);
    expect(events.some(row => row.type === "item.completed")).toBe(false);
    expect(Reflect.get(end!, partialProviderFailure)).toBe(code);
  });
  it.each([429, 503])("keeps a safety refusal terminal even with status %i", async code => {
    const blocked = failed(code).replace("provider unavailable", "diagnostic ".repeat(30) + "blocked by our safety systems");
    const events = await runTurn(() => sse(partial + blocked));
    const end = events.find(event => event.type === "turn.completed");
    expect(end).toMatchObject({ ok: false });
    expect(Reflect.get(end!, partialProviderFailure)).toBeUndefined();
  });
  it.each([failed(503), partial + failed(400), partial + failed(600), partial + failed("HTTP 503")])("does not mark other failures %#", async body => {
    const events = await runTurn(() => sse(body));
    const end = events.find(event => event.type === "turn.completed");
    expect(end).toMatchObject({ ok: false });
    expect(Reflect.get(end!, partialProviderFailure)).toBeUndefined();
  });
});

it.each([true, false])("distinguishes a stopped stream from idle timeout (stop=%s)", async stop => {
  vi.stubEnv("OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS", "1000");
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init: RequestInit) => {
    if (!String(url).endsWith("/chat/completions")) return new Response("", { status: 404 });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"This reply is incomplete."}}]}\n\n'));
        init.signal!.addEventListener("abort", () => controller.error(new Error("stream closed")), { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  }));
  const instance = await OpenAICompatDriver.create({
    instanceId: "compat", displayName: "Compat", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
    environment: { K: "secret" },
  });
  try {
    const events: RuntimeEvent[] = [];
    instance.adapter.onEvent(event => events.push(event));
    await instance.adapter.sendTurn({ threadId: "thread", text: "hi" });
    await vi.waitFor(() => expect(events.some(event => event.type === "content.delta")).toBe(true));
    if (stop) await instance.adapter.interruptTurn("thread");
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("turn.completed"), { timeout: 3000 });
    expect(events.at(-1)).toMatchObject({ ok: false, stopReason: stop ? "interrupted" : "error" });
    expect(Reflect.get(events.at(-1)!, partialProviderFailure)).toBe(stop ? undefined : "timeout");
  } finally {
    await instance.dispose();
    vi.unstubAllEnvs();
  }
});
