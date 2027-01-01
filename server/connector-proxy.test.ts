import { createServer, type RequestListener, type Server } from "node:http";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { Ajv } from "ajv";
import { afterEach, describe, expect, it } from "vitest";

import { createPageSchema } from "./testing/oversized-tool-schema.ts";
import { schemaBytes, TOOL_SCHEMA_PROFILE_ENV } from "./tool-schema-profile.ts";
import { TOOL_LIMIT_ENV } from "./tool-count-limit.ts";

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "connector-proxy.ts");
/** What the bridge lists when the connected-apps service does not answer discovery. */
const SERVICE_TOOLS = ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS", "COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_MANAGE_CONNECTIONS"];
let child: ChildProcessWithoutNullStreams | null = null;
let server: Server | null = null;

async function listen(handler: RequestListener) {
  server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  return `http://127.0.0.1:${address.port}`;
}

function start(env: Record<string, string>) {
  child = spawn(process.execPath, ["--experimental-strip-types", ENTRY], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  return readline.createInterface({ input: child.stdout });
}

function nextJson(lines: readline.Interface) {
  return new Promise<Record<string, any>>((resolve, reject) => {
    lines.once("line", (line) => {
      try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
    });
  });
}

afterEach(async () => {
  child?.kill("SIGKILL");
  child = null;
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

describe("connector MCP bridge", () => {
  it("rejects unsafe numeric literals before forwarding calls and accepts the next safe request", async () => {
    const calls: unknown[] = [];
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const rpc = JSON.parse(body);
        calls.push(rpc.params.arguments);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "accepted" }] } }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    const unsafe = [
      '{"id":9007199254740993}',
      '{"id":-9007199254740993}',
      '{"tools":[{"arguments":{"amount":1e400}}]}',
      '{"tools":[{"arguments":{"amount":1e-400}}]}',
      '{"amount":1.0000000000000001}',
      '9007199254740993',
    ];
    for (const [index, args] of unsafe.entries()) {
      const reply = nextJson(lines);
      child!.stdin.write(`{"jsonrpc":"2.0","id":${index},"method":"tools/call","params":{"name":"FIXTURE_NUMBER","arguments":${args}}}\n`);
      const refused = await reply;
      expect(refused.id).toBe(index);
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content[0].text).toMatch(/not sent.*numeric literal/);
      expect(calls).toEqual([]);
    }
    const safe = { id: "9007199254740993", values: [Number.MAX_SAFE_INTEGER, -0.125, 1e-7, 42], code: "1e400" };
    const reply = nextJson(lines);
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "FIXTURE_NUMBER", arguments: safe } })}\n`);
    expect((await reply).result.isError).toBeUndefined();
    expect(calls).toEqual([safe]);
    const metadataReply = nextJson(lines);
    child!.stdin.write('{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"FIXTURE_NUMBER","arguments":{"value":42},"_meta":{"arguments":{"limit":1e400}}}}\n');
    expect((await metadataReply).result.isError).toBeUndefined();
    expect(calls).toEqual([safe, { value: 42 }]);
  });

  it("turns agent connection requests into authenticated chat-card requests", async () => {
    let received: any = null;
    const harness = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        received = { authorization: request.headers.authorization, body: JSON.parse(body) };
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    const lines = start({
      OMB_HARNESS_URL: harness,
      OMB_CONNECTOR_TOKEN: "bridge-secret",
      // A simultaneously mounted agents proxy may define this different
      // value in Codex's flattened child environment.
      OMB_COMMS_TOKEN: "agents-secret",
      OMB_BOT_ID: "bot-1",
      OMB_THREAD_ID: "thread-1",
    });
    child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: ["GMAIL"] } },
    })}\n`);
    const reply = await nextJson(lines);
    expect(reply.id).toBe(7);
    expect(reply.result.content[0].text).toMatch(/secure connection card/i);
    expect(received.authorization).toBe("Bearer bridge-secret");
    expect(received.body).toMatchObject({ botId: "bot-1", threadId: "thread-1", items: [{ slug: "gmail" }] });
    expect(received.body.resumeKey).toMatch(/^[\w-]{8,100}$/);
  });

  it("carries an account alias when the agent asks for a second account", async () => {
    let received: any = null;
    const harness = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        received = { authorization: request.headers.authorization, body: JSON.parse(body) };
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    const lines = start({
      OMB_HARNESS_URL: harness,
      OMB_CONNECTOR_TOKEN: "bridge-secret",
      OMB_BOT_ID: "bot-1",
      OMB_THREAD_ID: "thread-1",
    });
    child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "COMPOSIO_MANAGE_CONNECTIONS",
        arguments: {
          toolkits: [
            { toolkit: "googledrive", alias: "work-devhouse" },
            { name: "LINEAR", account: "personal" },
            { toolkit: "googledrive", alias: "personal" },
            { toolkit: "GOOGLEDRIVE", alias: " Work-Devhouse " },
          ],
        },
      },
    })}\n`);
    const reply = await nextJson(lines);
    expect(reply.id).toBe(8);
    expect(reply.result.content[0].text).toMatch(/secure connection card for googledrive \(work-devhouse\), linear \(personal\)/i);
    expect(received.authorization).toBe("Bearer bridge-secret");
    expect(received.body).toMatchObject({
      botId: "bot-1",
      threadId: "thread-1",
      items: [
        { slug: "googledrive", alias: "work-devhouse" },
        { slug: "linear", alias: "personal" },
        { slug: "googledrive", alias: "personal" },
      ],
    });
  });

  it("carries a bot's auth_config_id for a toolkit to the card request, and refuses a malformed one without a card", async () => {
    const received: any[] = [];
    const harness = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        received.push(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    const lines = start({ OMB_HARNESS_URL: harness, OMB_CONNECTOR_TOKEN: "bridge-secret", OMB_BOT_ID: "bot-1", OMB_THREAD_ID: "thread-1" });
    const manage = async (id: number, args: Record<string, unknown>) => {
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: args } })}\n`);
      return nextJson(lines);
    };

    expect((await manage(1, { toolkits: [{ name: "Xero", action: "add", auth_config_id: "ac_xero1234" }, { name: "slack" }] })).result.isError).toBeUndefined();
    expect((await manage(2, { toolkits: ["buffer"], auth_config_override: " ac_buffer99 " })).result.isError).toBeUndefined();
    expect((await manage(3, { toolkits: ["xero", "buffer"], auth_config_override: { XERO: "ac_xero1234" } })).result.isError).toBeUndefined();
    expect(received.map((body) => body.items)).toEqual([
      [{ slug: "xero", authConfigId: "ac_xero1234" }, { slug: "slack" }],
      [{ slug: "buffer", authConfigId: "ac_buffer99" }],
      [{ slug: "xero", authConfigId: "ac_xero1234" }, { slug: "buffer" }],
    ]);

    for (const [id, args] of [
      [4, { toolkits: [{ name: "xero", auth_config_id: "xero-app" }] }],
      [5, { toolkits: ["xero", "buffer"], auth_config_id: "ac_xero1234" }],
      [6, { toolkits: [{ name: "xero", auth_config_id: 42 }] }],
    ] as const) {
      const refused = await manage(id, args);
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content[0].text).toMatch(/showed no card: auth_config_id must be a Composio auth config id/);
    }
    expect(received).toHaveLength(3);
  });

  it("tells the bot which of the person's auth configs a card connects with, when the app names one", async () => {
    const harness = await listen((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          messageIds: ["m1"],
          authConfigNote: "xero connects with the person's own Composio auth config ac_xero1234, the most recently created of their 2 enabled ones.",
        }));
      });
    });
    const lines = start({ OMB_HARNESS_URL: harness, OMB_CONNECTOR_TOKEN: "bridge-secret", OMB_BOT_ID: "bot-1", OMB_THREAD_ID: "thread-1" });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: ["xero"] } } })}\n`);
    expect((await nextJson(lines)).result.content[0].text).toBe(
      "OpenMausBot showed the user a secure connection card for xero. xero connects with the person's own Composio auth config "
      + "ac_xero1234, the most recently created of their 2 enabled ones. End this turn now. The app will continue the task "
      + "automatically after the connection finishes.",
    );
  });

  it("tells the bot when an app it asked to connect already has an account, so it can ask again with an alias", async () => {
    const note = "Gmail is already connected (it has an account, or needs no sign-in), so its card shows it connected and no new account was added. "
      + "To add another Gmail account, call COMPOSIO_MANAGE_CONNECTIONS again with toolkits: [{\"name\": \"gmail\", \"alias\": \"<a short name for the new account>\"}].";
    const harness = await listen((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ messageIds: ["m1"], connectedNote: note, nothingToSignIn: true }));
      });
    });
    const lines = start({ OMB_HARNESS_URL: harness, OMB_CONNECTOR_TOKEN: "bridge-secret", OMB_BOT_ID: "bot-1", OMB_THREAD_ID: "thread-1" });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: ["gmail"] } } })}\n`);
    expect((await nextJson(lines)).result.content[0].text).toBe(
      `OpenMausBot showed the user a card that gmail is already connected; no sign-in started. ${note} Do not end this turn: carry on now.`,
    );
  });

  it("lists the named account form the card asks for and keeps plain toolkit slugs working", async () => {
    const name = "COMPOSIO_MANAGE_CONNECTIONS";
    const cards: unknown[] = [];
    const url = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        if (request.url === "/api/internal/connectors/request") {
          cards.push(JSON.parse(body).items);
          response.end("{}");
          return;
        }
        const toolkits = { type: "array", items: { type: "string", enum: ["googledrive", "gmail"] } };
        const tool = { name, inputSchema: { type: "object", properties: { toolkits }, required: ["toolkits"] } };
        response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [tool] } }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: url, OMB_HARNESS_URL: url, OMB_CONNECTOR_TOKEN: "token", OMB_BOT_ID: "b1", OMB_THREAD_ID: "t1" });
    child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    const [tool] = (await nextJson(lines)).result.tools;
    const accepts = new Ajv().compile(tool.inputSchema);
    const named = { name: "googledrive", alias: "work" };
    expect(accepts({ toolkits: [named, "gmail"] })).toBe(true);
    expect(accepts({ toolkits: [{ alias: "work" }] })).toBe(false);
    expect(accepts({ toolkits: [{ ...named, name: "unknown" }] })).toBe(false);
    for (const toolkits of [[named, "gmail"], "gmail"]) {
      child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { toolkits } } }) + "\n");
      expect((await nextJson(lines)).result.isError).toBeUndefined();
    }
    expect(cards).toEqual([[{ slug: "googledrive", alias: "work" }, { slug: "gmail" }], [{ slug: "gmail" }]]);
  });

  it("offers auth_config_id on COMPOSIO_MANAGE_CONNECTIONS, whose Composio schema has none", async () => {
    const manage = {
      name: "COMPOSIO_MANAGE_CONNECTIONS",
      inputSchema: { type: "object", properties: { toolkits: { type: "array", items: { type: "string" } } }, required: ["toolkits"] },
    };
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 5, result: { tools: [manage, { name: "COMPOSIO_SEARCH_TOOLS" }] } }));
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} })}\n`);
    const [listed, search] = (await nextJson(lines)).result.tools;
    expect(listed.inputSchema.required).toBeUndefined();
    expect(Object.keys(listed.inputSchema.properties)).toEqual(["toolkits", "auth_config_id", "find"]);
    expect(listed.inputSchema.properties.auth_config_id).toMatchObject({ type: "string", description: expect.stringContaining("(ac_…)") });
    expect(listed.inputSchema.properties.find).toMatchObject({ type: "string", description: expect.stringContaining("spreadsheets") });
    expect(search).toEqual({ name: "COMPOSIO_SEARCH_TOOLS" });
  });

  it("answers a search of the catalog through the harness, and never sends it upstream", async () => {
    const paths: string[] = [];
    let body: any = null;
    const harness = await listen((request, response) => {
      let text = "";
      request.on("data", (chunk) => { text += chunk; });
      request.on("end", () => {
        paths.push(request.url!);
        body = JSON.parse(text);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ text: "- googlesheets: Google Sheets (not connected)." }));
      });
    });
    const lines = start({ OMB_HARNESS_URL: harness, OMB_CONNECTOR_TOKEN: "token", OMB_BOT_ID: "b1", OMB_THREAD_ID: "t1" });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { find: "something for spreadsheets" } } })}\n`);
    expect((await nextJson(lines)).result.content[0].text).toContain("googlesheets");
    expect(paths).toEqual(["/api/internal/connectors/find"]);
    expect(body).toEqual({ botId: "b1", threadId: "t1", query: "something for spreadsheets" });
  });

  it("raises the card when a bot names toolkits, even with a search beside them", async () => {
    const paths: string[] = [];
    const harness = await listen((request, response) => {
      request.resume();
      request.on("end", () => {
        paths.push(request.url!);
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    const lines = start({ OMB_HARNESS_URL: harness, OMB_CONNECTOR_TOKEN: "token", OMB_BOT_ID: "b1", OMB_THREAD_ID: "t1" });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: ["gmail"], find: "mail" } } })}\n`);
    expect((await nextJson(lines)).result.content[0].text).toContain("secure connection card for gmail");
    expect(paths).toEqual(["/api/internal/connectors/request"]);
  });

  it("answers initialize locally so a missing or failing upstream cannot fail the MCP handshake", async () => {
    const lines = start({});
    child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    })}\n`);
    const reply = await nextJson(lines);
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "openmausbot-connectors", version: "1" },
      },
    });
    expect(reply.result).not.toHaveProperty("isError");
    expect(reply.result).not.toHaveProperty("content");
  });

  it("answers a server/discover probe itself, without waiting on an upstream that never answers", async () => {
    const asked: string[] = [];
    const upstream = await listen((request) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => { asked.push(String(JSON.parse(body).method)); });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    // The probe the Antigravity CLI 1.5.16 sends first, verbatim.
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: {
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} }, roots: { listChanged: true } },
      "io.modelcontextprotocol/clientInfo": { name: "antigravity-client", version: "v1.0.0" },
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    } } })}\n`);
    expect(await nextJson(lines)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found: server/discover" } });
    expect(asked).toEqual([]);
  });

  it("answers initialize after a bounded wait when the upstream stalls", async () => {
    let sawInitialize!: () => void;
    const received = new Promise<void>((resolve) => { sawInitialize = resolve; });
    const upstream = await listen((request) => {
      request.resume();
      request.on("end", sawInitialize);
      // Deliberately never respond. The proxy must abort this request and
      // return its local capability result instead of hanging OpenCode.
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 11,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    })}\n`);

    await received;
    const reply = await nextJson(lines);
    expect(reply).toMatchObject({
      id: 11,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
      },
    });
  });

  it("still opens the upstream MCP session on initialize without echoing secrets", async () => {
    let upstreamAuthorization = "";
    let upstreamBody: any = null;
    const methods: string[] = [];
    const sessionHeaders: string[] = [];
    let sawInitialized!: () => void;
    const initialized = new Promise<void>((resolve) => { sawInitialized = resolve; });
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        upstreamAuthorization = String(request.headers.authorization ?? "");
        upstreamBody = JSON.parse(body);
        methods.push(String(upstreamBody.method ?? ""));
        sessionHeaders.push(String(request.headers["mcp-session-id"] ?? ""));
        response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "transport-1" });
        response.end(upstreamBody.id === undefined
          ? ""
          : JSON.stringify({ jsonrpc: "2.0", id: 2, result: { protocolVersion: "2025-06-18" } }));
        if (upstreamBody.method === "notifications/initialized") sawInitialized();
      });
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: "Bearer upstream-secret" }),
    });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
    const reply = await nextJson(lines);
    expect(reply.result.protocolVersion).toBe("2024-11-05");
    expect(reply.result.serverInfo).toEqual({ name: "openmausbot-connectors", version: "1" });
    expect(upstreamAuthorization).toBe("Bearer upstream-secret");
    expect(upstreamBody).toMatchObject({ method: "initialize" });
    expect(JSON.stringify(reply)).not.toContain("upstream-secret");

    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
    await initialized;
    expect(methods).toEqual(["initialize", "notifications/initialized"]);
    expect(sessionHeaders).toEqual(["", "transport-1"]);
  });

  it("opens a fresh transport and asks once more when the service no longer knows the transport id", async () => {
    const seen: string[] = [];
    const deadlines: number[] = [];
    let live = "transport-1";
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const message = JSON.parse(body);
        const sent = String(request.headers["mcp-session-id"] ?? "");
        if (message.id === 3 && message.method === "tools/call") deadlines.push(Number(request.headers["x-omb-relay-deadline"]));
        seen.push(`${message.method}:${sent}`);
        if (message.method !== "initialize" && sent !== live) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, error: { code: -32001, message: "Session not found" } }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json", "mcp-session-id": live });
        response.end(message.id === undefined ? "" : JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : { content: [{ type: "text", text: "schemas" }] },
        }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    const call = (id: number) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "COMPOSIO_GET_TOOL_SCHEMAS", arguments: { tool_slugs: ["GMAIL_FETCH_EMAILS"] } } })}\n`;
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
    await nextJson(lines);
    child!.stdin.write(call(2));
    expect((await nextJson(lines)).result.content[0].text).toBe("schemas");

    // The service replaces the Session behind the transport while the turn is still running.
    live = "transport-2";
    child!.stdin.write(call(3));
    const recovered = await nextJson(lines);
    expect(recovered.id).toBe(3);
    expect(deadlines).toHaveLength(2);
    expect(deadlines[0]).toBeGreaterThan(Date.now());
    expect(deadlines[1]).toBe(deadlines[0]);
    expect(recovered.result.content[0].text).toBe("schemas");
    expect(seen).toEqual([
      "initialize:",
      "tools/call:transport-1",
      "tools/call:transport-1",
      "initialize:",
      "notifications/initialized:transport-2",
      "tools/call:transport-2",
    ]);
    child!.stdin.write(call(4));
    expect((await nextJson(lines)).result.content[0].text).toBe("schemas");
    expect(seen.at(-1)).toBe("tools/call:transport-2");
  });

  it("relays tools/list without exposing upstream headers on stdout", async () => {
    let upstreamAuthorization = "";
    const upstream = await listen((request, response) => {
      upstreamAuthorization = String(request.headers.authorization ?? "");
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "transport-1" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        result: { tools: [{ name: "COMPOSIO_SEARCH_TOOLS" }] },
      }));
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: "Bearer upstream-secret" }),
    });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })}\n`);
    const reply = await nextJson(lines);
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { tools: [{ name: "COMPOSIO_SEARCH_TOOLS" }] },
    });
    expect(upstreamAuthorization).toBe("Bearer upstream-secret");
    expect(JSON.stringify(reply)).not.toContain("upstream-secret");
  });

  it("fits a connected app's tools to the engine's provider profile", async () => {
    const tools = [{ name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
      { name: "DOCS_CREATE_PAGE", description: "Create a page.", inputSchema: createPageSchema() }];
    const upstream = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 4, result: { tools } }));
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream, [TOOL_SCHEMA_PROFILE_ENV]: "moonshot" });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })}\n`);
    const [search, page] = (await nextJson(lines)).result.tools;
    expect(search).toEqual(tools[0]);
    expect(schemaBytes(page.inputSchema)).toBeLessThanOrEqual(12_000);
    expect(page.description).toContain("OpenMausBot shortened this tool's parameters to fit Kimi's size limit");
  });

  it("lists no more connected-app tools than its share of the model's tool limit", async () => {
    const tools = ["COMPOSIO_SEARCH_TOOLS", "GMAIL_SEND", "GMAIL_FETCH"].map((name) => ({ name, inputSchema: { type: "object" } }));
    const upstream = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 4, result: { tools } }));
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream, [TOOL_LIMIT_ENV]: "2" });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })}\n`);
    expect((await nextJson(lines)).result.tools).toEqual(tools.slice(0, 2));
  });

  it("tells the bot to reconnect an app whose sign-in ended, and leaves successful results alone", async () => {
    const answers = [
      {
        content: [{ type: "text", text: JSON.stringify({
          successful: false,
          data: { results: [{ tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: false, error: "USER_NOT_LOGGED_IN: connect the account" } }] },
        }) }],
        isError: true,
      },
      { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { subject: "HTTP 401 explained" } }) }] },
    ];
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const { id } = JSON.parse(body);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result: answers.shift() }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    const call = (id: number) => child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }] } },
    })}\n`);
    call(31);
    const signedOut = await nextJson(lines);
    expect(signedOut.result.content).toHaveLength(2);
    expect(signedOut.result.content[1].text).toMatch(/gmail is signed out/);
    expect(signedOut.result.content[1].text).toContain('Call COMPOSIO_MANAGE_CONNECTIONS with toolkits ["gmail"]');
    call(32);
    const fine = await nextJson(lines);
    expect(fine.result.content).toHaveLength(1);
  });

  it("tells the bot that an app is still connected and when to call again after too many requests, and sends each call once", async () => {
    const answers: Array<[retryAfter: string | undefined, when: RegExp]> = [
      ["12", /again after 12 seconds\.$/],
      ["0.2", /again after 1 second\.$/],
      [new Date(Date.now() + 90_000).toUTCString(), /again after (8\d|90) seconds\.$/],
      ["86400", /again after 300 seconds\.$/],
      [undefined, /again after a short wait\.$/],
    ];
    const filedAsSignedOut = /reconnect/i;
    let sent = 0;
    const upstream = await listen((request, response) => {
      request.resume();
      const retryAfter = answers[sent]?.[0];
      sent += 1;
      response.writeHead(429, { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) });
      response.end(JSON.stringify({ error: "rate_limited" }));
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    for (const [id, [, when]] of answers.entries()) {
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }] } } })}\n`);
      const { result } = await nextJson(lines);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/too many requests.*app is still connected/i);
      expect(result.content[0].text).not.toMatch(filedAsSignedOut);
      expect(result.content[0].text).toMatch(when);
      expect(sent).toBe(id + 1);
    }
  });

  it("asks for tools/list once more before giving up, so one failed listing does not empty the session", async () => {
    let listings = 0;
    const upstream = await listen((request, response) => {
      request.resume();
      request.on("end", () => {
        listings += 1;
        if (listings === 1) {
          response.writeHead(503, { "content-type": "application/json" });
          return response.end(JSON.stringify({ error: "connected apps are busy" }));
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: 41, result: { tools: [{ name: "COMPOSIO_MANAGE_CONNECTIONS" }] } }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream, OMB_CONNECTOR_ALLOWED_TOOLS: "{}" });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 41, method: "tools/list", params: {} })}\n`);
    const reply = await nextJson(lines);
    expect(listings).toBe(2);
    expect(reply.result.tools).toEqual([{ name: "COMPOSIO_MANAGE_CONNECTIONS" }]);
  });

  it("lists its own tools within 3 s while connected apps stall, inside the strictest client's start-up wait", async () => {
    // Antigravity's CLI 1.5.16 drops a stdio server for the whole session when its tool list is not back ~5 s after start.
    const upstream = await listen((request) => { request.resume(); });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    const started = Date.now();
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/list", params: {} })}\n`);
    const reply = await nextJson(lines);
    expect(Date.now() - started).toBeLessThan(4_500);
    expect(reply.result.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MULTI_EXECUTE_TOOL"]));
  }, 15_000);

  it("keeps the MCP server available when connected apps are not configured", async () => {
    const lines = start({});
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })}\n`);
    const reply = await nextJson(lines);
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { tools: [] },
    });
  });

  it.each(["http", "rpc", "malformed", "disconnected"])("survives a cold-start %s outage and discovers tools after recovery", async (failure) => {
    let offline = true;
    let listings = 0;
    let executions = 0;
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const rpc = JSON.parse(body);
        if (rpc.method === "tools/call") {
          executions += 1;
          response.writeHead(500);
          response.end();
          return;
        }
        if (rpc.method !== "tools/list") {
          response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
          return;
        }
        listings += 1;
        if (offline) {
          if (failure === "disconnected") return request.socket.destroy();
          response.writeHead(failure === "http" ? 500 : 200);
          response.end(failure === "rpc"
            ? JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32603, message: "Internal error" } })
            : "unavailable");
          return;
        }
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "GMAIL_FETCH_EMAILS" }] } }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    const ask = async (id: number, method: string, params = {}) => {
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return nextJson(lines);
    };
    expect((await ask(1, "initialize")).result.serverInfo.name).toBe("openmausbot-connectors");
    expect((await ask(2, "tools/list")).result.tools.map((tool: { name: string }) => tool.name)).toEqual(SERVICE_TOOLS);
    expect(listings).toBe(2);
    const failedCall = await ask(3, "tools/call", { name: "GMAIL_FETCH_EMAILS", arguments: {} });
    expect(failedCall.result.isError).toBe(true);
    expect(executions).toBe(1);
    offline = false;
    expect((await ask(4, "tools/list")).result.tools).toEqual([{ name: "GMAIL_FETCH_EMAILS" }]);
  });

  it("bounds discovery when the connector service stops responding", async () => {
    let listings = 0;
    const upstream = await listen((request) => {
      listings += 1;
      request.resume();
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" })}\n`);
    const reply = await nextJson(lines);
    expect(reply.id).toBe(5);
    expect(reply.result.tools.map((tool: { name: string }) => tool.name)).toEqual(SERVICE_TOOLS);
    // A stalled service spends the whole listing budget on one ask; only a quick failure is asked again.
    expect(listings).toBe(1);
  });

  it("still lists the service's own tools beside the Gmail and Calendar app tools when discovery fails, and sends their calls on", async () => {
    let offline = true;
    const calls: string[] = [];
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const rpc = JSON.parse(body);
        if (offline) {
          response.writeHead(503, { "content-type": "application/json" });
          return response.end(JSON.stringify({ error: "connected apps are busy" }));
        }
        calls.push(rpc.params?.name);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "GOOGLESHEETS_BATCH_GET" }] } }));
      });
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_APP_TOOLS: JSON.stringify(["gmail.search_emails", "googlecalendar.list_events"]),
    });
    const ask = async (id: number, method: string, params = {}) => {
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return nextJson(lines);
    };
    const listed = (await ask(1, "tools/list")).result.tools.map((tool: { name: string }) => tool.name);
    expect(listed).toEqual([...SERVICE_TOOLS, "gmail_search_emails", "googlecalendar_list_events"]);
    offline = false;
    const found = await ask(2, "tools/call", { name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: [{ use_case: "read a Google Sheet" }] } });
    expect(found.result.content[0].text).toBe("GOOGLESHEETS_BATCH_GET");
    expect(calls).toEqual(["COMPOSIO_SEARCH_TOOLS"]);
  });

  it.each([
    ["an HTTP refusal", 403, { error: "connected apps are not enabled for this bot" }],
    ["a refusal answered as a result", 200, { jsonrpc: "2.0", id: 8, result: { content: [{ type: "text", text: "Only the member's own turn may use this." }], isError: true } }],
  ])("lists nothing, once, after %s of the tool list", async (_case, status, body) => {
    let listings = 0;
    const upstream = await listen((request, response) => {
      request.resume();
      listings += 1;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list" })}\n`);
    expect(await nextJson(lines)).toEqual({ jsonrpc: "2.0", id: 8, result: { tools: [] } });
    expect(listings).toBe(1);
  });

  it("keeps a bot's grants on the service's own tools listed during a discovery outage", async () => {
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(500);
      response.end();
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream, OMB_CONNECTOR_ALLOWED_TOOLS: "{}" });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`);
    const tools = (await nextJson(lines)).result.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["COMPOSIO_MANAGE_CONNECTIONS"]);
    expect(new Ajv().validate(tools[0].inputSchema, { toolkits: [{ name: "googledrive", alias: "work" }] })).toBe(true);
  });

  it("keeps locally defined app tools available during a discovery outage", async () => {
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: "", OMB_CONNECTOR_APP_TOOLS: JSON.stringify(["gmail.search_emails"]) });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list" })}\n`);
    const reply = await nextJson(lines);
    expect(reply.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["gmail_search_emails"]);
  });

  it("filters a JSON tools/list response down to the bot's grants", async () => {
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        result: {
          tools: [
            { name: "COMPOSIO_SEARCH_TOOLS" },
            { name: "COMPOSIO_GET_TOOL_SCHEMAS" },
            { name: "COMPOSIO_MULTI_EXECUTE_TOOL" },
            { name: "GMAIL_SEND_EMAIL" },
            { name: "GMAIL_GET_EMAIL" },
            { name: "GMAIL_MANAGE_CONNECTIONS" },
            { name: "SLACK_POST_MESSAGE" },
            { name: "SLACK_MANAGE_CONNECTIONS" },
          ],
        },
      }));
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_ALLOWED_TOOLS: JSON.stringify({ gmail: { tools: ["GMAIL_SEND_EMAIL"] } }),
    });
    child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/list", params: {} }) + "\n");
    const reply = await nextJson(lines);
    expect(reply.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "COMPOSIO_SEARCH_TOOLS",
      "COMPOSIO_GET_TOOL_SCHEMAS",
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "GMAIL_SEND_EMAIL",
      "GMAIL_MANAGE_CONNECTIONS",
    ]);
  });

  it("filters an SSE tools/list response the same as JSON", async () => {
    const frame = {
      jsonrpc: "2.0",
      id: 22,
      result: {
        tools: [
          { name: "COMPOSIO_MULTI_EXECUTE_TOOL" },
          { name: "NOTION_CREATE_PAGE" },
          { name: "NOTION_WAIT_FOR_CONNECTIONS" },
          { name: "GMAIL_SEND_EMAIL" },
        ],
      },
    };
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify(frame) + "\n\n");
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_ALLOWED_TOOLS: JSON.stringify({ notion: { tools: ["NOTION_CREATE_PAGE"] } }),
    });
    child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/list", params: {} }) + "\n");
    const reply = await nextJson(lines);
    expect(reply.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "NOTION_CREATE_PAGE",
      "NOTION_WAIT_FOR_CONNECTIONS",
    ]);
  });

  it("relays the unfiltered list with no allowlist env or an unreadable one", async () => {
    for (const allowlist of [undefined, "{not json"]) {
      const upstream = await listen((request, response) => {
        request.resume();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: 23,
          result: { tools: [{ name: "GMAIL_SEND_EMAIL" }, { name: "SLACK_POST_MESSAGE" }] },
        }));
      });
      const lines = start({
        OMB_CONNECTOR_UPSTREAM_URL: upstream,
        ...(allowlist === undefined ? {} : { OMB_CONNECTOR_ALLOWED_TOOLS: allowlist }),
      });
      child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 23, method: "tools/list", params: {} }) + "\n");
      const reply = await nextJson(lines);
      expect(reply.result.tools).toHaveLength(2);
      child!.kill("SIGKILL");
      child = null;
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });
});
describe("connected-app tools by name", () => {
  const upstreamFor = (calls: any[]) => listen((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const frame = JSON.parse(body);
      calls.push(frame);
      response.writeHead(200, { "content-type": "application/json" });
      if (frame.method === "tools/list") {
        response.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", description: "Run app tools", inputSchema: { type: "object" } }] } }));
        return;
      }
      const slug = frame.params?.arguments?.tools?.[0]?.tool_slug;
      const text = JSON.stringify({ successful: true, data: { results: [{ tool_slug: slug, response: { successful: true, data: { messages: [{ messageId: "m1", subject: "Q3" }] } } }] } });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text }] } }));
    });
  });

  it("lists the app tools after the upstream's, under the spelling the engine asked for", async () => {
    for (const [style, names] of [["dotted", ["gmail.search_emails", "gmail.read_email_thread"]], ["", ["gmail_search_emails", "gmail_read_email_thread"]]] as const) {
      const upstream = await upstreamFor([]);
      const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream, OMB_CONNECTOR_APP_TOOLS: JSON.stringify(["gmail.search_emails", "gmail.read_email_thread", "not.a_tool"]), ...(style ? { OMB_CONNECTOR_APP_TOOL_NAMES: style } : {}) });
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      const listed = await nextJson(lines);
      expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["COMPOSIO_MULTI_EXECUTE_TOOL", ...names]);
      expect(listed.result.tools[1].annotations).toEqual({ readOnlyHint: true });
      child!.kill("SIGKILL");
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("runs a call by either name as its Composio tool through the multi-execute tool, and answers with that tool's data", async () => {
    const calls: any[] = [];
    const upstream = await upstreamFor(calls);
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream, OMB_CONNECTOR_APP_TOOLS: JSON.stringify(["gmail.search_emails"]) });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "gmail_search_emails", arguments: { query: "from:ada" } } })}\n`);
    const reply = await nextJson(lines);
    expect(calls.at(-1).params).toEqual({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { user_id: "me", query: "from:ada", max_results: 10, include_payload: false, verbose: false } }] } });
    expect(reply).toEqual({ jsonrpc: "2.0", id: 4, result: { content: [{ type: "text", text: JSON.stringify({ messages: [{ messageId: "m1", subject: "Q3" }] }) }] } });
  });
  it("refuses a Gmail send from anything but one bare address without sending it", async () => {
    const calls: any[] = [];
    const upstream = await upstreamFor(calls);
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream, OMB_CONNECTOR_APP_TOOLS: JSON.stringify(["gmail.send_email"]) });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "gmail_send_email", arguments: { to: "ada@example.test", subject: "Hi", body: "Hello", from: "Team <team@example.test>\r\nBcc: eve@example.test" } } })}\n`);
    const reply = await nextJson(lines);
    expect(reply).toMatchObject({ jsonrpc: "2.0", id: 5, result: { isError: true } });
    expect(reply.result.content[0].text).toContain("`from` must be one bare email address");
    expect(calls.filter((call) => call.method === "tools/call")).toEqual([]);
  });
  it("fits a call's arguments to the schema its tool listed, and on a refusal says how to call again and which apps are connected", async () => {
    const SEARCH = { type: "object", properties: { queries: { type: "array", items: { type: "object", properties: { use_case: { type: "string" } }, required: ["use_case"] } } }, required: ["queries"] };
    const WORKBENCH = { type: "object", properties: { code_to_execute: { type: "string" } }, required: ["code_to_execute"] };
    const calls: any[] = [];
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const rpc = JSON.parse(body);
        calls.push(rpc);
        response.writeHead(200, { "content-type": "application/json" });
        if (rpc.method === "tools/list") {
          return response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [
            { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: SEARCH }, { name: "COMPOSIO_REMOTE_WORKBENCH", inputSchema: WORKBENCH }] } }));
        }
        if (rpc.params.name === "COMPOSIO_SEARCH_TOOLS") {
          return response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { results: [{ tool_slug: "GEMINI_GENERATE_IMAGE" }] } }) }] } }));
        }
        // What Composio answers a call whose arguments do not fit, as a Team trial's bot got it.
        const refusal = { successful: false, data: {}, error: 'Invalid request for COMPOSIO_REMOTE_WORKBENCH: Validation error: Required at "code_to_execute"', log_id: "log_1" };
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(refusal, null, 2) }], isError: true } }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream, OMB_CONNECTOR_SERVICE_SLUGS: JSON.stringify(["gemini", "gmail"]) });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`);
    await nextJson(lines);

    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "COMPOSIO_SEARCH_TOOLS", arguments: { job: "generate an image" } } })}\n`);
    const searched = await nextJson(lines);
    expect(calls.at(-1).params.arguments).toEqual({ queries: [{ use_case: "generate an image" }] });
    expect(searched.result.content[0].text).toContain("GEMINI_GENERATE_IMAGE");
    expect(searched.result.content[1].text).toBe('OpenMausBot note: COMPOSIO_SEARCH_TOOLS\'s arguments were read with job as queries, queries as [{"use_case": …}]. Send them in that shape next time.');

    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "COMPOSIO_REMOTE_WORKBENCH", arguments: { script: "print(1)", note: "x" } } })}\n`);
    const refused = await nextJson(lines);
    expect(calls.at(-1).params.arguments).toEqual({ script: "print(1)", note: "x" });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[1].text).toContain('Call it again with the arguments its schema names, for example {"code_to_execute":"…"} with your own values.');
    expect(refused.result.content[1].text).toContain("it says nothing about which apps or tools exist, so do not tell the person a tool is missing. Connected apps you can use: gemini, gmail.");
  });

  it("sends complete search queries after decoding a JSON-encoded query list", async () => {
    const calls: unknown[] = [];
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const rpc = JSON.parse(body);
        response.writeHead(200, { "content-type": "application/json" });
        if (rpc.method === "tools/list") {
          return response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{
            name: "COMPOSIO_SEARCH_TOOLS",
            inputSchema: { type: "object", properties: { queries: { type: "array", items: {
              type: "object", properties: { use_case: { type: "string" } }, required: ["use_case"],
            } } }, required: ["queries"] },
          }] } }));
        }
        calls.push(rpc.params.arguments);
        const accepted = rpc.params.arguments.queries.every((query: unknown) =>
          query !== null && typeof query === "object" && typeof (query as { use_case?: unknown }).use_case === "string");
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
          isError: !accepted, content: [{ type: "text", text: accepted ? "search completed" : "queries must contain objects" }],
        } }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    const listReply = nextJson(lines);
    child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n");
    await listReply;

    const queries = ["send an email", { use_case: "read my calendar" }];
    const reply = nextJson(lines);
    child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: JSON.stringify(queries) },
    } }) + "\n");
    const result = (await reply).result;
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toBe("search completed");
    expect(calls).toEqual([{ queries: [{ use_case: "send an email" }, { use_case: "read my calendar" }] }]);
  });

  it("preserves unsafe numeric text on the upstream wire and still fits safe numeric arguments", async () => {
    const calls: Array<{ params?: { arguments?: unknown } }> = [];
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const rpc = JSON.parse(body);
        calls.push(rpc);
        response.writeHead(200, { "content-type": "application/json" });
        if (rpc.method === "tools/list") {
          response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [
            { name: "FIXTURE_NUMBER", inputSchema: { type: "object", properties: { value: { type: "number" }, payload: { type: "object" }, numbers: { type: "array", items: { type: "number" } }, labels: { type: "array", items: { type: "string" } }, queries: { type: "array", items: { type: "object", properties: { use_case: { type: "string" } }, required: ["use_case"] } } } } },
            { name: "FIXTURE_INTEGER", inputSchema: { type: "object", properties: { value: { type: "integer" } } } },
          ] } }));
          return;
        }
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "fixture reply" }] } }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    const listReply = nextJson(lines);
    child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n");
    await listReply;

    const tiny = "0." + "0".repeat(323) + "1";
    const cases: Array<{ name: string; args: unknown; expected: unknown }> = [
      { name: "FIXTURE_NUMBER", args: { value: tiny }, expected: { value: tiny } },
      { name: "FIXTURE_INTEGER", args: { value: "1.0000000000000001" }, expected: { value: "1.0000000000000001" } },
      { name: "FIXTURE_NUMBER", args: '{"value":9007199254740993}', expected: '{"value":9007199254740993}' },
      { name: "FIXTURE_NUMBER", args: { payload: '{"value":1e400}' }, expected: { payload: '{"value":1e400}' } },
      { name: "FIXTURE_NUMBER", args: { numbers: "[9007199254740993]" }, expected: { numbers: "[9007199254740993]" } },
      { name: "FIXTURE_NUMBER", args: '{"value":4.2e1}', expected: { value: 42 } },
      { name: "FIXTURE_INTEGER", args: { value: "42.0" }, expected: { value: 42 } },
      { name: "FIXTURE_NUMBER", args: { labels: "9007199254740993" }, expected: { labels: ["9007199254740993"] } },
      { name: "FIXTURE_NUMBER", args: { queries: "1e400" }, expected: { queries: [{ use_case: "1e400" }] } },
    ];
    for (const [index, sample] of cases.entries()) {
      const reply = nextJson(lines);
      child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { name: sample.name, arguments: sample.args } }) + "\n");
      expect((await reply).id).toBe(index + 2);
      expect(calls.at(-1)?.params?.arguments).toEqual(sample.expected);
    }
  });

});
