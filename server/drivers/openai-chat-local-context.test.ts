// A fake llama.cpp server with its own token count: the room a local model's prompt leaves for the reply, a reply the
// window cut off, a full shared cache, and one request at a time per local server.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { CUT_OFF_NOTE, replyRoom, textTokens } from "./chat-context-room.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

interface ChatMessage { role: string; content: unknown; tool_call_id?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>; reasoning_content?: string }
interface ChatRequest { messages: ChatMessage[]; tools?: unknown[] }

const WINDOW = 32_768;

/** The fake server's own count, denser than four letters a token on words and one token per digit or sign, the way
 * Qwen's tokenizer reads figures. Written apart from the driver's estimate so a test can catch it undercounting. */
const serverTokens = (text: string) => (text.match(/[a-z]{1,3}|[A-Z][a-z]{0,2}|\d|\s{2,}|\n|[^a-zA-Z\d\s]/g) ?? []).length;
function promptTokens(body: ChatRequest): number {
  let total = serverTokens(JSON.stringify(body.tools ?? []));
  for (const message of body.messages) {
    total += 4 + serverTokens(typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""));
    for (const call of message.tool_calls ?? []) total += 4 + serverTokens(call.function.name + call.function.arguments);
    if (message.reasoning_content) total += serverTokens(message.reasoning_content);
  }
  return total;
}

const MCP_SCRIPT = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [effects] = process.argv.slice(2);
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
const schema = { type: "object", properties: { part: { type: "number" }, rows: { type: "number" }, file: { type: "string" }, content: { type: "string" } }, additionalProperties: false };
const rows = (part, count = 110) => Array.from({ length: count }, (_, row) => "INV-" + part + "-" + (1000 + row) + ",Vendor " + (row % 7) + ",2026-11-" + String(1 + row % 28).padStart(2, "0") + "," + (10000 + row * 137 + part) + "," + (1800 + row * 24) + "," + (11800 + row * 161 + part) + ",Open").join("\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") reply(request.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  else if (request.method === "tools/list") reply(request.id, { tools: ["read", "write"].map((name) => ({ name, description: "Fixture", inputSchema: schema })) });
  else if (request.method === "tools/call") {
    const { name, arguments: args } = request.params;
    appendFileSync(effects, JSON.stringify({ name, ...args }) + "\\n");
    reply(request.id, { content: [{ type: "text", text: name === "read" ? rows(args.part, args.rows) : "Saved " + args.file }] });
  } else if (request.id !== undefined) reply(request.id, {});
});
`;

const chunk = (delta: unknown, finishReason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finishReason }] });
function sse(response: ServerResponse, chunks: unknown[], usage?: { prompt_tokens: number; completion_tokens: number }) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const value of chunks) response.write(`data: ${JSON.stringify(value)}\n\n`);
  if (usage) response.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
  response.end("data: [DONE]\n\n");
}
const call = (id: string, name: string, args: unknown) => chunk({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const say = (text: string) => [chunk({ content: text }), chunk({}, "stop")];
const lastUser = (body: ChatRequest) => body.messages.findLast((message) => message.role === "user")?.content;
const toolResults = (body: ChatRequest) => body.messages.filter((message) => message.role === "tool").length;

type Reply = (body: ChatRequest, response: ServerResponse, count: number, round: number) => void;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});

async function llamaServer(reply: Reply, window = WINDOW, listedWindow = window) {
  const directory = mkdtempSync(join(tmpdir(), "omb-local-context-"));
  const requests: Array<{ body: ChatRequest; tokens: number; refused: boolean }> = [];
  let inFlight = 0, mostAtOnce = 0;
  const server = createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "fixture-model", context_length: listedWindow }] }));
      return;
    }
    if (request.method !== "POST") { response.writeHead(404); response.end(); return; }
    let data = "";
    for await (const part of request) data += part.toString();
    const body = JSON.parse(data) as ChatRequest;
    const tokens = promptTokens(body);
    const refused = tokens > window;
    requests.push({ body, tokens, refused });
    if (refused) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: 400, message: `request (${tokens} tokens) exceeds the available context size (${window} tokens), try increasing it`, type: "exceed_context_size_error", n_prompt_tokens: tokens, n_ctx: window } }));
      return;
    }
    mostAtOnce = Math.max(mostAtOnce, ++inFlight);
    response.on("close", () => { inFlight -= 1; });
    reply(body, response, tokens, requests.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture did not bind TCP");
  const helper = join(directory, "mcp.mjs");
  const effectsFile = join(directory, "effects.ndjson");
  writeFileSync(helper, MCP_SCRIPT);
  const instances: ProviderInstance[] = [];
  cleanups.push(async () => {
    for (const instance of instances) await instance.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeTempDir(directory);
  });
  const connect = async () => {
    const instance = await OpenAICompatDriver.create({
      instanceId: randomUUID(), displayName: "Local fixture", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: "FIXTURE_KEY", model: "fixture-model" }),
      environment: { FIXTURE_KEY: "fixture-key" },
    });
    await instance.refreshModels?.();
    instances.push(instance);
    return instance;
  };
  const instance = await connect();
  const recorder = recordEvents(instance.adapter);
  cleanups.push(async () => recorder.stop());
  const integrations: SendTurnInput["integrations"] = { custom: { fx: { command: process.execPath, args: [helper, effectsFile], env: {} } } };
  return {
    requests, recorder, instance, connect,
    mostAtOnce: () => mostAtOnce,
    effects: () => existsSync(effectsFile) ? readFileSync(effectsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) : [],
    run: async (input: Partial<SendTurnInput> = {}) => {
      const threadId = input.threadId ?? randomUUID();
      await instance.adapter.sendTurn({ threadId, text: "Close the month.", model: "fixture-model", integrations, approvalMode: "full", ...input });
      return recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
    },
    retries: () => recorder.events.filter((event): event is RuntimeEvent & { type: "turn.retrying" } => event.type === "turn.retrying"),
    errors: () => recorder.events.flatMap((event) => event.type === "runtime.error" ? [event.message] : []),
  };
}

describe("the room a local model's prompt leaves for its reply", () => {
  it("keeps a sensible share of the window for the reply", () => {
    expect(replyRoom(65_536)).toBe(9_830);
    expect(replyRoom(32_768)).toBe(8_192);
    expect(replyRoom(4_096)).toBe(1_024);
    expect(replyRoom(262_144)).toBe(32_768);
  });

  it("counts a register's figures at a token per digit, not a quarter of the characters", () => {
    const line = "INV-N-1001,Stagecraft Events,2026-08-29,2026-09-28,66500,11970,78470,Paid";
    expect(textTokens(line)).toBeGreaterThanOrEqual(serverTokens(line) * 0.9);
    expect(textTokens(line)).toBeGreaterThan(line.length / 2);
  });

  it("keeps a growing transcript under the window minus the reply's room through a long job", async () => {
    const f = await llamaServer((body, response, tokens) => {
      const done = toolResults(body);
      sse(response, done < 12 ? [call(`call_${done + 1}`, "fx_read", { part: done + 1 })] : say("Reconciled."), { prompt_tokens: tokens, completion_tokens: 40 });
    });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.effects().map((effect) => effect.part)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(f.requests.every((request) => !request.refused && request.tokens <= WINDOW - replyRoom(WINDOW))).toBe(true);
    expect(f.requests.some((request, index) => index > 0 && request.tokens < f.requests[index - 1]!.tokens)).toBe(true);
    expect(f.errors()).toEqual([]);
  });

  it("keeps the output the model has not read yet whole, dropping older history first", async () => {
    const reads = [{ part: 1, rows: 15 }, { part: 2, rows: 15 }, { part: 3, rows: 110 }];
    const f = await llamaServer((body, response, tokens) => {
      const done = toolResults(body);
      sse(response, done < reads.length ? [call(`call_${done + 1}`, "fx_read", reads[done])] : say("Done."), { prompt_tokens: tokens, completion_tokens: 20 });
    });
    const transcript = Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? "assistant" as const : "user" as const, text: `earlier ${index} ${"lorem ".repeat(1_700)}` }));
    expect(await f.run({ transcript })).toMatchObject({ ok: true });
    const last = f.requests.at(-1)!.body;
    expect(f.requests.at(-1)!.tokens).toBeLessThan(f.requests.at(-2)!.tokens);
    expect(last.messages.some((message) => String(message.content).startsWith("earlier 0"))).toBe(false);
    const fresh = String(last.messages.find((message) => message.tool_call_id === "call_3")!.content);
    expect(fresh).toContain("INV-3-1109");
    expect(fresh).not.toContain("shortened");
  });

  it("never sends a prompt over the window, even when the conversation is dense with figures", async () => {
    const figures = (index: number) => Array.from({ length: 450 }, (_, row) => `${row}: ${(row * 7919 + index) % 100000}.${row % 100}, ${(row * 104729) % 99991}`).join("\n");
    const f = await llamaServer((body, response, tokens) => {
      sse(response, toolResults(body) < 2 ? [call(`call_${toolResults(body) + 1}`, "fx_read", { part: toolResults(body) + 1 })] : say("Done."), { prompt_tokens: tokens, completion_tokens: 20 });
    });
    const transcript = Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? "assistant" as const : "user" as const, text: figures(index) }));
    // A quarter of the characters would put the whole history well inside the window.
    expect(transcript.reduce((sum, entry) => sum + entry.text.length, 0) / 4).toBeLessThan(WINDOW - replyRoom(WINDOW));
    expect(await f.run({ transcript, system: "Rules" })).toMatchObject({ ok: true });
    expect(f.requests.map((request) => request.refused)).not.toContain(true);
    expect(Math.max(...f.requests.map((request) => request.tokens))).toBeLessThanOrEqual(WINDOW - replyRoom(WINDOW));
  });
});

describe("a local model's reply the window cut off", () => {
  const job = (cutOffs: number): Reply => {
    let cut = 0;
    return (body, response, tokens) => {
      const reads = toolResults(body);
      if (reads < 4) return sse(response, [call(`call_${reads + 1}`, "fx_read", { part: reads + 1 })], { prompt_tokens: tokens, completion_tokens: 30 });
      if (reads === 4 && cut < cutOffs) {
        cut += 1;
        return sse(response, [chunk({ reasoning_content: "Writing the reconciliation now." }),
          chunk({ tool_calls: [{ index: 0, id: `call_cut_${cut}`, type: "function", function: { name: "fx_write", arguments: '{"file":"recon","content":"INV-1-1000,10000' } }] }, "length")],
        { prompt_tokens: tokens, completion_tokens: WINDOW - tokens });
      }
      if (reads === 4) return sse(response, [call("call_write", "fx_write", { file: "recon", content: "part 1" })], { prompt_tokens: tokens, completion_tokens: 30 });
      sse(response, say("The reconciliation is saved."), { prompt_tokens: tokens, completion_tokens: 10 });
    };
  };

  it("shortens the prompt, asks for smaller parts, and finishes the step", async () => {
    const f = await llamaServer(job(1));
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.effects()).toEqual([...[1, 2, 3, 4].map((part) => ({ name: "read", part })), { name: "write", file: "recon", content: "part 1" }]);
    const cutAt = f.requests.findIndex((request) => lastUser(request.body) === CUT_OFF_NOTE);
    expect(cutAt).toBe(5);
    expect(f.requests[cutAt]!.tokens).toBeLessThan(f.requests[cutAt - 1]!.tokens);
    expect(f.requests[cutAt]!.tokens).toBeLessThanOrEqual((WINDOW - replyRoom(WINDOW)) / 2);
    expect(f.retries()).toEqual([expect.objectContaining({ attempt: 1, delayMs: 0, reason: "context_full" })]);
    expect(f.errors()).toEqual([]);
    expect(f.recorder.events.findLast((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({ text: "The reconciliation is saved." });
  });

  it("ends with a plain message about the full window when the retry is cut off too, keeping the steps that ran", async () => {
    const f = await llamaServer(job(2));
    expect(await f.run()).toMatchObject({ ok: false });
    expect(f.effects().map((effect) => effect.name)).toEqual(["read", "read", "read", "read"]);
    expect(f.requests).toHaveLength(6);
    expect(f.errors()).toEqual([expect.stringContaining("context window (32,768 tokens) was full")]);
    expect(f.errors()[0]).toContain("steps before it already ran");
  });
});

describe("a local server whose shared cache filled", () => {
  it("backs off and asks again without running a finished tool twice", async () => {
    let failed = false;
    const f = await llamaServer((body, response, tokens) => {
      if (!toolResults(body)) return sse(response, [call("call_1", "fx_read", { part: 1 })], { prompt_tokens: tokens, completion_tokens: 10 });
      if (!failed) {
        failed = true;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify(chunk({ reasoning_content: "Summing the register" }))}\n\n`);
        response.end(`data: ${JSON.stringify({ error: { code: 500, message: "Context size has been exceeded.", type: "server_error" } })}\n\n`);
        return;
      }
      sse(response, say("Totals checked."), { prompt_tokens: tokens, completion_tokens: 10 });
    });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.effects()).toEqual([expect.objectContaining({ name: "read", part: 1 })]);
    expect(f.requests).toHaveLength(3);
    expect(f.retries()).toEqual([expect.objectContaining({ attempt: 1, reason: "overloaded" })]);
    expect(f.errors()).toEqual([]);
  });
});

describe("a local server whose shared cache stays full", () => {
  const full: Reply = (_body, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ error: { code: 500, message: "Context size has been exceeded.", type: "server_error" } })}\n\n`);
  };

  it("is asked three times in all", async () => {
    const f = await llamaServer(full);
    expect(await f.run()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(3);
    expect(f.retries()).toHaveLength(2);
  }, 20_000);

  it("is asked once when the prompt alone is over the window", async () => {
    const f = await llamaServer(full, WINDOW, 200);
    expect(await f.run()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(1);
    expect(f.retries()).toEqual([]);
  });
});

describe("requests to one local server", () => {
  it("go one at a time across turns, conversations and instances", async () => {
    const f = await llamaServer((_body, response, tokens) => {
      setTimeout(() => sse(response, say("Done."), { prompt_tokens: tokens, completion_tokens: 2 }), 60);
    });
    const other = await f.connect();
    const otherEvents = recordEvents(other.adapter);
    cleanups.push(async () => otherEvents.stop());
    await other.adapter.sendTurn({ threadId: "elsewhere", text: "Hi", model: "fixture-model" });
    const done = await Promise.all([f.run({ integrations: {} }), f.run({ integrations: {} }), otherEvents.until((event) => event.type === "turn.completed")]);
    expect(done.map((event) => event.type === "turn.completed" && event.ok)).toEqual([true, true, true]);
    expect(f.requests).toHaveLength(3);
    expect(f.mostAtOnce()).toBe(1);
  });

  it("lets the next request go when a waiting or streaming one is stopped", async () => {
    const held: ServerResponse[] = [];
    const f = await llamaServer((body, response) => {
      if (String(lastUser(body)).startsWith("hold")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify(chunk({ reasoning_content: "thinking" }))}\n\n`);
        held.push(response);
        return;
      }
      sse(response, say("Done."));
    });
    const turn = (threadId: string, text: string) => f.instance.adapter.sendTurn({ threadId, text, model: "fixture-model" });
    await turn("streaming", "hold this one");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await turn("waiting", "never sent");
    await f.instance.adapter.interruptTurn("waiting");
    expect(f.requests).toHaveLength(1);
    await f.instance.adapter.interruptTurn("streaming");
    expect(await f.run({ threadId: "after", text: "Go", integrations: {} })).toMatchObject({ ok: true });
    expect(f.requests.map((request) => lastUser(request.body))).toEqual(["hold this one", "Go"]);
  });

  it("are not held back for a provider on the internet", async () => {
    let open = 0, mostAtOnce = 0;
    const finish: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      if (!String(url).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }));
      mostAtOnce = Math.max(mostAtOnce, ++open);
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        finish.push(() => {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: "Hi" }, "stop"))}\n\ndata: [DONE]\n\n`));
          controller.close();
          open -= 1;
        });
      } });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "remote", displayName: "Remote", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://compat.example/v1", apiKeyEnv: "REMOTE_KEY", model: "remote-model" }),
      environment: { REMOTE_KEY: "remote-key" },
    });
    const recorder = recordEvents(instance.adapter);
    cleanups.push(async () => { recorder.stop(); await instance.dispose(); });
    await instance.adapter.sendTurn({ threadId: "one", text: "Hi" });
    await instance.adapter.sendTurn({ threadId: "two", text: "Hi" });
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    expect(mostAtOnce).toBe(2);
    for (const done of finish) done();
    await recorder.until((event) => event.type === "turn.completed" && event.threadId === "two");
  });
});
