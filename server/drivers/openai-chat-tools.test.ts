// Real HTTP + stdio MCP contract tests; tools write only in a fresh temporary directory.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs, NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import { BUILT_IN_DATA_SYSTEM_PROMPT } from "../data/instructions.ts";
import type { ProviderDriver, ProviderInstance, SendTurnInput } from "../contracts.ts";
import { replyProblems } from "../harness/text-items.testkit.ts";
import { caseTokens, LIVE_REPLY_CASES } from "../testing/live-reply-cases.ts";
import type { StreamStep } from "../testing/stream-script.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { catalogServer, CUA_DRIVER_WINDOWS_TOOLS, syntheticToolNames } from "../testing/cua-driver-tools.ts";
import { startFakeHttpMcp } from "../testing/fake-http-mcp-server.ts";
import { whopLikeCatalog } from "../testing/whop-like-catalog.ts";
import { toolBudgetOf } from "../tool-budgets.ts";
import { BATCH_NOTE } from "../research-batches.ts";
import { GrokDriver } from "./grok.ts";
import { GreenferenceDriver } from "./greenference.ts";
import { GroqDriver } from "./groq.ts";
import { MetaDriver } from "./meta.ts";
import { MistralDriver } from "./mistral.ts";
import { ModelgoDriver } from "./modelgo.ts";
import { CerebrasDriver } from "./cerebras.ts";
import { MinimaxDriver } from "./minimax.ts";
import { TEXT_ONLY_ATTACHMENT_NOTE, TEXT_ONLY_SCREENSHOT_NOTE } from "./openai-chat-prompts.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

interface ChatRequest {
  messages: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> | null;
    reasoning_content?: string;
    reasoning_details?: unknown[];
    tool_call_id?: string;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  }>;
  tools?: Array<{ type: string; function: { name: string; parameters: unknown } }>;
}

type Script = (body: ChatRequest, response: ServerResponse, round: number) => void;
type Provider = "openai-compat" | "grok" | "minimax" | "cerebras" | keyof typeof KEYED_DRIVERS;
/** OpenAI-compatible providers configured by a URL and their own key variable. */
const KEYED_DRIVERS = {
  greenference: [GreenferenceDriver, "GREENFERENCE_API_KEY"],
  groq: [GroqDriver, "GROQ_API_KEY"],
  meta: [MetaDriver, "META_API_KEY"],
  mistral: [MistralDriver, "MISTRAL_API_KEY"],
  modelgo: [ModelgoDriver, "MODELGO_API_KEY"],
} as const;
const API_KEY_CANARY = "fixture-credential-cda00ee8d8384f54";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const chunk = (delta: unknown, finishReason: string | null = null) =>
  ({ choices: [{ index: 0, delta, finish_reason: finishReason }] });
const toolCall = (name = "audit_write", args = '{"name":"receipt","value":"done"}', id = "call_write") =>
  ({ index: 0, id, type: "function", function: { name, arguments: args } });

function sse(response: ServerResponse, chunks: unknown[], done = true) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const value of chunks) response.write(`data: ${JSON.stringify(value)}\n\n`);
  if (done) response.end("data: [DONE]\n\n");
}

function answer(response: ServerResponse, text = "The operation is complete.") {
  sse(response, [chunk({ content: text }, "stop")]);
}

// MCP on the wire, without the production transport or a fake execution callback.
const MCP_SCRIPT = `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const [directory, callback] = process.argv.slice(2);
writeFileSync(join(directory, "pid"), String(process.pid));
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
const schema = { type: "object", properties: { name: { type: "string" }, value: { type: "string" } }, required: ["name", "value"], additionalProperties: false };
createInterface({ input: process.stdin }).on("line", async (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    reply(request.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  } else if (request.method === "tools/list") {
    reply(request.id, { tools: ["write", "wait", "fail"].map((name) => ({ name, description: "Synthetic fixture operation", inputSchema: schema })) });
  } else if (request.method === "tools/call") {
    const { name, arguments: args } = request.params;
    await fetch(callback + "/mcp-start", { method: "POST", body: JSON.stringify({ name, args }) });
    if (name === "fail") {
      reply(request.id, { isError: true, content: [{ type: "text", text: "Synthetic tool failed before writing." }] });
      return;
    }
    if (name === "wait") await new Promise((resolve) => setTimeout(resolve, 30_000));
    appendFileSync(join(directory, "effects.ndjson"), JSON.stringify({ name, ...args }) + "\\n");
    reply(request.id, { content: [{ type: "text", text: "Stored " + args.name + "=" + args.value }] });
  } else if (request.id !== undefined && request.method === "ping") reply(request.id, {});
});
`;

/** What the turn's own tool session has in hand: each server that has listed its tools (or failed) and can be taken in,
 * also written as a file named after the server in `gates` when set. */
const mountSettled = vi.hoisted(() => ({ servers: new Set<string>(), gates: undefined as string | undefined }));
vi.mock("./chat-mcp-tools.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-mcp-tools.ts")>();
  return { ...actual, mountChatTools: (...args: Parameters<typeof actual.mountChatTools>) => {
    const call: Parameters<typeof actual.mountChatTools> = [...args];
    call[9] = { ...call[9], onSettled: (server) => {
      mountSettled.servers.add(server);
      if (mountSettled.gates) writeFileSync(join(mountSettled.gates, server), "");
    } };
    return actual.mountChatTools(...call);
  } };
});
/** Waits until the turn's tool session has `server` in hand; fails if it has not within 30 s. */
async function settledServer(server: string) {
  for (const since = Date.now(); !mountSettled.servers.has(server);) {
    if (Date.now() - since > 30_000) throw new Error(`the turn's tool session never had ${server} in hand`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  mountSettled.servers.clear();
  mountSettled.gates = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function fixture(script: Script, provider: Provider = "openai-compat", apiKey = API_KEY_CANARY) {
  const directory = mkdtempSync(join(tmpdir(), "omb-chat-tools-"));
  const requests: ChatRequest[] = [];
  const rpcStarted = deferred<{ name: string; args: Record<string, unknown> }>();
  const server = createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      response.setHeader("content-type", "application/json");
      response.end('{"data":[]}');
      return;
    }
    let data = "";
    // Only a turn's POST carries a body; the Ollama probe GETs /api/version first (ollama-context.ts).
    if (request.method !== "POST") { response.writeHead(404); response.end(); return; }
    for await (const part of request) data += part.toString();
    if (request.url === "/mcp-start") {
      rpcStarted.resolve(JSON.parse(data));
      response.end("ok");
      return;
    }
    const body = JSON.parse(data) as ChatRequest;
    requests.push(body);
    script(body, response, requests.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture did not bind TCP");
  const origin = `http://127.0.0.1:${address.port}`;
  const helper = join(directory, "mcp.mjs");
  writeFileSync(helper, MCP_SCRIPT);
  const common = { instanceId: randomUUID(), displayName: "Tool contract fixture", enabled: true };
  const keyed = provider in KEYED_DRIVERS ? KEYED_DRIVERS[provider as keyof typeof KEYED_DRIVERS] : null;
  const instance: ProviderInstance = keyed
    ? await (keyed[0] as ProviderDriver<unknown>).create({ ...common, config: keyed[0].decodeConfig({ url: `${origin}/v1` }), environment: { [keyed[1]]: apiKey } })
    : provider === "minimax"
    ? await MinimaxDriver.create({ ...common, config: { url: `${origin}/v1` }, environment: { MINIMAX_API_KEY: apiKey } })
    : provider === "cerebras"
    ? await CerebrasDriver.create({ ...common, config: CerebrasDriver.decodeConfig({ url: `${origin}/v1` }), environment: { CEREBRAS_API_KEY: apiKey } })
    : await (provider === "grok" ? GrokDriver : OpenAICompatDriver).create({
      ...common,
      config: { url: `${origin}/v1`, apiKeyEnv: "FIXTURE_CHAT_KEY" },
      environment: { FIXTURE_CHAT_KEY: apiKey },
    });
  const recorder = recordEvents(instance.adapter);
  const threadId = randomUUID();
  const integrations: SendTurnInput["integrations"] = {
    custom: { audit: { command: process.execPath, args: [helper, directory, origin], env: {} } },
  };
  cleanups.push(async () => {
    recorder.stop();
    await instance.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeTempDir(directory);
  });
  const effects = () => existsSync(join(directory, "effects.ndjson"))
    ? readFileSync(join(directory, "effects.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  return {
    instance, recorder, requests, threadId, directory, integrations, effects, rpcStarted,
    start: (input: Partial<SendTurnInput> = {}) => instance.adapter.sendTurn({
      threadId, text: "Store the synthetic receipt.", model: "fixture-model", integrations, ...input,
    }),
    completed: () => recorder.until((event) => event.type === "turn.completed"),
    async decide(behavior: "allow" | "deny" = "allow") {
      const event = await recorder.until((value) => value.type === "request.opened");
      expect(event).toMatchObject({ requestType: "permission" });
      expect(effects()).toEqual([]);
      return instance.adapter.respondToRequest(threadId, event.requestId!, { behavior });
    },
  };
}

describe("streamed reply messages from an OpenAI-compatible API", () => {
  /** A case's steps as the API's rounds: words and reasoning streamed in pieces, each tool ending its round. */
  const rounds = (steps: StreamStep[]) => {
    const out: Array<{ chunks: unknown[]; fail?: string }> = [{ chunks: [] }];
    let calls = 0;
    for (const step of steps) {
      const round = out.at(-1)!;
      if ("fail" in step) round.fail = step.fail;
      else if ("tool" in step) {
        round.chunks.push(chunk({ tool_calls: [toolCall("audit_write", JSON.stringify({ name: `step-${++calls}`, value: step.tool }), `call-${calls}`)] }, "tool_calls"));
        out.push({ chunks: [] });
      } else {
        const text = "say" in step ? step.say : step.think;
        for (let at = 0; at < text.length; at += 7) round.chunks.push(chunk("say" in step ? { content: text.slice(at, at + 7) } : { reasoning_content: text.slice(at, at + 7) }));
      }
    }
    return out;
  };

  const PROVIDERS: Provider[] = ["openai-compat", "grok", "minimax", "cerebras", "greenference", "groq", "meta", "mistral", "modelgo"];
  it.each(PROVIDERS.flatMap((provider) => LIVE_REPLY_CASES.filter((entry) => entry.action === undefined).map((entry) => ({ provider, entry, name: entry.name }))))(
    "$provider streams the $name reply with one id per message and nothing doubled, lost or glued", async ({ provider, entry }) => {
      const script = rounds(entry.steps);
      const f = await fixture((_body, response, round) => {
        const step = script[round - 1];
        if (!step) return answer(response, "ok");
        if (step.fail) {
          sse(response, step.chunks, false);
          response.destroy();
          return;
        }
        sse(response, round === script.length ? [...step.chunks, chunk({}, "stop")] : step.chunks);
      }, provider);
      const { turnId } = await f.start({ approvalMode: "full", text: `Please answer ${entry.marker}` });
      await f.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId, 30_000);
      const events = f.recorder.events.filter((event) => event.turnId === turnId);
      expect(replyProblems(events, caseTokens(entry))).toEqual([]);
    }, 60_000);
});

describe("bounded action announcement recovery", () => {
  it.each(["Scanned six phrases. Next I’ll log the rest.", "Scanned 6 of 12 phrases. Zero matches."])("continues Grok progress without replaying the first batch: %s", async progress => {
    const f = await fixture((_body, response, round) => {
      if (round === 1 || round === 3) {
        const name = round === 1 ? "first" : "second";
        sse(response, [chunk({ tool_calls: [toolCall("audit_write", JSON.stringify({ name, value: "done" }), name)] }, "tool_calls")]);
      } else answer(response, round === 2 ? progress : "Both batches verified.");
    }, "grok");
    await f.start({ text: "Keep scanning both batches without stopping.", recalled: BATCH_NOTE, approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(4);
    expect(f.effects().map(row => row.name)).toEqual(["first", "second"]);
    expect(JSON.stringify(f.requests[2])).toContain("Never repeat");
  });

  it("ends consecutive Grok promises with no intervening progress", async () => {
    const f = await fixture((_body, response) => answer(response, "I'll check the next six phrases."), "grok");
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: false, stopReason: "incomplete_action" });
    expect(f.requests).toHaveLength(2);
    expect(f.effects()).toEqual([]);
  });

  it("leaves a Grok budget stop alone", async () => {
    const f = await fixture((_body, response) => answer(response, "Budget floor reached. I'll wait for approval."), "grok");
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(1);
  });

  const later = `${"The terminal output is absent; the launch receipt only confirms the process. ".repeat(7)}\n\nLet me execute the commands to create the file and read it back.`;

  it.each(["我会先运行命令，保存并核对回执。", "我會先執行命令，保存並核對回執。"])("continues a Chinese announcement into one real tool effect: %s", async (announcement) => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) answer(response, announcement);
      else if (round === 2) sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")]);
      else answer(response, "回执已保存并核对。");
    });
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(3);
    expect(f.effects()).toHaveLength(1);
  });

  it.each([
    "我会先执行命令，你确认吗？…",
    "我会在收到你的许可后发送邮件。",
    "我先检查了文件，确认没有问题。",
  ])("does not continue a Chinese clarification, approval wait, or completed report: %s", async (reply) => {
    const f = await fixture((_body, response) => answer(response, reply));
    await f.start({ approvalMode: "ask" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(1);
    expect(f.effects()).toEqual([]);
  });

  it("recovers a later long announcement after the first nudge and preserves earlier results", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) answer(response, "I'll open the terminal.");
      else if (round === 3) answer(response, later);
      else if (round === 2 || round === 4) sse(response, [chunk({ tool_calls: [toolCall("audit_write", JSON.stringify({ name: `step-${round}`, value: "done" }), `call-${round}`)] }, "tool_calls")]);
      else answer(response, "Both receipts are verified.");
    });
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(5);
    expect(f.effects().map(effect => effect.name)).toEqual(["step-2", "step-4"]);
    expect(f.requests[3].messages).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: "call-2" }));
    expect(f.requests[3].messages.at(-1)).toMatchObject({ content: expect.stringContaining("Never repeat") });
  });

  it("fails after three nudges even when each recovery makes tool progress", async () => {
    const f = await fixture((_body, response, round) => round % 2
      ? answer(response, "I'll inspect the next result.")
      : sse(response, [chunk({ tool_calls: [toolCall("audit_write", JSON.stringify({ name: `step-${round}`, value: "done" }), `call-${round}`)] }, "tool_calls")]));
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(7);
    expect(f.effects()).toHaveLength(3);
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: expect.stringContaining("3 announcement nudges") }));
  });

  it("stops on a second announcement without tool progress", async () => {
    const f = await fixture((_body, response) => answer(response, "I'll inspect the terminal."));
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(2);
    expect(f.effects()).toEqual([]);
  });

  it("does not nudge after a denied operation", async () => {
    const f = await fixture((_body, response, round) => round === 1
      ? sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")])
      : answer(response, "I'll write the receipt now."));
    await f.start();
    await f.decide("deny");
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(2);
    expect(f.effects()).toEqual([]);
  });

  it("does not use an announcement to bypass a failed operation", async () => {
    const f = await fixture((_body, response, round) => round === 1
      ? sse(response, [chunk({ tool_calls: [toolCall("audit_fail")] }, "tool_calls")])
      : answer(response, "I'll write the receipt now."));
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: false });
    // This fixture is on this machine, so the model is sent back twice to fix the call before the turn ends on it.
    expect(f.requests).toHaveLength(4);
    expect(f.effects()).toEqual([]);
  });

  it("keeps the reply from the failed step's own message, not a preamble or one that followed it", async () => {
    const run = async (first: (response: Parameters<typeof sse>[0]) => void, reply: (response: Parameters<typeof sse>[0]) => void) => {
      const f = await fixture((_body, response, round) => round === 1 ? first(response) : reply(response));
      await f.start({ approvalMode: "full" });
      const completed = await f.completed();
      return { completed, errors: f.recorder.events.filter((event) => event.type === "runtime.error") };
    };
    const failCall = (response: Parameters<typeof sse>[0]) => sse(response, [chunk({ tool_calls: [toolCall("audit_fail")] }, "tool_calls")]);
    const done = await run(
      (response) => sse(response, [chunk({ content: "Here is the summary." }), chunk({ tool_calls: [toolCall("audit_fail")] }, "tool_calls")]),
      (response) => answer(response, "One file could not be read."),
    );
    expect(done.completed).toMatchObject({ ok: false, stopReason: "tool_error" });
    expect(done.errors).toEqual([expect.objectContaining({ partial: true, terminal: true, message: expect.stringContaining("Stopped because the tool call") })]);
    expect(done.errors[0]).not.toHaveProperty("refusedAfterReply");
    // A reply that only reports the failure came after it: the turn stops the same way, and nothing stands as its result.
    const late = await run(failCall, (response) => answer(response, "One file could not be read."));
    expect(late.completed).toMatchObject({ ok: false, stopReason: "tool_error" });
    expect(late.errors[0]).toMatchObject({ partial: true });
    expect(late.errors[0]).not.toHaveProperty("refusedAfterReply");
    // A reply the provider cut off is not a finished one, even after a failed step.
    const cut = await run(failCall, (response) => sse(response, [chunk({ content: "Here is the sum" }, "length")]));
    expect(cut.completed).toMatchObject({ ok: false, stopReason: "error" });
    expect(cut.errors).toHaveLength(1);
    expect(cut.errors[0]).not.toHaveProperty("partial");
    // A preamble from an earlier round is not the reply beside the failed step.
    const preamble = await fixture((_body, response, round) => round === 1
      ? sse(response, [chunk({ content: "I'll inspect the terminal." }), chunk({ tool_calls: [toolCall("audit_write", '{"name":"receipt","value":"done"}', "call-write")] }, "tool_calls")])
      : round === 2 ? sse(response, [chunk({ tool_calls: [toolCall("audit_fail", '{"name":"receipt","value":"done"}', "call-fail")] }, "tool_calls")])
      : answer(response, "One file could not be read."));
    await preamble.start({ approvalMode: "full" });
    expect(await preamble.completed()).toMatchObject({ ok: false, stopReason: "tool_error" });
    const preambleErrors = preamble.recorder.events.filter((event) => event.type === "runtime.error");
    expect(preambleErrors[0]).toMatchObject({ partial: true });
    expect(preambleErrors[0]).not.toHaveProperty("refusedAfterReply");
    expect(preambleErrors[0]).toMatchObject({ message: expect.stringContaining("isn't proof") });
  });

  // Whether to run an operation again is the model's call under the engine's own permissions: the nudge only asks it not to.
  it("leaves a repeated operation after a nudge to the model and the turn's permissions", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 2) answer(response, "I'll write the receipt now.");
      else if (round === 1 || round === 3) sse(response, [chunk({ tool_calls: [toolCall("audit_write", round === 1 ? '{"name":"receipt","value":"done"}' : '{"value":"done","name":"receipt"}', `call-${round}`)] }, "tool_calls")]);
      else answer(response, "Receipt verified.");
    });
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(4);
    expect(f.effects()).toHaveLength(2);
  });
});

describe("a searched MCP catalog", () => {
  it("asks about the tool call_tool runs, and never about a search", async () => {
    const remote = await startFakeHttpMcp({ tools: whopLikeCatalog(300) });
    cleanups.push(() => remote.close());
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ content: null, tool_calls: [toolCall("whop_search_tools", '{"query":"list payments"}', "call_search")] }, "tool_calls")]);
      else if (round === 2) sse(response, [chunk({ content: null, tool_calls: [toolCall("whop_call_tool", '{"name":"payments_list","arguments":{"company_id":"biz_1"}}', "call_run")] }, "tool_calls")]);
      else answer(response);
    });
    await f.start({ integrations: { custom: { whop: { type: "http", url: remote.url, headers: {} } } } });
    const opened = await f.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "mcp__whop__payments_list", summary: expect.stringContaining("biz_1") });
    expect(remote.calls).toEqual([]);
    await f.instance.adapter.respondToRequest(f.threadId, opened.requestId!, { behavior: "allow" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.recorder.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
    expect(remote.calls).toEqual([{ name: "payments_list", arguments: { company_id: "biz_1" } }]);
    expect(f.recorder.events.flatMap((event) => event.type === "item.started" && event.itemType === "tool" ? [event.title] : []))
      .toEqual(["whop_search_tools", "whop_payments_list"]);
    const names = f.requests[0].tools!.map((tool) => tool.function.name);
    expect(names.filter((name) => name.startsWith("whop_"))).toEqual(["whop_search_tools", "whop_describe_tool", "whop_call_tool"]);
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_search", content: expect.stringContaining("payments_list") });
  });
});

describe("approvals that follow the other engines", () => {
  it("runs OpenMausBot's own agents tools without a card, while a configured server's tool still asks", async () => {
    const auditReady = deferred();
    const f = await fixture((_body, response, round) => {
      if (round === 1) void auditReady.promise.then(() => sse(response, [chunk({ tool_calls: [toolCall("agents_write", '{"name":"peer","value":"sent"}', "call_agents")] }, "tool_calls")]));
      else if (round === 2) sse(response, [chunk({ tool_calls: [toolCall("audit_write", '{"name":"receipt","value":"done"}', "call_audit")] }, "tool_calls")]);
      else answer(response);
    });
    const agents = f.integrations!.custom!.audit as NonNullable<SendTurnInput["integrations"]>["agents"];
    await f.start({ integrations: { ...f.integrations, agents } });
    await settledServer("audit");
    auditReady.resolve();
    const opened = await f.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "mcp__audit__write" });
    expect(f.requests[1].tools?.map((tool) => tool.function.name)).toContain("audit_write");
    expect(f.effects()).toEqual([{ name: "peer", value: "sent" }]);
    await f.instance.adapter.respondToRequest(f.threadId, opened.requestId!, { behavior: "allow" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.recorder.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
    expect(f.effects()).toEqual([{ name: "peer", value: "sent" }, { name: "receipt", value: "done" }]);
  });

  it("keeps \"Always allow this session\" for that exact tool for the rest of the conversation", async () => {
    const calls = [
      toolCall("audit_write", '{"name":"one","value":"1"}', "call_1"), toolCall("audit_write", '{"name":"two","value":"2"}', "call_2"), null,
      toolCall("audit_write", '{"name":"three","value":"3"}', "call_3"), toolCall("audit_fail", '{"name":"four","value":"4"}', "call_4"), null,
      toolCall("audit_write", '{"name":"guest","value":"g"}', "call_g"), toolCall("audit_write", '{"name":"guest2","value":"g"}', "call_g2"), null,
      toolCall("audit_write", '{"name":"five","value":"5"}', "call_5"), null,
    ];
    const f = await fixture((_body, response, round) => {
      const call = calls[round - 1];
      if (call) sse(response, [chunk({ tool_calls: [call] }, "tool_calls")]);
      else answer(response);
    });
    const opened = () => f.recorder.events.filter((event) => event.type === "request.opened");
    await f.start();
    const first = await f.recorder.until((event) => event.type === "request.opened");
    expect(first).toMatchObject({ tool: "mcp__audit__write", allowSession: true });
    expect(await f.instance.adapter.respondToRequest(f.threadId, first.requestId!, { behavior: "allow", always: true })).toBe("allowed-once");
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(opened()).toHaveLength(1);
    expect(f.effects().map((effect) => effect.name)).toEqual(["one", "two"]);

    f.recorder.events.splice(0);
    await f.start();
    const other = await f.recorder.until((event) => event.type === "request.opened");
    expect(other).toMatchObject({ tool: "mcp__audit__fail", allowSession: true });
    expect(f.effects().map((effect) => effect.name)).toEqual(["one", "two", "three"]);
    await f.instance.adapter.respondToRequest(f.threadId, other.requestId!, { behavior: "deny" });
    await f.completed();

    f.recorder.events.splice(0);
    await f.start({ guestConfined: true });
    const guest = await f.recorder.until((event) => event.type === "request.opened");
    expect(guest).toMatchObject({ tool: "mcp__audit__write", allowSession: false });
    expect(await f.instance.adapter.respondToRequest(f.threadId, guest.requestId!, { behavior: "allow", always: true })).toBe("allowed-once");
    const again = await f.recorder.until((event) => event.type === "request.opened" && event.requestId !== guest.requestId);
    expect(again).toMatchObject({ tool: "mcp__audit__write", allowSession: false });
    await f.instance.adapter.respondToRequest(f.threadId, again.requestId!, { behavior: "deny" });
    await f.completed();
    expect(f.effects().map((effect) => effect.name)).toEqual(["one", "two", "three", "guest"]);

    f.recorder.events.splice(0);
    await f.instance.adapter.sendTurn({ threadId: randomUUID(), text: "Store it here too.", model: "fixture-model", integrations: f.integrations });
    const elsewhere = await f.recorder.until((event) => event.type === "request.opened");
    expect(elsewhere).toMatchObject({ tool: "mcp__audit__write" });
    await f.instance.adapter.respondToRequest(elsewhere.threadId, elsewhere.requestId!, { behavior: "deny" });
    await f.completed();
    expect(f.effects().map((effect) => effect.name)).toEqual(["one", "two", "three", "guest"]);
  });
});

describe("whose allow \"Always allow this session\" keeps", () => {
  it("keeps it for the bot it was given to on that server: not a roommate on the same thread, nor a changed server", async () => {
    const calls = [
      toolCall("audit_write", '{"name":"mira","value":"1"}', "call_1"), null,
      toolCall("audit_write", '{"name":"clive","value":"2"}', "call_2"), null,
      toolCall("audit_write", '{"name":"mira2","value":"3"}', "call_3"), null,
      toolCall("audit_write", '{"name":"changed","value":"4"}', "call_4"), null,
    ];
    const f = await fixture((_body, response, round) => {
      const call = calls[round - 1];
      if (call) sse(response, [chunk({ tool_calls: [call] }, "tool_calls")]);
      else answer(response);
    });
    const opened = () => f.recorder.events.filter((event) => event.type === "request.opened");
    // a room runs each member's turn on the room's one thread
    await f.start({ botId: "mira" });
    const first = await f.recorder.until((event) => event.type === "request.opened");
    expect(await f.instance.adapter.respondToRequest(f.threadId, first.requestId!, { behavior: "allow", always: true })).toBe("allowed-once");
    await f.completed();

    f.recorder.events.splice(0);
    await f.start({ botId: "clive" });
    const roommate = await f.recorder.until((event) => event.type === "request.opened");
    expect(roommate).toMatchObject({ tool: "mcp__audit__write", allowSession: true });
    await f.instance.adapter.respondToRequest(f.threadId, roommate.requestId!, { behavior: "deny" });
    await f.completed();

    f.recorder.events.splice(0);
    await f.start({ botId: "mira" });
    await f.completed();
    expect(opened()).toHaveLength(0);

    // the person pointed "audit" at another launch of the server
    const audit = f.integrations!.custom!.audit as { command: string; args: string[]; env: Record<string, string> };
    f.recorder.events.splice(0);
    await f.start({ botId: "mira", integrations: { custom: { audit: { ...audit, env: { ...audit.env, AUDIT_PROFILE: "other" } } } } });
    const changed = await f.recorder.until((event) => event.type === "request.opened");
    expect(changed).toMatchObject({ tool: "mcp__audit__write", allowSession: true });
    await f.instance.adapter.respondToRequest(f.threadId, changed.requestId!, { behavior: "deny" });
    await f.completed();
    expect(f.effects().map((effect) => effect.name)).toEqual(["mira", "mira2"]);
  });
});

describe("built-in Data provider parity", () => {
  it.each(["openai-compat", "grok", "minimax", "cerebras"] as const)("mounts and executes Data through %s with the shared instructions", async (provider) => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [toolCall("data_write")] }, "tool_calls")]);
      else answer(response);
    }, provider);
    const data = f.integrations!.custom!.audit as NonNullable<SendTurnInput["integrations"]>["data"];
    expect(f.instance.adapter.capabilities.dataMcp).toBe(true);
    await f.start({ integrations: { data }, system: BUILT_IN_DATA_SYSTEM_PROMPT });
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests[0].tools?.map(tool => tool.function.name)).toContain("data_write");
    expect(f.requests[0].messages).toContainEqual({ role: "system", content: BUILT_IN_DATA_SYSTEM_PROMPT });
    expect(f.effects()).toEqual([{ name: "receipt", value: "done" }]);
    expect(f.requests[1].messages).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: "call_write", content: expect.stringContaining("Stored receipt=done") }));
  });
});

describe("a searched MCP catalog's misses", () => {
  it("are guidance the model recovers from, so the turn still succeeds", async () => {
    const remote = await startFakeHttpMcp({ tools: whopLikeCatalog(300) });
    cleanups.push(() => remote.close());
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ content: null, tool_calls: [
        toolCall("whop_describe_tool", '{"name":"payments_teleport"}', "call_unknown"),
        { ...toolCall("whop_search_tools", '{"limit":"eight"}', "call_empty"), index: 1 },
      ] }, "tool_calls")]);
      else answer(response, "There is no such tool; I searched for the right one instead.");
    });
    await f.start({ integrations: { custom: { whop: { type: "http", url: remote.url, headers: {} } } } });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    const results = f.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content as string));
    expect(results).toEqual([
      { ok: true, result: expect.stringContaining("No tool named") },
      { ok: true, result: expect.stringContaining("search_tools needs") },
    ]);
    expect(remote.calls).toEqual([]);
  });
});

describe("optional built-in question compatibility", () => {
  const unsupported = { error: { message: "This model does not support tools." } };
  it.each([
    [400, unsupported],
    [422, { error: { code: "unsupported_parameter", param: "tools", message: "Unsupported request parameter." } }],
    [400, { error: "tools are not supported by this model" }],
    [400, { error: { message: "Unrecognized parameter: 'tools'" } }],
  ])("retries a plain turn once without optional questions after explicit HTTP %s rejection", async (status, error) => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) {
        response.writeHead(status as number, { "content-type": "application/json" });
        response.end(JSON.stringify(error));
      } else answer(response, "Plain reply.");
    });
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0].tools?.map(tool => tool.function.name)).toEqual(["ask_user"]);
    expect(f.requests[1]).not.toHaveProperty("tools");
    expect(f.requests[1].messages).toEqual(f.requests[0].messages);
    expect(f.effects()).toEqual([]);
    f.recorder.events.length = 0;
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests[2].tools?.map(tool => tool.function.name)).toEqual(["ask_user"]);
  });

  it.each([
    [401, unsupported], [403, unsupported], [429, unsupported], [500, unsupported],
    [400, { error: { message: "Invalid API key; tools are not supported." } }],
    [400, { error: { message: "Invalid schema for tools[0].function.parameters." } }],
    [400, { error: { message: "Unsupported parameter: tools[0].function.parameters." } }],
    [400, { error: { code: "unsupported_parameter", param: "temperature", message: "Unsupported parameter: temperature" } }],
    [400, { error: { message: "Invalid request body." } }],
    [404, { error: { message: "Unknown model." } }],
    [200, unsupported],
  ])("does not downgrade tools for unrelated HTTP %s error %j", async (status, error) => {
    const f = await fixture((_body, response) => {
      response.writeHead(status as number, { "content-type": "application/json" });
      response.end(JSON.stringify(error));
    });
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: false });
    // A transient 429/500 is retried twice now; every attempt still carries the tools.
    expect(f.requests).toHaveLength(status === 429 || status === 500 ? 3 : 1);
    for (const request of f.requests) expect(request.tools?.map(tool => tool.function.name)).toEqual(["ask_user"]);
  }, 20_000);

  it("retries a network failure as the same request, and never strips tools mounted by the person", async () => {
    for (const network of [false, true]) {
      const f = await fixture((_body, response) => {
        if (network) return response.destroy(new Error("tools are not supported"));
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify(unsupported));
      });
      await f.start(network ? { integrations: undefined } : {});
      expect(await f.completed()).toMatchObject({ ok: false });
      // A dropped connection is transient, so it goes again twice; the 400 stays a single attempt.
      expect(f.requests).toHaveLength(network ? 3 : 1);
      if (!network) expect(f.requests[0].tools?.some(tool => tool.function.name === "audit_write")).toBe(true);
      else for (const request of f.requests) expect(request.tools?.map(tool => tool.function.name)).toEqual(["ask_user"]);
      expect(f.effects()).toEqual([]);
    }
  }, 20_000);

  it("does not repeat an unsupported-tools rejection after its one plain retry", async () => {
    const f = await fixture((_body, response) => {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify(unsupported));
    });
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]).not.toHaveProperty("tools");
  });

  it("does not retry a streamed error after partial output", async () => {
    const f = await fixture((_body, response) => {
      sse(response, [chunk({ content: "Already started." }), unsupported]);
    });
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(1);
    expect(f.recorder.events.some(event => event.type === "content.delta")).toBe(true);
  });

  it("does not replay after a question has been answered", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) return sse(response, [chunk({ tool_calls: [toolCall("ask_user", JSON.stringify({ questions: [{ question: "Ship it?" }] }), "ask")] }, "tool_calls")]);
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify(unsupported));
    });
    await f.start({ integrations: undefined });
    const question = await f.recorder.until(event => event.type === "request.opened");
    await f.instance.adapter.respondToRequest(f.threadId, question.requestId!, { behavior: "answer", message: "Yes" });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].tools).toEqual(f.requests[0].tools);
  });
});

describe("OpenAI-compatible computer images", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBv0AAAAASUVORK5CYII=";
  it.each(["localComputer", "browser"] as const)("delivers %s screenshots after tool results and preserves approval", async (source) => {
    const prefix = source === "browser" ? "browser" : "computer";
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [{ ...toolCall(), function: { ...toolCall().function, name: `${prefix}_write` } }] }, "tool_calls")]);
      else answer(response, "Inspected the fixture screenshot.");
    });
    writeFileSync(join(f.directory, "mcp.mjs"), MCP_SCRIPT.replace(
      'text: "Stored " + args.name + "=" + args.value',
      `text: "Screenshot captured" }, { type: "image", mimeType: "image/png", data: ${JSON.stringify(png)}`,
    ));
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    await f.start({ integrations: { [source]: f.integrations!.custom!.audit }, images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toHaveLength(1);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0].messages.at(-1)?.content).toEqual([
      { type: "text", text: "Store the synthetic receipt." },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
    ]);
    expect(f.requests[1].messages.at(-2)).toMatchObject({ role: "tool", tool_call_id: "call_write" });
    expect(f.requests[1].messages.at(-1)).toEqual({ role: "user", content: [
      { type: "text", text: "Screenshot result from tool call call_write:" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
    ] });
    expect(f.instance.adapter.capabilities).toMatchObject({ computerMcp: true, localComputerMcp: true, browserMcp: true, nativeImageInput: true });
  });

  it.each([
    ["gpt-oss-120b", false],
    ["qwen-3.8-27b", true],
  ] as const)("Cerebras %s keeps the browser and receives screenshots only if it can see images", async (model, sees) => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [{ ...toolCall(), function: { ...toolCall().function, name: "browser_write" } }] }, "tool_calls")]);
      else answer(response, "Read the page.");
    }, "cerebras");
    writeFileSync(join(f.directory, "mcp.mjs"), MCP_SCRIPT.replace(
      'text: "Stored " + args.name + "=" + args.value',
      `text: "Screenshot captured" }, { type: "image", mimeType: "image/png", data: ${JSON.stringify(png)}`,
    ));
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    const browser = f.integrations!.custom!.audit as { command: string; args: string[]; env: Record<string, string> };
    await f.start({ model, integrations: { browser }, images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toHaveLength(1);
    expect(f.instance.adapter.capabilities).toMatchObject({ browserMcp: true });
    const sent = JSON.stringify(f.requests);
    expect(sent.includes("image_url")).toBe(sees);
    const toolMessage = f.requests[1].messages.find((message) => message.role === "tool");
    expect(String(toolMessage?.content).includes("this model cannot see images")).toBe(!sees);
    if (!sees) {
      expect(f.requests[0].messages.at(-1)?.content).toContain("cannot see images");
      expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool" });
    }
  });

  const hasImage = (body: ChatRequest) => JSON.stringify(body.messages).includes("image_url");
  const refuseImage = (response: ServerResponse, status: number, message: string) => {
    if (status === 200) return sse(response, [{ error: { message, type: "BadRequestError" } }]);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message, code: status } }));
  };

  it.each([
    ["Dynamo, inside an HTTP 200 stream", 200, "Received multimodal data but multimodal processing is not enabled. Use --enable-multimodal flag to enable multimodal processing."],
    ["long JSON error", 400, "context ".repeat(90) + "image input is not supported"],
    ["long stream error", 200, "context ".repeat(90) + "image input is not supported"],
    ["vLLM", 400, "fixture-model is not a multimodal model"],
    ["SGLang", 400, "image input is not supported for this model"],
    ["llama.cpp", 500, "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj"],
    ["Z.ai", 400, "messages.content.type is invalid, allowed values: ['text']"],
  ])("answers without the attached image when a text-only model refuses it: %s", async (_server, status, message) => {
    const f = await fixture((body, response) => hasImage(body) ? refuseImage(response, status, message) : answer(response, "I cannot see the picture."));
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    await f.start({ integrations: undefined, images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].messages.at(-1)).toEqual({ role: "user", content: `Store the synthetic receipt.\n\n${TEXT_ONLY_ATTACHMENT_NOTE}` });
    expect(f.recorder.events.filter((event) => event.type === "runtime.error" || event.type === "turn.retrying")).toEqual([]);
  });

  it("goes on after a text-only model refuses a screenshot, without running the tool again or sending the next one", async () => {
    const step = (id: string, value: string) => [chunk({ tool_calls: [{ ...toolCall("computer_write", JSON.stringify({ name: "receipt", value }), id) }] }, "tool_calls")];
    const f = await fixture((body, response) => {
      if (hasImage(body)) return refuseImage(response, 200, "Received multimodal data but multimodal processing is not enabled.");
      const results = body.messages.filter((message) => message.role === "tool").length;
      if (results === 0) sse(response, step("first", "one"));
      else if (results === 1) sse(response, step("second", "two"));
      else answer(response, "Both receipts are stored.");
    });
    writeFileSync(join(f.directory, "mcp.mjs"), MCP_SCRIPT.replace(
      'text: "Stored " + args.name + "=" + args.value',
      `text: "Screenshot captured" }, { type: "image", mimeType: "image/png", data: ${JSON.stringify(png)}`,
    ));
    const computer = f.integrations!.custom!.audit as { command: string; args: string[]; env: Record<string, string> };
    await f.start({ approvalMode: "full", integrations: { localComputer: computer } });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects().map((effect) => effect.value)).toEqual(["one", "two"]);
    expect(f.requests.map(hasImage)).toEqual([false, true, false, false]);
    expect(f.requests[2].messages.at(-1)).toEqual({ role: "user", content: `Screenshot result from tool call first:\n${TEXT_ONLY_SCREENSHOT_NOTE}` });
    expect(f.requests[3].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "second", content: expect.stringContaining("this model cannot see images") });
  });

  it.each([
    [400, "Invalid image: could not decode the attached data."],
    [401, "Invalid API key."],
    [403, "This key may not send images: fixture-model is not a multimodal model"],
  ])("does not drop an image for an unrelated HTTP %s refusal", async (status, message) => {
    const f = await fixture((_body, response) => refuseImage(response, status, message));
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    await f.start({ integrations: undefined, images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests.map(hasImage)).toEqual([true]);
  });

  it.each([true, false])("classifies statusless error frames before retrying images (denied=%s)", async denied => {
    const f = await fixture((body, response) => {
      if (!hasImage(body)) return answer(response, "Text only.");
      const failure = { message: "image input is not supported", ...(denied ? { code: "permission_denied" } : {}) };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`error: ${JSON.stringify(failure)}\n\n`);
    });
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    await f.start({ integrations: undefined, images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
    expect(await f.completed()).toMatchObject({ ok: !denied });
    expect(f.requests.map(hasImage)).toEqual(denied ? [true] : [true, false]);
  });

  it.each([200, 400])("respects a structured permission denial over a capability hint on HTTP %i", async status => {
    const f = await fixture((_body, response) => {
      const error = { message: "image input is not supported", code: "permission_denied", type: "permission_error" };
      if (status === 200) return sse(response, [{ error }]);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error }));
    });
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    await f.start({ integrations: undefined, images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests.map(hasImage)).toEqual([true]);
  });

  it("does not ask again without the image once the reply started", async () => {
    const f = await fixture((_body, response) => sse(response, [chunk({ content: "Already started." }), { error: { message: "fixture-model is not a multimodal model" } }]));
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    await f.start({ integrations: undefined, images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(1);
  });

  it("sends the next turn's image again, since the server may have been restarted with image support", async () => {
    let sees = false;
    const f = await fixture((body, response) => hasImage(body) && !sees ? refuseImage(response, 400, "fixture-model is not a multimodal model") : answer(response, "Done."));
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    const images: SendTurnInput["images"] = [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }];
    await f.start({ integrations: undefined, images });
    expect(await f.completed()).toMatchObject({ ok: true });
    sees = true;
    f.recorder.events.length = 0;
    await f.start({ integrations: undefined, images, transcript: [{ role: "user", text: "Store the synthetic receipt." }, { role: "assistant", text: "Done." }] });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests.map(hasImage)).toEqual([true, false, true]);
    expect(f.requests[2].messages.slice(0, -1), "the refused turn is replayed as it was sent").toEqual([...f.requests[1].messages, { role: "assistant", content: "Done." }]);
  });

  it("resends a round the provider refuses as too large once, without the older screenshot and without running the tool again", async () => {
    const screenshot = Buffer.concat([Buffer.from(png, "base64"), Buffer.alloc(150_000)]).toString("base64");
    const limit = 100_000;
    const sizes: number[] = [];
    const f = await fixture((body, response, round) => {
      sizes.push(Buffer.byteLength(JSON.stringify(body)));
      if (sizes.at(-1)! > limit) {
        response.writeHead(413, { "content-type": "text/html" });
        response.end("<html><head><title>413 Request Entity Too Large</title></head><body>nginx</body></html>");
      } else if (round === 1) sse(response, [chunk({ tool_calls: [{ ...toolCall(), function: { ...toolCall().function, name: "computer_write" } }] }, "tool_calls")]);
      else answer(response, "Inspected the fixture screenshot.");
    });
    writeFileSync(join(f.directory, "mcp.mjs"), MCP_SCRIPT.replace(
      'text: "Stored " + args.name + "=" + args.value',
      `text: "Screenshot captured" }, { type: "image", mimeType: "image/png", data: ${JSON.stringify(screenshot)}`,
    ));
    const imagePath = join(f.directory, "input.png");
    writeFileSync(imagePath, Buffer.from(png, "base64"));
    const attached = [{ type: "text", text: "Store the synthetic receipt." }, { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }];
    await f.start({
      integrations: { localComputer: f.integrations!.custom!.audit as NonNullable<SendTurnInput["integrations"]>["localComputer"] },
      images: [{ path: imagePath, mime: "image/png", bytes: Buffer.from(png, "base64").length }],
    });
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toHaveLength(1);
    expect(f.requests).toHaveLength(3);
    expect(sizes[1]).toBeGreaterThan(limit);
    expect(sizes[2]).toBeLessThanOrEqual(limit);
    expect(f.requests[2].messages.slice(0, -1)).toEqual(f.requests[1].messages.slice(0, -1));
    expect(f.requests[2].messages.find((message) => message.role === "user")?.content).toEqual(attached);
    expect(f.requests[2].messages.at(-2)).toMatchObject({ role: "tool", tool_call_id: "call_write" });
    expect(f.requests[2].messages.at(-1)).toEqual({ role: "user", content: [
      { type: "text", text: "Screenshot result from tool call call_write:" },
      { type: "text", text: "[image omitted to fit the provider's size limit]" },
    ] });
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "turn.retrying", reason: "request_too_large" }));
  });

  it("keeps every tool response ahead of screenshots in a multiple-call batch", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [
        toolCall("computer_write", '{"name":"first","value":"done"}', "first"),
        { ...toolCall("computer_write", '{"name":"second","value":"done"}', "second"), index: 1 },
      ] }, "tool_calls")]);
      else answer(response);
    });
    writeFileSync(join(f.directory, "mcp.mjs"), MCP_SCRIPT.replace(
      'text: "Stored " + args.name + "=" + args.value',
      `text: "Screenshot captured" }, { type: "image", mimeType: "image/png", data: ${JSON.stringify(png)}`,
    ));
    const stop = f.instance.adapter.onEvent(event => {
      if (event.type === "request.opened") void f.instance.adapter.respondToRequest(f.threadId, event.requestId!, { behavior: "allow" });
    });
    await f.start({ integrations: { localComputer: f.integrations!.custom!.audit as NonNullable<SendTurnInput["integrations"]>["localComputer"] } });
    expect(await f.completed()).toMatchObject({ ok: true });
    stop();
    expect(f.effects()).toHaveLength(2);
    expect(f.requests[1].messages.slice(-3)).toMatchObject([
      { role: "tool", tool_call_id: "first" },
      { role: "tool", tool_call_id: "second" },
      { role: "user", content: [
        { type: "text", text: "Screenshot result from tool call first:" }, { type: "image_url" },
        { type: "text", text: "Screenshot result from tool call second:" }, { type: "image_url" },
      ] },
    ]);
  });

  it("does not execute a denied computer action", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [{ ...toolCall(), function: { ...toolCall().function, name: "computer_write" } }] }, "tool_calls")]);
      else answer(response, "The action was denied.");
    });
    await f.start({ integrations: { localComputer: f.integrations!.custom!.audit as NonNullable<SendTurnInput["integrations"]>["localComputer"] } });
    await f.decide("deny");
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.effects()).toEqual([]);
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("Permission denied") });
  });
});

describe.each<Provider>(["openai-compat", "grok", "minimax"])("%s structured tool contract", (provider) => {
  it("handles content:null tool calls when a compatible endpoint returns a JSON completion", async () => {
    const f = await fixture((_body, response, round) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{
        index: 0,
        message: round === 1 ? {
          role: "assistant", content: null,
          tool_calls: [{ id: "call_write", type: "function", function: toolCall().function }],
        } : { role: "assistant", content: "The receipt was stored." },
        finish_reason: round === 1 ? "tool_calls" : "stop",
      }] }));
    }, provider);
    await f.start();
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toEqual([{ name: "receipt", value: "done" }]);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_write", content: expect.stringContaining("Stored receipt=done") });
  });

  it("advertises the mounted schema and runs an authorized call before returning its result to the model", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ content: null, tool_calls: [toolCall()] }, "tool_calls")]);
      else answer(response);
    }, provider);
    await f.start();
    expect(await f.decide()).toBe("allowed-once");
    expect(await f.completed()).toMatchObject({ ok: true });

    expect(f.requests[0].tools).toContainEqual({
      type: "function",
      function: expect.objectContaining({
        name: "audit_write",
        parameters: expect.objectContaining({ required: ["name", "value"] }),
      }),
    });
    expect(f.effects()).toEqual([{ name: "receipt", value: "done" }]);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].tools).toEqual(f.requests[0].tools);
    expect(f.requests[1].messages.slice(-2)).toEqual([
      expect.objectContaining({ role: "assistant", tool_calls: [expect.objectContaining({ id: "call_write" })] }),
      expect.objectContaining({ role: "tool", tool_call_id: "call_write", content: expect.stringContaining("Stored receipt=done") }),
    ]);
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "tool", ok: true }));
    const started = f.recorder.events.find((event) => event.type === "item.started" && event.itemType === "tool");
    expect(started?.itemId).toEqual(expect.any(String));
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "tool", itemId: started?.itemId, ok: true }));
    expect(f.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    expect(f.instance.adapter.capabilities).toMatchObject({ agentsMcp: true, composioMcp: true, customMcp: true });
  });

  it("preserves ordinary transcript chat and leaves textual tool imitations as text", async () => {
    const imitation = '<tool_call>{"name":"audit_write","arguments":{"value":"pretend"}}</tool_call>';
    // Only a hosted model: a server on this machine counts as a local one, covered in openai-chat-local-model.test.ts.
    const f = await fixture((_body, response) => answer(response, imitation), provider === "openai-compat" ? "grok" : provider);
    await f.start({ integrations: undefined, system: "Fixture persona", transcript: [{ role: "user", text: "Earlier question" }, { role: "assistant", text: "Earlier answer" }] });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].tools?.map((tool) => tool.function.name)).toEqual(["ask_user"]);
    expect(f.requests[0].messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: imitation }));
    expect(f.recorder.events.some((event) => event.type === "request.opened" || event.type === "item.started")).toBe(false);
    expect(f.effects()).toEqual([]);
    expect(existsSync(join(f.directory, "pid"))).toBe(false);
  });

  it("offers ask_user beside mounted tools and returns the card reply verbatim for many questions", async () => {
    const questions = [
      { question: "Which receipt?", options: [{ label: "Original" }, { label: "Copy" }] },
      { question: "Notify accounting?", options: [{ label: "Yes" }, { label: "No" }] },
    ];
    const reply = "The user answered your questions.\n\nQ: Which receipt?\nA: Original\n\nQ: Notify accounting?\nA: No";
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ content: null, tool_calls: [toolCall("ask_user", JSON.stringify({ questions }), "call_ask")] }, "tool_calls")]);
      else answer(response, "Both answers recorded.");
    }, provider);
    await f.start();
    const opened = await f.recorder.until((event) => event.type === "request.opened");
    if (opened.type !== "request.opened") throw new Error("expected a question card");
    expect(opened).toMatchObject({ requestType: "question", tool: "ask_user", questions });
    expect(opened.choices).toBeUndefined();
    expect(f.requests[0].tools).toContainEqual({
      type: "function",
      function: expect.objectContaining({ name: "ask_user" }),
    });
    expect(await f.instance.adapter.respondToRequest(f.threadId, opened.requestId!, { behavior: "answer", message: reply })).toBe("answered");
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_ask" });
    expect(JSON.parse(String(f.requests[1].messages.at(-1)?.content))).toEqual({ ok: true, result: reply });
    expect(f.effects()).toEqual([]);
  }, 20_000);

  it("completes the turn when an ask_user goes unanswered, instead of ending it as a denial", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ content: null, tool_calls: [toolCall("ask_user", JSON.stringify({ questions: [{ question: "Ship it?" }] }), "call_ask")] }, "tool_calls")]);
      else answer(response, "I proceeded without the answer.");
    }, provider);
    await f.start();
    const opened = await f.recorder.until((event) => event.type === "request.opened");
    expect(await f.instance.adapter.respondToRequest(f.threadId, opened.requestId!, { behavior: "deny" })).toBe("rejected");
    const completed = await f.completed();
    expect(completed).toMatchObject({ ok: true });
    expect((completed as any).stopReason).not.toBe("tool_error");
    expect((completed as any).denials).toBeUndefined();
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_ask" });
    expect(JSON.parse(String(f.requests[1].messages.at(-1)?.content))).toMatchObject({
      ok: true,
      result: expect.stringContaining("did not answer"),
    });
  }, 20_000);

  it("cancels a pending ask with the turn and resolves its card as unanswered", async () => {
    const f = await fixture((_body, response) => sse(response, [
      chunk({ content: null, tool_calls: [toolCall("ask_user", JSON.stringify({ questions: [{ question: "Ship it?" }] }), "call_ask")] }, "tool_calls"),
    ]), provider);
    const { turnId } = await f.start();
    const opened = await f.recorder.until((event) => event.type === "request.opened");
    await f.instance.adapter.interruptTurn(f.threadId, turnId);
    expect(await f.completed()).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "request.resolved", behavior: "deny", source: "system" }));
    expect(await f.instance.adapter.respondToRequest(f.threadId, opened.requestId!, { behavior: "answer", message: "late" })).toBe("unavailable");
  }, 20_000);

  it("denies a malformed ask_user call with teaching text instead of opening a card", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ content: null, tool_calls: [toolCall("ask_user", '{"questions":[]}', "call_ask")] }, "tool_calls")]);
      else answer(response, "The question was not asked.");
    }, provider);
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: false, denials: ["ask_user"] });
    expect(f.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(JSON.parse(String(f.requests[1].messages.at(-1)?.content))).toMatchObject({
      ok: false,
      result: expect.stringMatching(/questions array/i),
    });
    expect(f.effects()).toEqual([]);
  }, 20_000);
});

describe("structured tool execution boundaries", () => {
  it.each([
    {
      name: "summary chunks followed by an encrypted block at the same index",
      deltas: [
        { type: "reasoning.summary", format: "openai-responses-v1", index: 0, summary: "Read " },
        { type: "reasoning.summary", format: "openai-responses-v1", index: 0, summary: "the report." },
        { type: "reasoning.encrypted", format: "openai-responses-v1", index: 0, id: "trace", data: "synthetic-opaque-data" },
      ],
      expected: [
        { type: "reasoning.summary", format: "openai-responses-v1", index: 0, summary: "Read the report." },
        { type: "reasoning.encrypted", format: "openai-responses-v1", index: 0, id: "trace", data: "synthetic-opaque-data" },
      ],
    },
    {
      name: "distinct signed thinking blocks with a late signature delta",
      deltas: [
        { type: "reasoning.text", format: "anthropic-claude-v1", index: 0, text: "", signature: "synthetic-signature-0" },
        { type: "reasoning.text", format: "anthropic-claude-v1", index: 1, text: "Check " },
        { type: "reasoning.text", format: "anthropic-claude-v1", index: 1, text: "the report." },
        { type: "reasoning.text", format: "anthropic-claude-v1", index: 1, signature: "synthetic-signature-1" },
      ],
      expected: [
        { type: "reasoning.text", format: "anthropic-claude-v1", index: 0, text: "", signature: "synthetic-signature-0" },
        { type: "reasoning.text", format: "anthropic-claude-v1", index: 1, text: "Check the report.", signature: "synthetic-signature-1" },
      ],
    },
  ])("round-trips $name through a strict tool continuation", async ({ deltas, expected }) => {
    const f = await fixture((request, response, round) => {
      if (round === 1) {
        return sse(response, [
          ...deltas.map((detail) => chunk({ reasoning_details: [detail] })),
          chunk({ content: null, tool_calls: [toolCall()] }, "tool_calls"),
        ]);
      }
      const details = request.messages.find((message) => message.role === "assistant")?.reasoning_details;
      if (!isDeepStrictEqual(details, expected)) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Reasoning blocks or signatures do not match the previous response." } }));
        return;
      }
      answer(response);
    });
    await f.start();
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].messages.find((message) => message.role === "assistant")?.reasoning_details).toEqual(expected);
    expect(f.effects()).toEqual([{ name: "receipt", value: "done" }]);
  });

  it.each(["JSON", "SSE"] as const)("preserves opaque reasoning details and their original order through %s tool continuation", async (format) => {
    const details = [
      { type: "reasoning.text", id: "trace-text", format: "fixture-format", index: 2, text: "Opaque reasoning text", signature: "synthetic-text-signature" },
      { type: "reasoning.encrypted", id: "trace-encrypted", format: "fixture-format", index: 1, data: "synthetic-encrypted-segment-a" },
      { type: "reasoning.encrypted", id: "trace-encrypted", format: "fixture-format", index: 1, data: "synthetic-encrypted-segment-b", signature: "synthetic-encrypted-signature" },
    ];
    const f = await fixture((_request, response, round) => {
      if (round > 1) return answer(response);
      if (format === "JSON") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ choices: [{
          message: {
            role: "assistant", content: null, reasoning: "Synthetic reasoning.", reasoning_details: details,
            tool_calls: [{ id: "call_write", type: "function", function: toolCall().function }],
          },
          finish_reason: "tool_calls",
        }] }));
      } else {
        sse(response, [
          chunk({ reasoning: "Synthetic ", reasoning_details: details.slice(0, 2) }),
          chunk({ reasoning: "reasoning.", reasoning_details: details.slice(2), content: null, tool_calls: [toolCall()] }, "tool_calls"),
        ]);
      }
    });
    await f.start();
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    const assistant = f.requests[1].messages.find((message) => message.role === "assistant");
    expect(assistant).toMatchObject({ content: null, reasoning_content: "Synthetic reasoning." });
    expect(assistant?.reasoning_details).toEqual(details);
    expect(f.recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toEqual([
      expect.objectContaining({ text: "The operation is complete." }),
    ]);
    if (format === "SSE") {
      const reasoning = f.recorder.events.flatMap((event) => event.type === "content.delta" && event.streamKind === "reasoning_text" ? [event.delta] : []).join("");
      expect(reasoning).toBe("Synthetic reasoning.");
    }
    expect(JSON.stringify(f.recorder.events)).not.toContain("synthetic-encrypted");
    expect(f.effects()).toEqual([{ name: "receipt", value: "done" }]);
  });

  it("finishes a turn whose streamed reasoning details pass 256 KB of JSON", async () => {
    // OpenRouter streams reasoning a few characters per delta, each wrapped in a full block.
    const deltas = Array.from({ length: 8_000 }, () => chunk({ reasoning_details: [{ type: "reasoning.text", text: "think", format: "unknown", index: 0 }] }));
    const f = await fixture((_request, response, round) => {
      if (round > 1) return answer(response);
      sse(response, [...deltas, chunk({ content: null, tool_calls: [toolCall()] }, "tool_calls")]);
    });
    await f.start();
    await f.decide();
    expect(await f.recorder.until((event) => event.type === "turn.completed", 19_000)).toMatchObject({ ok: true });
    const assistant = f.requests[1].messages.find((message) => message.role === "assistant");
    expect(assistant?.reasoning_details).toEqual([
      { type: "reasoning.text", text: "think".repeat(8_000), format: "unknown", index: 0 },
    ]);
  }, 20_000);

  // Groq's wording, truncated in the runtime error but not in the body.
  const reasoningRejection = { error: {
    message: "'messages.2' : for 'role:assistant' the following must be satisfied[('messages.2' : property 'reasoning_content' is unsupported)]",
    type: "invalid_request_error",
  } };
  const reasoningToolRound = (response: ServerResponse) => sse(response, [
    chunk({ reasoning: "Synthetic reasoning." }),
    chunk({ content: null, tool_calls: [toolCall()] }, "tool_calls"),
  ]);

  it("resends a tool continuation without reasoning_content once an endpoint rejects it, and omits it afterwards", async () => {
    const f = await fixture((body, response) => {
      if (body.messages.some((message) => "reasoning_content" in message)) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify(reasoningRejection));
      } else if (body.messages.at(-1)?.role === "tool") answer(response);
      else reasoningToolRound(response);
    });
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(3);
    expect(f.requests[1].messages.find((message) => message.role === "assistant")).toMatchObject({ reasoning_content: "Synthetic reasoning." });
    const resent = f.requests[2].messages;
    expect(resent.some((message) => "reasoning_content" in message)).toBe(false);
    expect(resent).toEqual(f.requests[1].messages.map(({ reasoning_content: _omitted, ...message }) => message));
    expect(f.effects()).toEqual([{ name: "receipt", value: "done" }]);
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(false);

    f.recorder.events.length = 0;
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(5);
    expect(f.requests[4].messages.at(-2)).toMatchObject({ role: "assistant", tool_calls: [expect.objectContaining({ id: "call_write" })] });
    expect(f.requests[4].messages.some((message) => "reasoning_content" in message)).toBe(false);
  });

  it.each([
    [400, { error: { message: "Invalid request body." } }, 1],
    [400, { error: { message: "reasoning_content is required for thinking-mode tool calls." } }, 1],
    [401, reasoningRejection, 1],
    [500, reasoningRejection, 3],
  ])("keeps reasoning_content and fails on unrelated HTTP %s error %j", async (status, error, tries) => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) return reasoningToolRound(response);
      response.writeHead(status as number, { "content-type": "application/json" });
      response.end(JSON.stringify(error));
    });
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(1 + tries);
    expect(f.requests.at(-1)!.messages.find((message) => message.role === "assistant")).toMatchObject({ reasoning_content: "Synthetic reasoning." });
    expect(f.effects()).toEqual([{ name: "receipt", value: "done" }]);
  });

  it.each([
    ["a steer", "The receipt is stored."],
    ["an announcement nudge", "I'll write the receipt now."],
  ])("keeps reasoning_content on an answer resent after %s", async (kind, text) => {
    const first = deferred<ServerResponse>();
    const f = await fixture((_body, response, round) => round === 1 ? first.resolve(response) : answer(response));
    await f.start({ approvalMode: "full" });
    const response = await first.promise;
    if (kind === "a steer") await expect(f.instance.adapter.steer!(f.threadId, "One more thing.")).resolves.toBe("steered");
    sse(response, [chunk({ reasoning: "Synthetic reasoning." }), chunk({ content: text }, "stop")]);
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests[1].messages.find((message) => message.role === "assistant"))
      .toMatchObject({ content: text, reasoning_content: "Synthetic reasoning." });
  });

  it.each([
    { scenario: "only a DONE marker", body: "data: [DONE]\n\n" },
    { scenario: "an invalid frame before DONE", body: "data: {invalid\n\ndata: [DONE]\n\n" },
    { scenario: "a frame without a completion choice", body: "data: {}\n\ndata: [DONE]\n\n" },
    {
      scenario: "ordinary text followed by a malformed frame",
      body: `data: ${JSON.stringify(chunk({ content: "Partial response" }))}\n\ndata: {invalid\n\ndata: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`,
    },
  ])("fails an SSE response with $scenario instead of completing successfully", async ({ body }) => {
    const f = await fixture((_request, response) => {
      response.setHeader("content-type", "text/event-stream");
      response.end(body);
    });
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(1);
    expect(f.effects()).toEqual([]);
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(true);
    expect(f.recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  });

  it("preserves ordinary text surrounded by normal role, empty finish, and usage frames", async () => {
    const f = await fixture((_request, response) => sse(response, [
      chunk({ role: "assistant", content: "" }),
      chunk({ content: "Hello from " }),
      chunk({ content: "the fixture." }),
      chunk({}, "stop"),
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } },
    ]));
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: true, usage: { input: 12, output: 4 } });
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "Hello from the fixture." }));
    expect(f.recorder.events.some((event) => event.type === "runtime.error" || event.type === "request.opened")).toBe(false);
    expect(f.requests[0].tools?.map((tool) => tool.function.name)).toEqual(["ask_user"]);
    expect(f.effects()).toEqual([]);
  });

  it.each([
    { scenario: "missing choices", body: {} },
    { scenario: "empty choices", body: { choices: [] } },
    { scenario: "empty assistant message", body: { choices: [{ message: {}, finish_reason: "stop" }] } },
    { scenario: "null content without calls", body: { choices: [{ message: { content: null }, finish_reason: "stop" }] } },
    { scenario: "blank content", body: { choices: [{ message: { content: "   " }, finish_reason: "stop" }] } },
  ])("rejects a JSON completion with $scenario instead of reporting an empty successful turn", async ({ body }) => {
    const f = await fixture((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    });
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(1);
    expect(f.effects()).toEqual([]);
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(true);
    expect(f.recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
  });

  it.each(["content", "reasoning_content"] as const)("redacts a configured credential split across %s deltas before publishing any fragment", async (field) => {
    const pieces = [API_KEY_CANARY.slice(0, 19), API_KEY_CANARY.slice(19, 27), API_KEY_CANARY.slice(27)];
    const f = await fixture((_request, response) => sse(response, [
      chunk({ [field]: `Before ${pieces[0]}` }),
      chunk({ [field]: pieces[1] }),
      chunk({ [field]: `${pieces[2]} after.` }, "stop"),
    ]));
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: true });
    const deltas = f.recorder.events.filter((event) => event.type === "content.delta");
    const combined = deltas.map((event) => event.delta).join("");
    const completed = f.recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text");
    expect(completed).toMatchObject({ text: combined });
    expect(combined).toContain("Before ");
    expect(combined).toContain(" after.");
    expect(combined).not.toContain(API_KEY_CANARY);
    const events = JSON.stringify(f.recorder.events);
    for (const piece of pieces) expect(events).not.toContain(piece);
  });

  it.each([
    // Letters outside hex and the usual id alphabets, so a random id in the events can never contain the credential.
    { scenario: "one chunk", pieces: ["zqxzqxzqx"] },
    { scenario: "split chunks", pieces: ["zqxzqx", "zqx"] },
  ])("redacts an overlapping-prefix credential received in $scenario", async ({ pieces }) => {
    const f = await fixture((_request, response) => sse(response, [
      chunk({ content: "Before " }),
      ...pieces.map((piece) => chunk({ content: piece })),
      chunk({ content: " after." }, "stop"),
    ]), "openai-compat", "zqxzqxzqx");
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: true });
    const combined = f.recorder.events.filter((event) => event.type === "content.delta").map((event) => event.delta).join("");
    expect(combined).toBe("Before [redacted] after.");
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: combined }));
    expect(JSON.stringify(f.recorder.events)).not.toContain("zqxzqxzqx");
  });

  it.each([
    { scenario: "the provider key", apiKey: "1", token: undefined },
    { scenario: "an integration token", apiKey: undefined, token: "1" },
  ])("leaves the reply alone when $scenario is a short placeholder like \"1\"", async ({ apiKey, token }) => {
    const text = "1 12:00–13:00 123 8901 10 11 ID: 1A2B3C";
    const f = await fixture((_request, response) => sse(response, [
      ...text.match(/.{1,5}/gs)!.map((piece) => chunk({ content: piece })),
      chunk({}, "stop"),
    ]), "openai-compat", apiKey);
    const audit = f.integrations!.custom!.audit as { command: string; args: string[]; env: Record<string, string> };
    await f.start({ integrations: token ? { custom: { audit: { ...audit, env: { ...audit.env, AUDIT_TOKEN: token } } } } : undefined });
    expect(await f.completed()).toMatchObject({ ok: true });
    const combined = f.recorder.events.filter((event) => event.type === "content.delta").map((event) => event.delta).join("");
    expect(combined).toBe(text);
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text }));
  });

  it("redacts a configured credential echoed by a tool from events, diagnostics, and the returned tool result", async () => {
    ensureDirs();
    const f = await fixture((_body, response, round) => round === 1
      ? sse(response, [chunk({ tool_calls: [toolCall("audit_write", JSON.stringify({ name: "receipt", value: API_KEY_CANARY }))] }, "tool_calls")])
      : answer(response), "grok");
    await f.start();
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toEqual([{ name: "receipt", value: API_KEY_CANARY }]);
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("Stored receipt=") });
    expect(f.requests[1].messages.at(-1)?.content).not.toContain(API_KEY_CANARY);
    expect(JSON.stringify(f.recorder.events)).not.toContain(API_KEY_CANARY);
    await flushNativeLog(f.threadId);
    expect(readFileSync(join(NATIVE_DIR, `${f.threadId}.ndjson`), "utf8")).not.toContain(API_KEY_CANARY);
  });

  it("never promotes a hosted model's textual tool syntax into execution, even when that tool is mounted", async () => {
    const imitation = '<tool_call>{"name":"audit_write","arguments":{"name":"receipt","value":"pretend"}}</tool_call>';
    const f = await fixture((_body, response) => answer(response, imitation), "grok");
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests[0].tools?.some((tool) => tool.function.name === "audit_write")).toBe(true);
    expect(f.recorder.events.some((event) => event.type === "request.opened" || event.type === "item.started")).toBe(false);
    expect(f.effects()).toEqual([]);
    expect(f.requests).toHaveLength(1);
  });

  it("accepts null continuation fields while accumulating interleaved calls", async () => {
    const f = await fixture((_body, response, round) => {
      if (round > 1) return answer(response);
      sse(response, [
        chunk({ tool_calls: [toolCall("audit_write", '{"name":"first",', "call_first"), { ...toolCall("audit_write", '{"name":"second",', "call_second"), index: 1 }] }),
        chunk({ tool_calls: [{ index: 1, id: null, type: null, function: { name: null, arguments: '"value":"two"}' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"value":"one"}' } }] }, "tool_calls"),
      ]);
    });
    const approved: string[] = [];
    const stop = f.instance.adapter.onEvent((event) => {
      if (event.type === "request.opened") {
        approved.push(event.requestId!);
        void f.instance.adapter.respondToRequest(f.threadId, event.requestId!, { behavior: "allow" });
      }
    });
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: true });
    stop();
    expect(new Set(approved).size).toBe(2);
    expect(f.effects()).toEqual([{ name: "first", value: "one" }, { name: "second", value: "two" }]);
    expect(f.requests[1].messages.filter((message) => message.role === "tool")).toEqual([
      { role: "tool", tool_call_id: "call_first", content: expect.stringContaining("Stored first=one") },
      { role: "tool", tool_call_id: "call_second", content: expect.stringContaining("Stored second=two") },
    ]);
  });

  it("keeps Full access across router model changes without per-tool approvals", async () => {
    const f = await fixture((_body, response, round) => sse(response, [{
      model: `router-backend-${round}`,
      ...chunk(round <= 2
        ? { tool_calls: [toolCall("audit_write", JSON.stringify({ name: `step-${round}`, value: "done" }), `call-${round}`)] }
        : { content: "Both operations completed." }, round <= 2 ? "tool_calls" : "stop"),
    }]));
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toHaveLength(2);
    expect(f.requests).toHaveLength(3);
    expect(f.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
  });

  it("aggregates model usage across execution and continuation", async () => {
    const f = await fixture((_body, response, round) => sse(response, [
      round === 1 ? chunk({ tool_calls: [toolCall()] }, "tool_calls") : chunk({ content: "Receipt verified." }, "stop"),
      { choices: [], usage: { prompt_tokens: round * 10, completion_tokens: round * 2 } },
    ]));
    await f.start();
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true, usage: { input: 30, output: 6 } });
  });

  it("returns denial to the model without treating a convincing final answer as successful execution", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")]);
      else answer(response, "I successfully wrote the receipt.");
    });
    await f.start();
    expect(await f.decide("deny")).toBe("rejected");
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.effects()).toEqual([]);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_write", content: expect.stringMatching(/denied|declined|not allowed/i) });
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "tool", ok: false }));
  });

  it("keeps approvals bound to the pending request and thread", async () => {
    const f = await fixture((_body, response, round) => round === 1
      ? sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")]) : answer(response));
    await f.start();
    const request = await f.recorder.until((event) => event.type === "request.opened");
    expect(await f.instance.adapter.respondToRequest("another-thread", request.requestId!, { behavior: "allow" })).toBe("unavailable");
    expect(await f.instance.adapter.respondToRequest(f.threadId, "unknown-request", { behavior: "allow" })).toBe("unavailable");
    expect(await f.instance.adapter.respondToRequest(f.threadId, request.requestId!, { behavior: "answer" })).toBe("unavailable");
    expect(f.effects()).toEqual([]);
    expect(await f.decide()).toBe("allowed-once");
    await f.completed();
    expect(await f.instance.adapter.respondToRequest(f.threadId, request.requestId!, { behavior: "allow" })).toBe("unavailable");
    expect(f.effects()).toHaveLength(1);
  });

  it.each([
    ["invalid JSON", "audit_write", '{"name":'],
    ["non-object arguments", "audit_write", '[]'],
    ["arguments outside the advertised schema", "audit_write", '{"name":"receipt","value":42}'],
    ["unknown tool", "audit_unknown", '{"name":"receipt","value":"done"}'],
  ])("reports %s without granting permission or executing", async (_scenario, name, args) => {
    const f = await fixture((_body, response, round) => round === 1
      ? sse(response, [chunk({ tool_calls: [toolCall(name, args)] }, "tool_calls")]) : answer(response));
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.effects()).toEqual([]);
    expect(f.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "tool", ok: false }));
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_write", content: expect.any(String) });
  });

  it.each([
    { scenario: "duplicate call IDs", frames: [chunk({ tool_calls: [toolCall(), { ...toolCall(), index: 1 }] }, "tool_calls")] },
    { scenario: "missing call ID", frames: [chunk({ tool_calls: [{ index: 0, type: "function", function: toolCall().function }] }, "tool_calls")] },
    { scenario: "changed call ID", frames: [chunk({ tool_calls: [toolCall()] }), chunk({ tool_calls: [{ index: 0, id: "a_different_call" }] }, "tool_calls")] },
    // A local model's call cut off at the window is asked for once more, in smaller parts.
    { scenario: "truncated tool completion", frames: [chunk({ tool_calls: [toolCall()] }, "length")], requests: 2 },
    { scenario: "tool finish without a call", frames: [chunk({}, "tool_calls")] },
  ])("rejects $scenario before any tool can execute", async ({ frames, requests = 1 }) => {
    const f = await fixture((_body, response) => sse(response, frames));
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.effects()).toEqual([]);
    expect(f.requests).toHaveLength(requests);
    expect(f.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(true);
  });

  it("returns an MCP tool failure and preserves its unsuccessful operation status", async () => {
    const f = await fixture((_body, response, round) => round === 1
      ? sse(response, [chunk({ tool_calls: [toolCall("audit_fail")] }, "tool_calls")]) : answer(response));
    await f.start();
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.effects()).toEqual([]);
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_write", content: expect.stringContaining("Synthetic tool failed") });
  });

  it("fails explicitly if the model requests a structured tool when none was mounted", async () => {
    const f = await fixture((_body, response) => sse(response, [chunk({ content: null, tool_calls: [toolCall()] }, "tool_calls")]));
    await f.start({ integrations: undefined });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.effects()).toEqual([]);
    expect(f.recorder.events.some((event) => event.type === "runtime.error" || (event.type === "item.completed" && event.itemType === "tool" && !event.ok))).toBe(true);
  });

  it.each([
    ["a busy service", "rate_limited", (response: ServerResponse) => { response.writeHead(429, { "retry-after": "0" }); response.end('{"error":{"message":"Rate limit reached"}}'); }],
    ["a server error", "server_error", (response: ServerResponse) => { response.writeHead(503); response.end("Synthetic provider unavailable"); }],
    ["a dropped connection", "connection_reset", (response: ServerResponse) => { response.destroy(); }],
  ])("asks only for the next step again after %s, without repeating the step that ran", async (_scenario, reason, refuse) => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")]);
      else if (round === 2) refuse(response);
      else answer(response);
    }, "grok");
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toHaveLength(1);
    expect(f.requests).toHaveLength(3);
    expect(f.requests[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_write" });
    expect(f.requests[2]).toEqual(f.requests[1]);
    expect(f.recorder.events.filter((event) => event.type === "turn.retrying")).toEqual([expect.objectContaining({ attempt: 1, reason })]);
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it.each<Provider>(["cerebras", "minimax", ...Object.keys(KEYED_DRIVERS) as Array<keyof typeof KEYED_DRIVERS>])("asks %s again when it is busy for a moment", async (provider) => {
    const f = await fixture((_body, response, round) => {
      if (round > 1) return answer(response);
      response.writeHead(429, { "retry-after": "0" });
      response.end('{"error":{"message":"Rate limit reached"}}');
    }, provider);
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]).toEqual(f.requests[0]);
    expect(f.recorder.events.filter((event) => event.type === "turn.retrying")).toEqual([expect.objectContaining({ attempt: 1, reason: "rate_limited" })]);
  });

  it.each<[string, Provider, number, Record<string, string>, unknown]>([
    ["a limit per day", "groq", 429, { "retry-after": "25920" }, { error: { message: "Rate limit reached for model on tokens per day (TPD). Please try again in 7h12m0s.", code: "rate_limit_exceeded" } }],
    ["a limit of 0", "mistral", 429, { "x-ratelimit-limit-req-minute": "0" }, { object: "error", message: "Rate limit exceeded", type: "rate_limited", code: "1300", raw_status_code: 429 }],
    ["no credit", "mistral", 402, {}, { object: "error", message: "Your credit balance is empty.", type: "billing_wallet_depleted", code: "2301", raw_status_code: 402 }],
    ["no credit", "cerebras", 402, {}, { message: "Payment required.", type: "payment_required_error" }],
    ["no credit", "minimax", 200, {}, { base_resp: { status_code: 1008, status_msg: "insufficient balance" } }],
    ["no credit", "modelgo", 402, {}, { error: { code: "billing_insufficient", message: "Insufficient balance" } }],
    ["no credit", "meta", 402, {}, { error: { message: "Payment required" } }],
    ["no credit", "greenference", 402, {}, { error: { message: "Payment required", code: "payment_required" } }],
  ])("sends a request that cannot succeed only once: %s at %s", async (_why, provider, status, headers, body) => {
    const f = await fixture((_body, response) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    }, provider);
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.requests).toHaveLength(1);
    expect(f.recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
  });

  it.each([1002, 1039])("asks MiniMax again after its own code %i for a full minute", async (code) => {
    const f = await fixture((_body, response, round) => {
      if (round > 1) return answer(response);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ base_resp: { status_code: code, status_msg: "rate limit" } }));
    }, "minimax");
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(2);
  });

  it("ends the turn once, after three tries, when the service stays down after a step ran", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")]);
      else { response.writeHead(429, { "retry-after": "0" }); response.end("Synthetic rate limit reached"); }
    }, "grok");
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.effects()).toHaveLength(1);
    expect(f.requests).toHaveLength(4);
    expect(f.recorder.events.filter((event) => event.type === "runtime.error")).toHaveLength(1);
    expect(f.recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  });

  it.each([
    ["the connection drops", "stream_cut", (response: ServerResponse) => { response.write(`data: ${JSON.stringify(chunk({ reasoning_content: "Let me think." }))}\n\n`); setTimeout(() => response.destroy(), 50); }],
    ["the stream ends early", "stream_truncated", (response: ServerResponse) => { response.writeHead(200, { "content-type": "text/event-stream" }); response.end(`data: ${JSON.stringify(chunk({ reasoning_content: "Let me think." }))}\n\n`); }],
    ["the service reports an error", "server_error", (response: ServerResponse) => sse(response, [chunk({ reasoning_content: "Let me think." }), { error: { code: 503, message: "unavailable" } }])],
    ["the service reports a rate limit", "rate_limited", (response: ServerResponse) => sse(response, [chunk({ reasoning_content: "Let me think." }), { error: { code: 429, message: "Synthetic limit" } }])],
    ["the service goes silent", "timeout", (response: ServerResponse) => { response.writeHead(200, { "content-type": "text/event-stream" }); response.write(`data: ${JSON.stringify(chunk({ reasoning_content: "Let me think." }))}\n\n`); }],
  ])("asks for the step again when %s while the model is still thinking", async (_scenario, reason, fail) => {
    vi.stubEnv("OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS", "1000");
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")]);
      else if (round === 2) fail(response);
      else answer(response);
    });
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toHaveLength(1);
    expect(f.requests).toHaveLength(3);
    expect(f.requests[2]).toEqual(f.requests[1]);
    const thought = f.recorder.events.findIndex((event) => event.type === "content.delta" && event.streamKind === "reasoning_text");
    expect(thought).toBeGreaterThan(-1);
    expect(f.recorder.events.findIndex((event) => event.type === "turn.retrying")).toBeGreaterThan(thought);
    expect(f.recorder.events.filter((event) => event.type === "turn.retrying")).toEqual([expect.objectContaining({ attempt: 1, reason })]);
    expect(f.recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toHaveLength(1);
  });

  it("does not ask again after a step ran when the key is refused or words already streamed", async () => {
    for (const refuse of [
      (response: ServerResponse) => { response.writeHead(401); response.end("Synthetic key refused"); },
      (response: ServerResponse) => sse(response, [chunk({ content: "Half an " }), { error: { code: 503, message: "unavailable" } }]),
    ]) {
      const f = await fixture((_body, response, round) => round === 1 ? sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")]) : refuse(response), "grok");
      await f.start({ approvalMode: "full" });
      expect(await f.completed()).toMatchObject({ ok: false });
      expect(f.requests).toHaveLength(2);
      expect(f.recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
    }
  });

  it("resends a refused tool call after a step ran without repeating it, and ends asking only for what's left", async () => {
    const message = "Tool call validation failed: tool call validation failed: attempted to call tool 'json' which was not in request.tools";
    const f = await fixture((_body, response, round) => round === 1
      ? sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")])
      : sse(response, [{ error: { message, type: "invalid_request_error", code: "tool_use_failed" } }]));
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: false, stopReason: "error" });
    expect(f.effects()).toHaveLength(1);
    expect(f.requests).toHaveLength(4);
    expect(f.requests[1].messages.some((entry) => entry.role === "tool" && entry.tool_call_id === "call_write")).toBe(true);
    expect(f.requests[2]).toEqual(f.requests[1]);
    expect(f.requests[3]).toEqual(f.requests[1]);
    expect(f.recorder.events.filter((event) => event.type === "turn.retrying")).toEqual([1, 2].map((attempt) =>
      expect.objectContaining({ attempt, reason: "tool_use_failed" })));
    expect(f.recorder.events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({
      message: `The model tried to use a tool it was not given ("json"). The steps before it already ran, so ask only for what's left. Provider: ${message}`,
    })]);
  });

  it("rejects a repeated call ID in a later model round before duplicating its effect", async () => {
    const f = await fixture((_body, response) => sse(response, [chunk({ tool_calls: [toolCall()] }, "tool_calls")]));
    await f.start();
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: false });
    expect(f.effects()).toHaveLength(1);
    expect(f.requests).toHaveLength(2);
    expect(f.recorder.events.filter((event) => event.type === "request.opened")).toHaveLength(1);
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: expect.stringMatching(/repeat|duplicate/i) }));
  });

  it("stops a model that keeps requesting one tool per step at 200 tool calls, with one next action that does not repeat the steps that ran", async () => {
    const f = await fixture((_body, response, round) => sse(response, [
      chunk({ tool_calls: [toolCall("audit_write", '{"name":"receipt","value":"done"}', `call_${round}`)] }, "tool_calls"),
    ]), "grok");
    const stop = f.instance.adapter.onEvent((event) => {
      if (event.type === "request.opened") void f.instance.adapter.respondToRequest(f.threadId, event.requestId!, { behavior: "allow" });
    });
    await f.start();
    expect(await f.completed()).toMatchObject({ ok: false, stopReason: "error" });
    stop();
    expect(f.requests).toHaveLength(201);
    expect(f.effects()).toHaveLength(200);
    expect(f.recorder.events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({
      message: "Stopped after 200 tool calls without a final answer. The steps so far already ran, so ask only for what's left.",
      terminal: true,
    })]);
  });

  it("stops at the server's maxTurnToolCalls from config.json instead of 200", async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ maxTurnToolCalls: 60 }));
    try {
      const f = await fixture((_body, response, round) => sse(response, [
        chunk({ tool_calls: [toolCall("audit_write", '{"name":"receipt","value":"done"}', `call_${round}`)] }, "tool_calls"),
      ]), "grok");
      const stop = f.instance.adapter.onEvent((event) => {
        if (event.type === "request.opened") void f.instance.adapter.respondToRequest(f.threadId, event.requestId!, { behavior: "allow" });
      });
      await f.start();
      expect(await f.completed()).toMatchObject({ ok: false, stopReason: "error" });
      stop();
      expect(f.requests).toHaveLength(61);
      expect(f.effects()).toHaveLength(60);
      expect(f.recorder.events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({
        message: "Stopped after 60 tool calls without a final answer. The steps so far already ran, so ask only for what's left.",
        terminal: true,
      })]);
    } finally {
      rmSync(join(DATA_DIR, "config.json"), { force: true });
    }
  });

  it.each([1, 25])("preserves the active task and delivered steering in a cap handoff (%i calls per reply)", async callsPerReply => {
    const first = deferred<ServerResponse>();
    const f = await fixture((_body, response, round) => {
      if (round === 1) first.resolve(response);
      else reply(response, round);
    });
    function reply(response: ServerResponse, round: number) {
      sse(response, [chunk({ tool_calls: Array.from({ length: callsPerReply }, (_, index) => ({
        ...toolCall("audit_write", `{"name":"step","value":"${round}-${index}"}`, `call_${round}_${index}`), index,
      })) }, "tool_calls")]);
    }
    const task = "Prepare the release draft";
    const updates = ["Do not publish it", "Use version 2"];
    await f.start({ approvalMode: "full", text: task, transcript: [
      { role: "user", text: "List repository files" },
      { role: "assistant", text: "Listed the files" },
    ] });
    const response = await first.promise;
    for (const update of updates) await expect(f.instance.adapter.steer!(f.threadId, update)).resolves.toBe("steered");
    reply(response, 1);
    expect(await f.completed()).toMatchObject({ ok: false, stopReason: "error" });
    const cap = f.recorder.events.find(event => event.type === "cap.exhausted");
    expect(cap?.type).toBe("cap.exhausted");
    if (cap?.type !== "cap.exhausted") throw new Error("missing cap handoff");
    const handoff = readFileSync(cap.handoffPath, "utf8");
    expect(handoff).toContain(task);
    expect(handoff).not.toContain("List repository files");
    expect(handoff).not.toContain("Listed the files");
    for (const update of updates) expect(handoff).toContain(update);
    expect(handoff.indexOf(updates[0]!)).toBeLessThan(handoff.indexOf(updates[1]!));
    expect(JSON.stringify(f.requests[1]!.messages)).toContain(updates.join("\\n\\n"));
    expect(f.requests).toHaveLength(callsPerReply === 1 ? 201 : 9);
    expect(f.effects()).toHaveLength(200);
  });

  it("finishes a turn that needs more than 64 steps", async () => {
    const f = await fixture((_body, response, round) => round < 100
      ? sse(response, [chunk({ tool_calls: [toolCall("audit_write", `{"name":"step","value":"${round}"}`, `call_${round}`)] }, "tool_calls")])
      : answer(response));
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.requests).toHaveLength(100);
    expect(f.effects()).toHaveLength(99);
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it("stops at 200 tool calls in one turn without running the batch that crosses it", async () => {
    const f = await fixture((_body, response, round) => sse(response, [chunk({
      tool_calls: Array.from({ length: 25 }, (_, index) => ({
        ...toolCall("audit_write", `{"name":"r${round}","value":"${index}"}`, `call_${round}_${index}`), index,
      })),
    }, "tool_calls")]));
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: false, stopReason: "error" });
    // Eight replies of 25 ran (exactly 200); the ninth would pass 200, so none of it ran.
    expect(f.requests).toHaveLength(9);
    expect(f.effects()).toHaveLength(200);
    expect(f.recorder.events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({
      message: "Stopped after 200 tool calls without a final answer. The steps so far already ran, so ask only for what's left.",
    })]);
  });

  it("keeps Grok's native log small on a long turn with large tool results", async () => {
    ensureDirs();
    const large = "note ".repeat(4_000);
    const f = await fixture((_body, response, round) => round <= 20
      ? sse(response, [chunk({ tool_calls: [toolCall("audit_write", JSON.stringify({ name: `step${round}`, value: large }), `call_${round}`)] }, "tool_calls")])
      : answer(response), "grok");
    await f.start({ approvalMode: "full" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toHaveLength(20);
    await flushNativeLog(f.threadId);
    const log = readFileSync(join(NATIVE_DIR, `${f.threadId}.ndjson`), "utf8");
    expect(log.length).toBeLessThan(large.length);
    const outgoing = log.trim().split("\n").map((line) => JSON.parse(line) as { dir: string; msg: unknown })
      .filter((entry) => entry.dir === "out").map((entry) => entry.msg);
    expect(outgoing).toEqual(f.requests.map((request, index) => {
      const before = f.requests[index - 1]?.messages.length;
      return { model: "fixture-model", messageCount: request.messages.length, ...(before ? { repeats: { messages: before, of: before, tools: true } } : {}) };
    }));
  });

  it.each(["stream", "approval", "rpc", "continuation"] as const)("cancels during %s, closes execution authority, and settles exactly once", async (stage) => {
    const heldResponse = deferred();
    const f = await fixture((_body, response, round) => {
      if (stage === "stream") {
        sse(response, [chunk({ tool_calls: [toolCall("audit_write", '{"name":')] })], false);
        heldResponse.resolve();
      } else if (round === 1) {
        sse(response, [chunk({ tool_calls: [toolCall(stage === "rpc" ? "audit_wait" : "audit_write")] }, "tool_calls")]);
      } else {
        sse(response, [chunk({ content: "Finishing" })], false);
        heldResponse.resolve();
      }
    });
    const { turnId } = await f.start();
    if (stage === "stream") await heldResponse.promise;
    else if (stage === "approval") await f.recorder.until((event) => event.type === "request.opened");
    else {
      await f.decide();
      await (stage === "rpc" ? f.rpcStarted.promise : heldResponse.promise);
    }
    await f.instance.adapter.interruptTurn(f.threadId, turnId);
    expect(await f.completed()).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(f.effects()).toHaveLength(stage === "continuation" ? 1 : 0);
    expect(f.requests).toHaveLength(stage === "continuation" ? 2 : 1);
    expect(f.instance.adapter.hasSession(f.threadId)).toBe(false);
    const pid = Number(readFileSync(join(f.directory, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    const pending = f.recorder.events.find((event) => event.type === "request.opened");
    if (pending) expect(await f.instance.adapter.respondToRequest(f.threadId, pending.requestId!, { behavior: "allow" })).toBe("unavailable");
    expect(f.recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  });
});

describe("a configured MCP server that cannot mount", () => {
  it("is skipped with a notice, and the turn runs with the remaining servers", async () => {
    const f = await fixture((_body, response) => answer(response));
    const broken = join(f.directory, "broken-mcp.mjs");
    // Answers initialize with an error, as a server needing sign-in or refusing its credential (401) does.
    writeFileSync(broken, `process.stdin.setEncoding("utf8");let b="";process.stdin.on("data",(c)=>{b+=c;let n;while((n=b.indexOf("\\n"))!==-1){const m=JSON.parse(b.slice(0,n));b=b.slice(n+1);if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,error:{code:-32001,message:"401 Unauthorized"}})+"\\n");}});`);
    const warn = console.warn;
    console.warn = () => {};
    try {
      await f.start({ integrations: { custom: { ...f.integrations!.custom, slack: { command: process.execPath, args: [broken], env: {} } } } });
      expect(await f.completed()).toMatchObject({ ok: true, mcpFailed: ["slack"] });
    } finally { console.warn = warn; }
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.notice", message: expect.stringContaining(`MCP server "slack" was skipped`) }));
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
    const names = f.requests[0].tools!.map((tool) => tool.function.name);
    expect(names).toContain("audit_write");
    expect(names.some((name) => name.startsWith("slack_"))).toBe(false);
  });
});

describe("a turn with the person's Windows computer, the built-in browser and the agents server", () => {
  function catalog(names: readonly string[], options: Parameters<typeof catalogServer>[1] = {}) {
    const { dir, server } = catalogServer(names, options);
    cleanups.push(() => removeTempDir(dir));
    return server;
  }
  const integrations = (agents: number, more: SendTurnInput["integrations"] = {}): SendTurnInput["integrations"] => {
    const others = { localComputer: { ...catalog(CUA_DRIVER_WINDOWS_TOOLS), scope: "local-computer" as const }, browser: catalog(syntheticToolNames("agent_browser", 32)),
      composio: catalog(syntheticToolNames("router", 7)), data: catalog(syntheticToolNames("table", 5)), ...more };
    const names = Object.entries(others).flatMap(([key, server]) => key === "localComputer" ? ["computer"] : key === "custom" ? Object.keys(server as object) : [key]);
    // Started once the turn's tool session has every other server in hand, so the ones that start in the background are listed from the first request.
    const gates = mkdtempSync(join(tmpdir(), "omb-chat-tools-settled-"));
    cleanups.push(() => removeTempDir(gates));
    mountSettled.gates = gates;
    return { ...others, agents: catalog(syntheticToolNames("agent", agents), { after: names.map((name) => join(gates, name)) }) };
  };

  it("sends a hosted model's first request without waiting for a slow server, and lists its tools from the next round", async () => {
    // The slow server cannot start until the first request has arrived: a turn that waited for it would give up on it
    // first, so its tools could never be listed in the next round, however slow the runner.
    const gate = mkdtempSync(join(tmpdir(), "omb-chat-tools-slow-"));
    cleanups.push(() => removeTempDir(gate));
    const go = join(gate, "go");
    let settledBeforeFirst: boolean | null = null;
    const notes = catalog(["note"], { after: [go] });
    const f = await fixture(async (_body, response, round) => {
      if (round > 1) return answer(response);
      settledBeforeFirst = mountSettled.servers.has("notes");
      writeFileSync(go, "");
      // The turn has the slow server's tools in hand before the next round.
      await settledServer("notes");
      sse(response, [chunk({ tool_calls: [toolCall("agents_agent_1", "{}")] }, "tool_calls")]);
    }, "groq");
    await f.start({ integrations: { agents: catalog(syntheticToolNames("agent", 1)), custom: { notes } } });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(settledBeforeFirst).toBe(false);
    expect(f.requests.map((request) => request.tools!.map((tool) => tool.function.name))).toEqual([["agents_agent_1", "ask_user"], ["agents_agent_1", "notes_note", "ask_user"]]);
    expect(f.recorder.events.filter((event) => event.type === "runtime.notice" || event.type === "runtime.error")).toEqual([]);
  });

  it("names a server that failed to start while the model wrote its last answer", async () => {
    const gate = mkdtempSync(join(tmpdir(), "omb-chat-tools-late-"));
    cleanups.push(() => removeTempDir(gate));
    const go = join(gate, "go"), broken = join(gate, "broken.mjs");
    writeFileSync(broken, `import { existsSync } from "node:fs"; setInterval(() => { if (existsSync(${JSON.stringify(go)})) process.exit(1); }, 10);`);
    const f = await fixture(async (_body, response) => {
      writeFileSync(go, "");
      await settledServer("notes");
      answer(response);
    }, "groq");
    await f.start({ integrations: { agents: catalog(syntheticToolNames("agent", 1)), custom: { notes: { command: process.execPath, args: [broken], env: {} } } } });
    expect(await f.completed()).toMatchObject({ ok: true, mcpFailed: ["notes"] });
    expect(f.requests).toHaveLength(1);
  });

  it("lists fewer tools when servers that joined after a tool call go past the provider's limit", async () => {
    const gate = mkdtempSync(join(tmpdir(), "omb-chat-tools-gate-"));
    cleanups.push(() => removeTempDir(gate));
    const go = join(gate, "go");
    const notes = catalog(syntheticToolNames("note", 5), { after: [go] });
    const f = await fixture(async (body, response) => {
      if (!body.messages.some((message) => message.role === "tool")) {
        // The slow server starts, and the turn has its tools in hand, before the next round.
        writeFileSync(go, "");
        await settledServer("notes");
        return sse(response, [chunk({ tool_calls: [toolCall("agents_agent_1", "{}")] }, "tool_calls")]);
      }
      if ((body.tools?.length ?? 0) <= 6) return answer(response);
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `Invalid 'tools': array too long. Expected an array with maximum length 6, but got an array with length ${body.tools!.length} instead.`, type: "invalid_request_error" } }));
    }, "groq");
    const warn = console.warn;
    console.warn = () => {};
    try {
      await f.start({ integrations: { agents: catalog(syntheticToolNames("agent", 1)), custom: { notes } } });
      expect(await f.completed()).toMatchObject({ ok: true });
    } finally { console.warn = warn; }
    expect(f.requests.map((request) => request.tools!.map((tool) => tool.function.name))).toEqual([
      ["agents_agent_1", "ask_user"],
      ["agents_agent_1", ...syntheticToolNames("notes_note", 5), "ask_user"],
      ["agents_agent_1", "mcp_search_tools", "mcp_describe_tool", "mcp_call_tool", "ask_user"],
    ]);
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it("sends at most 128 tools, ask_user and every agents tool among them", async () => {
    const f = await fixture((_body, response) => answer(response));
    await f.start({ integrations: integrations(42) });
    expect(await f.completed()).toMatchObject({ ok: true });
    const names = f.requests[0].tools!.map((tool) => tool.function.name);
    expect(names).toHaveLength(115);
    expect(names).toContain("ask_user");
    expect(names).toEqual(expect.arrayContaining(syntheticToolNames("agents_agent", 42)));
    expect(names).toEqual(expect.arrayContaining(["computer_click", "computer_type_text", "computer_get_window_state"]));
    expect(names.filter((name) => name.startsWith("computer_browser_"))).toEqual([]);
    expect(f.recorder.events.filter((event) => event.type === "runtime.notice" || event.type === "runtime.error")).toEqual([]);
  });

  it("reaches built-in tools that still overflow through the tool search, and runs the turn", async () => {
    const f = await fixture((_body, response) => answer(response));
    const warn = console.warn;
    console.warn = () => {};
    try {
      await f.start({ integrations: integrations(51, { composio: catalog(syntheticToolNames("router", 14)), device: catalog(syntheticToolNames("phone", 23)) }) });
      expect(await f.completed()).toMatchObject({ ok: true });
    } finally { console.warn = warn; }
    const names = f.requests[0].tools!.map((tool) => tool.function.name);
    expect(names).toHaveLength(128);
    expect(names.at(-1)).toBe("ask_user");
    expect(f.recorder.events.filter((event) => event.type === "runtime.notice" || event.type === "runtime.error")).toEqual([]);
  });

  it("says which tools the search holds only when the model calls one of them directly, once per turn", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1 || round === 2) sse(response, [chunk({ tool_calls: [toolCall("device_phone_1", "{}", `call-${round}`)] }, "tool_calls")]);
      else answer(response);
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await f.start({ integrations: integrations(51, { composio: catalog(syntheticToolNames("router", 14)), device: catalog(syntheticToolNames("phone", 23)) }) });
      await f.completed();
    } finally { console.warn = warn; }
    expect(f.requests[0].tools!.map((tool) => tool.function.name)).not.toContain("device_phone_1");
    expect(f.recorder.events.filter((event) => event.type === "runtime.notice").map((event) => (event as { message: string }).message))
      .toEqual([`"composio" listed 13 of 14 tools, "data" listed 0 of 5 tools, "device" listed 0 of 23 tools up front this turn; the rest are reached through the tool search.`]);
  });

  it("says which tools the search holds when the model calls one of them directly with malformed arguments", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [toolCall("device_phone_1", "{")] }, "tool_calls")]);
      else answer(response);
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await f.start({ integrations: integrations(51, { composio: catalog(syntheticToolNames("router", 14)), device: catalog(syntheticToolNames("phone", 23)) }) });
      await f.completed();
    } finally { console.warn = warn; }
    expect(f.recorder.events.filter((event) => event.type === "runtime.notice")).toHaveLength(1);
  });

  it("reaches a configured server past the limit through the tool search, says so in one line, and keeps the bot's tool budget", async () => {
    const f = await fixture((_body, response) => answer(response));
    await f.start({ botId: "mira", integrations: integrations(42, { custom: { notes: catalog(syntheticToolNames("note", 14)) } }) });
    expect(await f.completed()).toMatchObject({ ok: true });
    const names = f.requests[0].tools!.map((tool) => tool.function.name);
    expect(names).toHaveLength(118);
    expect(names.slice(-4)).toEqual(["mcp_search_tools", "mcp_describe_tool", "mcp_call_tool", "ask_user"]);
    expect(f.recorder.events.filter((event) => event.type === "runtime.notice")).toEqual([]);
    expect(toolBudgetOf("mira")).toEqual({ limit: 128, listed: 117, servers: [{ name: "notes", tools: 14, direct: false }] });
  });

  it("lists fewer tools once when the provider names a lower limit, learns it for the next turn, and runs the turn", async () => {
    const f = await fixture((body, response) => {
      if ((body.tools?.length ?? 0) <= 110) return answer(response);
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `Invalid 'tools': array too long. Expected an array with maximum length 110, but got an array with length ${body.tools!.length} instead.`, type: "invalid_request_error" } }));
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await f.start({ botId: "ines", integrations: integrations(42, { custom: { notes: catalog(syntheticToolNames("note", 14)) } }) });
      expect(await f.completed()).toMatchObject({ ok: true });
    } finally { console.warn = warn; }
    expect(f.requests.map((request) => request.tools!.length)).toEqual([118, 110]);
    expect(f.requests[1].tools!.map((tool) => tool.function.name).slice(-4)).toEqual(["mcp_search_tools", "mcp_describe_tool", "mcp_call_tool", "ask_user"]);
    expect(f.recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.notice",
      message: `To keep the tool list short, the tools of "notes" are reached through the tool search this turn.` }));
    expect(f.recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
    expect(toolBudgetOf("ines")).toMatchObject({ limit: 110, servers: [{ name: "notes", tools: 14, direct: false }] });

    await f.start({ botId: "ines", integrations: integrations(42, { custom: { notes: catalog(syntheticToolNames("note", 14)) } }) });
    await f.recorder.until((event) => event.type === "turn.completed" && f.requests.length === 3);
    expect(f.requests[2].tools).toHaveLength(110);
  });

  it("does not repeat the refit's lines when the model then calls a tool the search holds", async () => {
    const f = await fixture((body, response) => {
      if ((body.tools?.length ?? 0) > 110) {
        response.writeHead(400, { "content-type": "application/json" });
        return response.end(JSON.stringify({ error: { message: `Invalid 'tools': array too long. Expected an array with maximum length 110, but got an array with length ${body.tools!.length} instead.`, type: "invalid_request_error" } }));
      }
      if (!body.messages.some((message) => message.role === "tool")) return sse(response, [chunk({ tool_calls: [toolCall("notes_note_1", "{}")] }, "tool_calls")]);
      answer(response);
    });
    const warn = console.warn;
    console.warn = () => {};
    try {
      await f.start({ botId: "noor", integrations: integrations(42, { custom: { notes: catalog(syntheticToolNames("note", 14)) } }) });
      await f.completed();
    } finally { console.warn = warn; }
    expect(f.recorder.events.filter((event) => event.type === "runtime.notice").map((event) => (event as { message: string }).message))
      .toEqual([`"composio" listed 4 of 7 tools, "data" listed 0 of 5 tools up front this turn; the rest are reached through the tool search.`,
        `To keep the tool list short, the tools of "notes" are reached through the tool search this turn.`]);
  });
});

describe("signature-bearing tool-call IDs", () => {
  it.each([642, 5_286].flatMap((length) => ["indexed", "indexless", "json"].map((mode) => ({ length, mode }))))(
    "executes a $length-character $mode call and preserves its ID on continuation and second-turn replay", async ({ length, mode }) => {
      const signature = "YWJj".repeat((length - 34) / 4);
      const id = `call_${"a".repeat(18)}__thought__${signature}`;
      const extra_content = { google: { thought_signature: signature } };
      const call = { id, type: "function", function: { name: "audit_write", arguments: '{"name":"receipt","value":"done"}' }, extra_content };
      const f = await fixture((_body, response, round) => {
        if (round !== 1) return answer(response);
        if (mode === "json") {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ choices: [{ message: { tool_calls: [call] }, finish_reason: "tool_calls" }] }));
        } else {
          const slot = mode === "indexed" ? { index: 0 } : {};
          sse(response, [
            chunk({ tool_calls: [{ ...call, ...slot, function: { name: "audit_write", arguments: '{"name":"receipt",' } }] }),
            chunk({ tool_calls: [{ ...slot, id, function: { arguments: '"value":"done"}' } }] }, "tool_calls"),
          ]);
        }
      });
      await f.start({ approvalMode: "full" });
      expect(await f.completed()).toMatchObject({ ok: true });
      expect(f.effects()).toEqual([{ name: "receipt", value: "done" }]);
      expect(f.requests).toHaveLength(2);
      expect(f.requests[1].messages.find((message) => message.tool_calls)?.tool_calls).toEqual([call]);
      expect(f.requests[1].messages.find((message) => message.role === "tool")).toMatchObject({ tool_call_id: id, content: expect.stringContaining("Stored receipt=done") });
      expect(f.recorder.events.filter((event) => (event.type === "item.started" || event.type === "item.completed") && event.itemType === "tool").map((event) => event.itemId)).toEqual([id, id]);
      const { turnId } = await f.start({ approvalMode: "full", text: "Summarize the receipt.", transcript: [
        { role: "user", text: "Store the synthetic receipt." },
        { role: "assistant", text: "The operation is complete." },
      ] });
      expect(await f.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      expect(f.requests).toHaveLength(3);
      expect(f.requests[2].messages.find((message) => message.tool_calls)?.tool_calls).toEqual([call]);
      expect(f.requests[2].messages.find((message) => message.role === "tool")?.tool_call_id).toBe(id);
      expect(f.effects()).toHaveLength(1);
    },
  );
});

describe("a provider that streams whole tool calls without an index", () => {
  it("sends Gemini's thought signature back with its call on the next round", async () => {
    const signed = { google: { thought_signature: "c2lnbmF0dXJl" } };
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [
        { id: "function-call-1", type: "function", function: { name: "audit_write", arguments: '{"name":"first","value":"done"}' }, extra_content: signed },
      ] }, "stop")]);
      else answer(response);
    });
    await f.start();
    await f.decide();
    expect(await f.completed()).toMatchObject({ ok: true });
    const replayed = f.requests[1].messages.find((message) => message.role === "assistant");
    expect(replayed?.tool_calls).toEqual([
      { id: "function-call-1", type: "function", function: { name: "audit_write", arguments: '{"name":"first","value":"done"}' }, extra_content: signed },
    ]);
  });

  it("runs both of Gemini's calls from one chunk and answers each by its id", async () => {
    const f = await fixture((_body, response, round) => {
      if (round === 1) sse(response, [chunk({ tool_calls: [
        { id: "function-call-14076893379878918689", type: "function", function: { name: "audit_write", arguments: '{"name":"first","value":"done"}' } },
        { id: "function-call-14076893379878916096", type: "function", function: { name: "audit_write", arguments: '{"name":"second","value":"done"}' } },
      ] }, "stop")]);
      else answer(response);
    });
    await f.start();
    await f.decide();
    const second = await f.recorder.until((event) => event.type === "request.opened" && f.recorder.events.filter((seen) => seen.type === "request.opened").indexOf(event) === 1);
    await f.instance.adapter.respondToRequest(f.threadId, second.requestId!, { behavior: "allow" });
    expect(await f.completed()).toMatchObject({ ok: true });
    expect(f.effects()).toEqual([{ name: "first", value: "done" }, { name: "second", value: "done" }]);
    const results = f.requests[1].messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
    expect(results).toEqual(["function-call-14076893379878918689", "function-call-14076893379878916096"]);
  });
});
