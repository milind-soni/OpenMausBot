// A tiny MCP server over HTTP for tests: streamable HTTP (plain JSON or a short event stream) or the
// older SSE transport; it records headers and can hold requests open. `strictInitialize` refuses any
// initialize field outside the base schema with "Unrecognized field '<name>'", as Jackson-strict
// servers do although the spec says unknown fields are ignored.
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";

export interface FakeHttpMcpOptions {
  /** serve MCP 2026-07-28 over Streamable HTTP: server/discover, per-request metadata and headers */
  modern?: boolean;
  /** how tools/list answers: a JSON body, or an event stream carrying it */
  answer?: "json" | "event-stream";
  /** serve the older SSE transport instead of streamable HTTP */
  transport?: "http" | "sse";
  /** require this header on every request; anything else gets 401 */
  requireHeader?: { name: string; value: string };
  /** require every one of these headers with these values, as a gateway such as Cloudflare Access does; anything else gets 403 */
  requireHeaders?: Record<string, string>;
  /** accept a request only when this approves its Authorization header */
  acceptBearer?: (authorization: string | undefined) => boolean;
  /** WWW-Authenticate value sent with a 401 */
  wwwAuthenticate?: string;
  /** which requests `requireHeader`, `requireHeaders` and `acceptBearer` guard: every request (default), or only tools/call,
   * as mcp.agentcard.sh does (initialize and tools/list answer anyone), or only tools/call of a tool it lists, as
   * gmailmcp.googleapis.com does (an unknown tool name is answered -32602 before anyone is asked to sign in) */
  guard?: "every-request" | "tools/call" | "listed-tools";
  /** JSON documents served to GET at these paths of this server's own origin; a function receives the origin, for documents
   * that must name it */
  wellKnown?: Record<string, unknown | ((origin: string) => unknown)>;
  /** never answer tools/list (initialize still works) */
  silentTools?: boolean;
  /** answer tools/list only after this many milliseconds */
  toolsDelayMs?: number;
  description?: string;
  tools?: FakeHttpMcpTool[];
  /** what tools/call answers (default: one "remote execution recorded" text) */
  callResult?: (params: unknown) => unknown;
  /** answer a tools/call with this JSON-RPC error instead */
  callError?: (params: unknown) => { code: number; message: string } | undefined;
  /** answer each tools/call only after this many milliseconds */
  callDelayMs?: number;
  /** answer each tools/call as an event stream that first says the tool list changed */
  listChangedOnCall?: boolean;
  /** the server's own initialize instructions */
  instructions?: string;
  /** answer tools/list in pages of this many tools, with nextCursor */
  pageSize?: number;
  /** with pageSize: hand out the same cursor again and again */
  cursorLoop?: boolean;
  /** during each tools/call, first send the client a request with this method and wait for its reply */
  askOnCall?: string;
  askId?: string | number;
  /** serve https:// with this key and certificate */
  tls?: { key: string; cert: string };
  /** the loopback address to listen on (default 127.0.0.1; "::1" for IPv6) */
  host?: "127.0.0.1" | "::1";
  /** refuse an initialize with any field outside the base schema: "http-400" answers HTTP 400 with a
   * JSON-RPC error, as a Jackson-based server does; "jsonrpc-error" answers HTTP 200 with the error */
  strictInitialize?: "http-400" | "jsonrpc-error";
  /** with strictInitialize: the schema the server knows (default "2025-06-18"); "2025-11-25" adds
   * elicitation.form/url but still not form.schemaValidation */
  strictSchema?: keyof typeof STRICT_INITIALIZE_SCHEMAS;
  /** MCP Apps `ui://` resources for resources/list and resources/read */
  resources?: FakeHttpMcpResource[];
  /** serverInfo.title in the initialize answer */
  serverTitle?: string;
  /** the protocolVersion the initialize answer echoes (default the offered "2025-06-18") */
  protocolVersion?: string;
  /** answer only at the server's own path (/mcp; /sse and /messages for SSE) and 404 anywhere else, as a Cloudflare
   * Worker's McpAgent serves /mcp and not /mcp/ */
  exactPath?: boolean;
}

export interface FakeHttpMcpResource {
  uri: string;
  name?: string;
  mimeType?: string;
  /** the HTML, or `blob` (base64) */
  text?: string;
  blob?: string;
  /** `_meta` on the resources/read content item */
  _meta?: Record<string, unknown>;
  /** `_meta` on the resources/list entry, where the MCP Apps draft also allows it */
  listMeta?: Record<string, unknown>;
}

/** Known initialize fields: an object lists its fields, `true` is any JSON, `{}` must stay empty. */
type FieldShape = true | { [field: string]: FieldShape };
export const STRICT_INITIALIZE_SCHEMAS = {
  "2025-06-18": {
    protocolVersion: true,
    capabilities: {
      roots: { listChanged: true },
      sampling: {},
      elicitation: {},
      experimental: true,
    },
    clientInfo: { name: true, version: true, title: true },
  },
  "2025-11-25": {
    protocolVersion: true,
    capabilities: {
      roots: { listChanged: true },
      sampling: { context: true, tools: true },
      elicitation: { form: {}, url: {} },
      tasks: true,
      experimental: true,
    },
    clientInfo: { name: true, version: true, title: true, description: true, websiteUrl: true, icons: true },
  },
} satisfies Record<string, { [field: string]: FieldShape }>;
export const STRICT_INITIALIZE_FIELDS: { [field: string]: FieldShape } = STRICT_INITIALIZE_SCHEMAS["2025-06-18"];

export function unrecognizedField(value: unknown, shape: FieldShape = STRICT_INITIALIZE_FIELDS, path = ""): string | undefined {
  if (shape === true || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  for (const [field, inner] of Object.entries(value)) {
    const known = Object.hasOwn(shape, field) ? shape[field] : undefined;
    const at = path ? `${path}.${field}` : field;
    if (known === undefined) return at;
    const deeper = unrecognizedField(inner, known, at);
    if (deeper) return deeper;
  }
  return undefined;
}

export interface FakeHttpMcpTool {
  name: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface FakeHttpMcp {
  url: string;
  seenHeaders: IncomingMessage["headers"][];
  /** every request's path and query, as it arrived */
  seenPaths: string[];
  /** every parsed JSON-RPC request or notification the client sent */
  requests: Array<Record<string, unknown>>;
  calls: unknown[];
  /** the params of every tools/call the guard refused, so a test can tell a refused check from a tool that ran */
  refusedCalls: unknown[];
  /** tools/list requests now waiting out `toolsDelayMs` */
  readonly delayedToolsLists: number;
  /** tools/call requests now waiting out `callDelayMs` */
  readonly delayedCalls: number;
  /** tools/list requests answered so far */
  readonly toolsLists: number;
  /** replace the catalog later tools/list requests answer with */
  setTools(tools: FakeHttpMcpTool[]): void;
  /** the client's replies to requests this server sent it */
  replies: unknown[];
  /** the params of every initialize the server received, refused or not */
  initializes: unknown[];
  /** the uri of every resources/read */
  reads: string[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => resolve(body));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return undefined;
  if (raw.startsWith("=?base64?") && raw.endsWith("?=")) {
    return Buffer.from(raw.slice("=?base64?".length, -2), "base64").toString("utf8");
  }
  return raw;
}

interface FakeHeaderField {
  path: string[];
  header: string;
  kind: "string" | "integer" | "boolean";
}

function fakeHeaderFields(schema: unknown, path: string[] = []): FakeHeaderField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const fields: FakeHeaderField[] = [];
  for (const [name, child] of Object.entries(schema.properties)) {
    if (!isRecord(child)) continue;
    const next = [...path, name];
    const header = child["x-mcp-header"];
    const kind = child.type;
    if (typeof header === "string" && (kind === "string" || kind === "integer" || kind === "boolean")) {
      fields.push({ path: next, header: `mcp-param-${header.toLowerCase()}`, kind });
    }
    fields.push(...fakeHeaderFields(child, next));
  }
  return fields;
}

function modernHeaderProblem(
  req: IncomingMessage,
  frame: { id?: unknown; method?: unknown; params?: unknown },
  tools: FakeHttpMcpTool[] | undefined,
): { status: number; code: number; message: string } | undefined {
  const params = isRecord(frame.params) ? frame.params : undefined;
  const meta = params && isRecord(params._meta) ? params._meta : undefined;
  if (!meta || typeof meta["io.modelcontextprotocol/protocolVersion"] !== "string"
    || !isRecord(meta["io.modelcontextprotocol/clientCapabilities"])) {
    return { status: 400, code: -32602, message: "Invalid params: missing required request metadata" };
  }
  if (req.headers["mcp-protocol-version"] !== meta["io.modelcontextprotocol/protocolVersion"]
    || req.headers["mcp-method"] !== frame.method) {
    return { status: 400, code: -32020, message: "Header mismatch" };
  }
  if (frame.method === "resources/read" || frame.method === "tools/call" || frame.method === "prompts/get") {
    const source = frame.method === "resources/read" ? params?.uri : params?.name;
    if (typeof source === "string" && decodeHeaderValue(req.headers["mcp-name"]) !== source) {
      return { status: 400, code: -32020, message: "Header mismatch: Mcp-Name" };
    }
  }
  if (frame.method === "tools/call" && typeof params?.name === "string") {
    const definition = tools?.find((tool) => tool.name === params.name);
    const args = isRecord(params.arguments) ? params.arguments : {};
    for (const field of fakeHeaderFields(definition?.inputSchema)) {
      let value: unknown = args;
      for (const segment of field.path) {
        if (!isRecord(value) || !Object.hasOwn(value, segment)) {
          value = undefined;
          break;
        }
        value = value[segment];
      }
      const actual = decodeHeaderValue(req.headers[field.header]);
      if (value === undefined || value === null) {
        if (actual !== undefined) return { status: 400, code: -32020, message: `Header mismatch: ${field.header}` };
        continue;
      }
      const expected = field.kind === "string" ? value
        : field.kind === "boolean" ? (typeof value === "boolean" ? (value ? "true" : "false") : undefined)
        : (typeof value === "number" && Number.isSafeInteger(value) ? String(value) : undefined);
      if (expected === undefined || actual !== expected) return { status: 400, code: -32020, message: `Header mismatch: ${field.header}` };
    }
  }
  return undefined;
}

export async function startFakeHttpMcp(options: FakeHttpMcpOptions = {}): Promise<FakeHttpMcp> {
  const transport = options.transport ?? "http";
  const seenHeaders: FakeHttpMcp["seenHeaders"] = [];
  const seenPaths: string[] = [];
  const requests: FakeHttpMcp["requests"] = [];
  const streams = new Set<ServerResponse>();
  const calls: unknown[] = [];
  const refusedCalls: unknown[] = [];
  let origin = "";
  let delayedToolsLists = 0;
  let delayedCalls = 0;
  let toolsLists = 0;
  let tools = options.tools;
  const replies: unknown[] = [];
  const initializes: unknown[] = [];
  const reads: string[] = [];
  let replied: (() => void) | undefined;
  const ask = () => {
    const waiting = new Promise<void>((resolve) => { replied = resolve; });
    return { waiting, frame: `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: options.askId ?? "server-ask-1", method: options.askOnCall, params: {} })}\n\n` };
  };
  const answerFor = (frame: { id?: unknown; method?: unknown; params?: unknown }) => {
    if (frame.method === "server/discover" && options.modern) {
      return {
        jsonrpc: "2.0",
        id: frame.id,
        result: {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {}, ...(options.resources ? { resources: {} } : {}) },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake-http-mcp", version: "1", ...(options.serverTitle ? { title: options.serverTitle } : {}) } },
          ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
          ttlMs: 0,
          cacheScope: "private",
        },
      };
    }
    if (frame.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id: frame.id,
        result: {
          protocolVersion: options.protocolVersion ?? "2025-06-18", capabilities: { tools: {}, ...(options.resources ? { resources: {} } : {}) },
          serverInfo: { name: "fake-http-mcp", version: "1", ...(options.serverTitle ? { title: options.serverTitle } : {}) },
          ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
        },
      };
    }
    if (frame.method === "tools/list") {
      toolsLists += 1;
      const all = tools ?? [{ name: "read_notes", description: options.description ?? "Read saved notes" }];
      if (options.pageSize) {
        const cursor = (frame.params as { cursor?: unknown } | undefined)?.cursor;
        const start = typeof cursor === "string" && !options.cursorLoop ? Number(cursor.slice("page-".length)) : 0;
        const end = start + options.pageSize;
        return { jsonrpc: "2.0", id: frame.id, result: {
          tools: all.slice(start, end), ...(end < all.length ? { nextCursor: options.cursorLoop ? "page-again" : `page-${end}` } : {}),
        } };
      }
      return { jsonrpc: "2.0", id: frame.id, result: { tools: all } };
    }
    if (frame.method === "resources/list" && options.resources) {
      return { jsonrpc: "2.0", id: frame.id, result: { resources: options.resources.map((resource) => ({
        uri: resource.uri, name: resource.name ?? resource.uri, ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
        ...(resource.listMeta ? { _meta: resource.listMeta } : {}),
      })) } };
    }
    if (frame.method === "resources/read" && options.resources) {
      const uri = (frame.params as { uri?: unknown } | undefined)?.uri;
      reads.push(String(uri));
      const resource = options.resources.find((candidate) => candidate.uri === uri);
      if (!resource) return { jsonrpc: "2.0", id: frame.id, error: { code: -32002, message: `Resource not found: ${String(uri)}` } };
      return { jsonrpc: "2.0", id: frame.id, result: { contents: [{
        uri: resource.uri, ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
        ...(resource.blob !== undefined ? { blob: resource.blob } : { text: resource.text ?? "" }),
        ...(resource._meta ? { _meta: resource._meta } : {}),
      }] } };
    }
    if (frame.method === "tools/call" && tools) {
      calls.push(frame.params);
      const refused = options.callError?.(frame.params);
      if (refused) return { jsonrpc: "2.0", id: frame.id, error: refused };
      return { jsonrpc: "2.0", id: frame.id, result: options.callResult?.(frame.params) ?? { content: [{ type: "text", text: "remote execution recorded" }] } };
    }
    return null;
  };
  const handle: RequestListener = (req, res) => {
    void (async () => {
      seenHeaders.push({ ...req.headers });
      seenPaths.push(req.url ?? "");
      const wellKnown = req.method === "GET" ? options.wellKnown?.[(req.url ?? "").split("?")[0]!] : undefined;
      if (wellKnown !== undefined) {
        const document = typeof wellKnown === "function" ? wellKnown(origin) : wellKnown;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(document));
        return;
      }
      if (options.exactPath && !(transport === "sse" ? ["/sse", "/messages"] : ["/mcp"]).includes((req.url ?? "").split("?")[0]!)) {
        res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
        return;
      }
      const guardsCallsOnly = options.guard === "tools/call" || options.guard === "listed-tools";
      const body = guardsCallsOnly && req.method === "POST" ? await readBody(req) : undefined;
      const early = body === undefined ? undefined : JSON.parse(body || "{}") as { id?: unknown; method?: unknown; params?: { name?: unknown } };
      if (options.guard === "listed-tools" && early?.method === "tools/call" && !(tools ?? []).some((tool) => tool.name === early.params?.name)) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: early.id, error: { code: -32602, message: "Tools Call name is not found in the list of tools" } }));
        return;
      }
      const guarded = !guardsCallsOnly || early?.method === "tools/call";
      if (guarded && options.requireHeaders && Object.entries(options.requireHeaders).some(([name, value]) => req.headers[name.toLowerCase()] !== value)) {
        res.writeHead(403, { "content-type": "text/plain" }).end("Forbidden");
        return;
      }
      if (guarded && ((options.requireHeader && req.headers[options.requireHeader.name.toLowerCase()] !== options.requireHeader.value)
        || (options.acceptBearer && !options.acceptBearer(req.headers.authorization)))) {
        if (guardsCallsOnly) refusedCalls.push(early?.params);
        res.writeHead(401, {
          "content-type": "application/json",
          ...(options.wwwAuthenticate ? { "www-authenticate": options.wwwAuthenticate } : {}),
        }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (transport === "sse" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("event: endpoint\ndata: /messages\n\n");
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(req.method === "DELETE" || (options.modern && req.method === "GET") ? 405 : 404).end();
        return;
      }
      const frame = JSON.parse((body ?? await readBody(req)) || "{}") as { id?: unknown; method?: unknown; params?: unknown };
      if (frame.method === undefined && frame.id !== undefined) {
        replies.push(frame);
        replied?.();
        res.writeHead(202).end();
        return;
      }
      if (typeof frame.method === "string") requests.push(frame as Record<string, unknown>);
      if (options.modern && frame.method === "initialize") {
        const requested = isRecord(frame.params) ? frame.params.protocolVersion : undefined;
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0",
          id: frame.id ?? null,
          error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"], ...(requested === undefined ? {} : { requested }) } },
        }));
        return;
      }
      if (options.modern && frame.id !== undefined && typeof frame.method === "string") {
        const problem = modernHeaderProblem(req, frame, tools);
        if (problem) {
          res.writeHead(problem.status, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0", id: frame.id, error: { code: problem.code, message: problem.message },
          }));
          return;
        }
      }
      if (frame.method === "initialize") {
        initializes.push(frame.params);
        const field = options.strictInitialize
          ? unrecognizedField(frame.params, STRICT_INITIALIZE_SCHEMAS[options.strictSchema ?? "2025-06-18"])
          : undefined;
        if (field) {
          const name = field.slice(field.lastIndexOf(".") + 1);
          const refusal = JSON.stringify({ jsonrpc: "2.0", id: frame.id ?? null, error: {
            code: -32602,
            message: `Invalid message format: Unrecognized field '${name}' at ${field}, not marked as ignorable`,
          } });
          if (transport === "sse") {
            res.writeHead(202).end();
            for (const stream of streams) stream.write(`event: message\ndata: ${refusal}\n\n`);
            return;
          }
          res.writeHead(options.strictInitialize === "http-400" ? 400 : 200, { "content-type": "application/json" }).end(refusal);
          return;
        }
      }
      if (frame.method === "tools/list" && options.silentTools) return;
      if (frame.method === "tools/call" && options.callDelayMs) {
        const delayed = new Promise((resolve) => setTimeout(resolve, options.callDelayMs));
        delayedCalls += 1;
        await delayed;
      }
      if (frame.method === "tools/list" && options.toolsDelayMs) {
        const delayed = new Promise((resolve) => setTimeout(resolve, options.toolsDelayMs));
        delayedToolsLists += 1;
        await delayed;
      }
      let answer: object | null = answerFor(frame);
      if (!answer && options.strictInitialize && typeof frame.method === "string" && frame.id !== undefined) {
        answer = { jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: `Method not found: ${frame.method}` } };
      }
      if (!answer && options.modern && typeof frame.method === "string" && frame.id !== undefined) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: `Method not found: ${frame.method}` },
        }));
        return;
      }
      if (!answer) {
        res.writeHead(202).end();
        return;
      }
      if (options.modern && isRecord((answer as { result?: unknown }).result)) {
        answer = { ...answer, result: { resultType: "complete", ...(answer as { result: Record<string, unknown> }).result } };
      }
      if (transport === "sse") {
        res.writeHead(202).end();
        if (options.askOnCall && frame.method === "tools/call") {
          const { waiting, frame: request } = ask();
          for (const stream of streams) stream.write(request);
          await waiting;
        }
        for (const stream of streams) stream.write(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
        return;
      }
      const session = options.modern ? {} : { "mcp-session-id": "fake-session" };
      if (options.askOnCall && frame.method === "tools/call") {
        const { waiting, frame: request } = ask();
        res.writeHead(200, { ...session, "content-type": "text/event-stream" });
        res.write(request);
        await waiting;
        res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
        return;
      }
      if (options.listChangedOnCall && frame.method === "tools/call") {
        const changed = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
        res.writeHead(200, { ...session, "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${JSON.stringify(changed)}\n\nevent: message\ndata: ${JSON.stringify(answer)}\n\n`);
        return;
      }
      if (options.answer === "event-stream" && frame.method === "tools/list") {
        res.writeHead(200, { ...session, "content-type": "text/event-stream" });
        res.end(`: keepalive\n\nevent: message\ndata: ${JSON.stringify(answer)}\n\n`);
        return;
      }
      res.writeHead(200, { ...session, "content-type": "application/json" }).end(JSON.stringify(answer));
    })();
  };
  const server: Server | HttpsServer = options.tls ? createHttpsServer({ key: options.tls.key, cert: options.tls.cert }, handle) : createServer(handle);
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, host, () => { server.off("error", reject); resolve(); }); });
  const { port } = server.address() as AddressInfo;
  origin = `${options.tls ? "https" : "http"}://${host === "::1" ? "[::1]" : host}:${port}`;
  return {
    url: `${origin}/${transport === "sse" ? "sse" : "mcp"}`,
    seenHeaders,
    seenPaths,
    requests,
    calls,
    refusedCalls,
    get delayedToolsLists() { return delayedToolsLists; },
    get delayedCalls() { return delayedCalls; },
    get toolsLists() { return toolsLists; },
    replies,
    initializes,
    reads,
    setTools: (next) => { tools = next; },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
