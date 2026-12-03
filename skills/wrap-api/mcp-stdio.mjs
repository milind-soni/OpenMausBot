// An MCP server over stdio for one HTTP API, with nothing to install (Node 18 or later). Copy this file next to the
// API's server.mjs and leave it unchanged: server.mjs holds the API's tools and calls serve().
import http from "node:http";
import https from "node:https";
import { createInterface } from "node:readline";
import tls from "node:tls";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 5_000_000;
/** A backstop past the harness's own trim (8,000 characters, JSON-aware, the rest kept in a file), which some engines lack. */
export const MAX_RESULT_CHARS = 100_000;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function proxyFor(url, env) {
  if (url.protocol !== "https:") return null;
  const none = (env.NO_PROXY ?? env.no_proxy ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const host = url.hostname.toLowerCase();
  if (none.some((entry) => entry === "*" || host === entry.replace(/^\./, "") || host.endsWith(`.${entry.replace(/^\./, "")}`))) return null;
  const proxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  if (!proxy) return null;
  try {
    const parsed = new URL(proxy);
    return parsed.protocol === "http:" ? parsed : null;
  } catch {
    return null;
  }
}

/** A raw socket to host:port through an HTTP CONNECT proxy. Node's own fetch ignores HTTPS_PROXY, and a boxed bot's
 * commands reach the internet only through it. */
export function openTunnel(proxy, host, port) {
  return new Promise((done, fail) => {
    const headers = { Host: `${host}:${port}` };
    if (proxy.username) headers["Proxy-Authorization"] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
    const connect = http.request({ host: proxy.hostname, port: proxy.port || 80, method: "CONNECT", path: `${host}:${port}`, headers, timeout: REQUEST_TIMEOUT_MS });
    connect.once("connect", (response, socket) => {
      if (response.statusCode === 200) return done(socket);
      socket.destroy();
      fail(new Error(`the proxy refused the connection to ${host} (${response.statusCode})`));
    });
    connect.once("timeout", () => connect.destroy(new Error(`the proxy did not answer for ${host}`)));
    connect.once("error", fail);
    connect.end();
  });
}

async function send(url, { method, headers, body }, env) {
  const options = { method, headers: { ...headers, ...(body === undefined ? {} : { "Content-Length": Buffer.byteLength(body) }) }, timeout: REQUEST_TIMEOUT_MS, agent: false };
  const proxy = proxyFor(url, env);
  if (proxy) {
    const tunnel = await openTunnel(proxy, url.hostname, Number(url.port) || 443);
    options.createConnection = () => tls.connect({ socket: tunnel, servername: url.hostname });
  }
  return new Promise((done, fail) => {
    const call = (url.protocol === "https:" ? https : http).request(url, options, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) return call.destroy(new Error(`${url.hostname} sent more than ${MAX_ANSWER_BYTES / 1_000_000} MB: ask for less`));
        chunks.push(chunk);
      });
      response.on("end", () => done({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", fail);
    });
    call.once("timeout", () => call.destroy(new Error(`${url.hostname} did not answer in ${REQUEST_TIMEOUT_MS / 1000} seconds`)));
    call.once("error", fail);
    call.end(body);
  });
}

/** `auth`: null, or { env, header, prefix? } for a key in a header, or { env, query } for a key in the address. */
export function createApi({ baseUrl, auth = null, userAgent = "OpenMausBot wrap-api" }, env = process.env) {
  const base = new URL(baseUrl);
  if (auth && (typeof auth.env !== "string" || !auth.env || !(auth.header || auth.query))) throw new Error("auth needs env and either header or query");
  if (auth && base.protocol !== "https:" && !LOOPBACK.has(base.hostname)) throw new Error(`a key goes only to an https address, not ${base.origin}`);
  async function request(method, path, { query, body, headers } = {}) {
    // A full address (a next-page link) must stay on the API's own host, so the key never goes anywhere else.
    const url = /^https?:\/\//i.test(path) ? new URL(path) : new URL(`${base.href.replace(/\/$/, "")}/${String(path).replace(/^\//, "")}`);
    if (url.origin !== base.origin) throw new Error(`${url.origin} is not this API's address (${base.origin})`);
    for (const [name, value] of Object.entries(query ?? {})) {
      for (const each of [value].flat()) if (each !== undefined && each !== null) url.searchParams.append(name, String(each));
    }
    const sent = { Accept: "application/json", "User-Agent": userAgent, ...headers };
    if (auth) {
      const key = env[auth.env];
      if (!key) throw new Error(`${auth.env} is not set. Ask the person for the key with request_credential (delivery "ref"), then mcp_server update this server with env {"${auth.env}": "<the secretRef>"}.`);
      if (auth.query) url.searchParams.set(auth.query, key);
      else sent[auth.header] = `${auth.prefix ?? ""}${key}`;
    }
    let payload;
    if (body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      if (!Object.keys(sent).some((name) => name.toLowerCase() === "content-type")) sent["Content-Type"] = "application/json";
    }
    const response = await send(url, { method, headers: sent, body: payload }, env);
    // The path only: the query may hold the key.
    if (response.status < 200 || response.status >= 300) throw new Error(`${method} ${url.pathname} answered HTTP ${response.status}: ${response.text.slice(0, 500)}`);
    if (/json/i.test(String(response.headers["content-type"] ?? ""))) {
      try {
        return JSON.parse(response.text);
      } catch {}
    }
    return response.text;
  }
  return {
    request,
    get: (path, query) => request("GET", path, { query }),
    post: (path, body, query) => request("POST", path, { body, query }),
  };
}

export function resultText(value) {
  const text = value === undefined ? "Done." : typeof value === "string" ? value : JSON.stringify(value);
  return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n[Cut: ${text.length - MAX_RESULT_CHARS} more characters. Ask for fewer results or fewer fields.]`;
}

function checkTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) throw new Error("tools must be a non-empty list");
  const seen = new Set();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool?.name ?? "")) throw new Error(`tool name ${JSON.stringify(tool?.name)} must be 1-64 letters, digits, _ or -`);
    if (seen.has(tool.name)) throw new Error(`tool ${tool.name} is listed twice`);
    seen.add(tool.name);
    if (typeof tool.description !== "string" || !tool.description.trim()) throw new Error(`tool ${tool.name} needs a description`);
    if (tool.inputSchema?.type !== "object") throw new Error(`tool ${tool.name} needs an inputSchema of type "object"`);
    if (typeof tool.run !== "function") throw new Error(`tool ${tool.name} needs a run(args, api) function`);
  }
}

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function serve({ name, version = "0.1.0", baseUrl, auth = null, tools, userAgent }) {
  checkTools(tools);
  const api = createApi({ baseUrl, auth, userAgent: userAgent ?? `${name} (OpenMausBot wrap-api)` });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  // APIs echo keys back (next-page links, "invalid key ..." errors); none may reach the model.
  const redact = (text) => {
    const key = auth ? process.env[auth.env] : "";
    if (!key || key.length < 4) return text;
    return [key, encodeURIComponent(key)].reduce((out, secret) => out.split(secret).join("[key]"), text);
  };
  // stdout carries only protocol messages: a stray console.log in a tool would break the connection.
  console.log = console.info = console.debug = console.error;
  const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

  async function callTool(params) {
    const tool = byName.get(params?.name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${params?.name}`);
    const args = params.arguments ?? {};
    const missing = (tool.inputSchema.required ?? []).filter((key) => args[key] === undefined || args[key] === null || args[key] === "");
    if (missing.length) return { content: [{ type: "text", text: `Missing ${missing.join(", ")}.` }], isError: true };
    try {
      return { content: [{ type: "text", text: redact(resultText(await tool.run(args, api))) }] };
    } catch (error) {
      return { content: [{ type: "text", text: redact(error instanceof Error ? error.message : String(error)) }], isError: true };
    }
  }

  async function answer({ method, params }) {
    if (method === "initialize") {
      const asked = params?.protocolVersion;
      return { protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name, version } };
    }
    if (method === "ping") return {};
    if (method === "tools/list") {
      return { tools: tools.map(({ name: toolName, title, description, inputSchema, annotations }) => ({ name: toolName, ...(title ? { title } : {}), description, inputSchema, ...(annotations ? { annotations } : {}) })) };
    }
    if (method === "tools/call") return callTool(params);
    throw new RpcError(-32601, `Unknown method: ${method}`);
  }

  const lines = createInterface({ input: process.stdin });
  lines.on("line", async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    // Notifications (no id) and replies to requests this server never sends need no answer.
    if (typeof message?.method !== "string" || message.id === undefined || message.id === null) return;
    try {
      write({ jsonrpc: "2.0", id: message.id, result: await answer(message) });
    } catch (error) {
      write({ jsonrpc: "2.0", id: message.id, error: { code: error instanceof RpcError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  });
}
