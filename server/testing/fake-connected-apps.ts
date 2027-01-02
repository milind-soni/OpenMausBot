// A loopback stand-in for the managed connected-apps service (cloudflare/composio-broker): the connected list, and an MCP
// endpoint that answers the Google tools the way Composio's multi-execute tool does, as the default connected account.
import { createServer } from "node:http";

import { returnsFileLink } from "../../shared/outbound.ts";
import { CALENDAR_LIST_TOOL, CALENDARS_TOOL, GMAIL_FETCH_TOOL, GMAIL_MESSAGE_TOOL, GMAIL_PROFILE_TOOL, GMAIL_THREAD_TOOL, OUTLOOK_LIST_TOOL, OUTLOOK_MESSAGE_TOOL } from "../connected-reads.ts";

export interface FakeConnectedApps {
  url: string;
  token: string;
  connected: Record<string, boolean>;
  /** The connected accounts the list names per app. */
  accounts: Record<string, Array<{ id: string; status: string }>>;
  /** While set, the connected list answers this many more times, then HTTP 503 until cleared. */
  inventoryFailsAfter?: number;
  /** Every request for the connected list, a failed one's retries included. */
  listReads: number;
  address: string;
  /** Google Calendar event resources of the primary calendar. */
  events: unknown[];
  /** Composio GMAIL_FETCH_EMAILS messages. */
  emails: unknown[];
  calendars: unknown[];
  /** Microsoft Graph message resources, as Composio's Outlook tools pass them on. */
  outlook: unknown[];
  /** A thread's messages by thread id; unset, the inbox entries with that thread id. */
  threads: Record<string, unknown[]>;
  /** While set, every Gmail tool answers with this error, as Composio passes Google's on. */
  gmailError?: string;
  /** Tools a test answers itself, by slug; a `ToolFailure` thrown there is the tool's own error. */
  answers: Record<string, (args: unknown, item: Record<string, unknown>) => unknown>;
  /** Every tool call that reached the service, with its arguments and the whole multi-execute item. */
  calls: Array<{ tool: string; arguments: unknown; item: Record<string, unknown> }>;
  /** Each file a tool call was to read: the upload request, then the bytes put to its link. */
  uploads: Array<{ request: unknown; key: string; bytes?: Buffer; contentType?: string }>;
  /** Files a file-fetching tool (a download, an attachment) answers with a link to, by the id its call names (`file_id`,
   * `attachment_id`), as Composio stages a copy on its storage; served at `/storage/<id>` with `status` (default 200). */
  staged: Record<string, { bytes: Buffer; contentType: string; status?: number; name?: string }>;
  /** The signature every staged link carries: what must never reach a bot where the server saves the file. */
  signature: string;
  /** Each request for a staged file, by id. */
  storageHits: string[];
  close(): Promise<void>;
}

type Frame = { id?: unknown; method?: string; params?: { name?: string; arguments?: { tools?: Array<Record<string, unknown>> } } };

export class ToolFailure extends Error {}
// Google's own answer for a message that is gone, as Composio passes it on.
const NOT_FOUND = "Requested entity was not found.";
const field = (value: unknown, name: string): unknown => (value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined);

export async function startFakeConnectedApps(): Promise<FakeConnectedApps> {
  const fake: Omit<FakeConnectedApps, "url" | "token" | "close"> = {
    connected: { gmail: true, googlecalendar: true }, accounts: {}, address: "me@example.test", events: [], emails: [], calls: [], threads: {}, answers: {}, outlook: [], uploads: [],
    staged: {}, signature: "fake-signature", storageHits: [], listReads: 0,
    calendars: [{ id: "me@example.test", primary: true, accessRole: "owner", selected: true }],
  };

  function answer(slug: string, args: unknown, item: Record<string, unknown>): unknown {
    if (fake.answers[slug]) return fake.answers[slug](args, item);
    if (slug.startsWith("GMAIL_") && fake.gmailError) throw new ToolFailure(fake.gmailError);
    if (slug === CALENDAR_LIST_TOOL) return { items: fake.events };
    if (slug === CALENDARS_TOOL) return { items: fake.calendars };
    if (slug === GMAIL_FETCH_TOOL) {
      const after = Number(/after:(\d+)/.exec(String(field(args, "query")))?.[1] ?? 0) * 1000;
      return { messages: fake.emails.filter((message) => Date.parse(String(field(message, "messageTimestamp"))) >= after) };
    }
    if (slug === OUTLOOK_LIST_TOOL) {
      const after = Date.parse(String(field(args, "received_date_time_ge")));
      return { value: fake.outlook.filter((message) => Date.parse(String(field(message, "receivedDateTime"))) >= after) };
    }
    if (slug === OUTLOOK_MESSAGE_TOOL) {
      const message = fake.outlook.find((one) => field(one, "id") === field(args, "message_id"));
      if (!message) throw new ToolFailure(NOT_FOUND);
      return message;
    }
    if (slug === GMAIL_PROFILE_TOOL) return { emailAddress: fake.address };
    const stagedId = String(field(args, "file_id") ?? field(args, "attachment_id") ?? "");
    if (returnsFileLink(slug) && fake.staged[stagedId]) {
      const port = (server.address() as { port: number }).port;
      return { file: { name: fake.staged[stagedId]!.name ?? `${stagedId}.pdf`, mimetype: fake.staged[stagedId]!.contentType, s3url: `http://127.0.0.1:${port}/storage/${stagedId}?X-Amz-Signature=${fake.signature}` } };
    }
    if (slug === GMAIL_MESSAGE_TOOL) {
      const message = fake.emails.find((one) => field(one, "messageId") === field(args, "message_id"));
      if (!message) throw new ToolFailure(NOT_FOUND);
      return message;
    }
    if (slug === GMAIL_THREAD_TOOL) {
      const threadId = field(args, "thread_id");
      return { messages: fake.threads[String(threadId)] ?? fake.emails.filter((message) => field(message, "threadId") === threadId) };
    }
    return { id: `fake-${slug.toLowerCase()}` };
  }

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    res.setHeader("content-type", "application/json");
    // Composio's upload link, then the bytes put to it (cloudflare/composio-broker/src/files.ts).
    if (req.method === "POST" && req.url === "/v1/files/upload") {
      const key = `fake-files/${fake.uploads.length + 1}`;
      fake.uploads.push({ request: JSON.parse(raw), key });
      return res.end(JSON.stringify({ key, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/upload/${fake.uploads.length}` }));
    }
    const put = req.method === "PUT" ? /^\/upload\/(\d+)$/.exec(req.url ?? "") : null;
    if (put && fake.uploads[Number(put[1]) - 1]) {
      Object.assign(fake.uploads[Number(put[1]) - 1]!, { bytes: Buffer.concat(chunks), contentType: req.headers["content-type"] });
      return res.end("{}");
    }
    const storage = req.method === "GET" ? /^\/storage\/([\w-]+)\?/.exec(req.url ?? "") : null;
    if (storage) {
      fake.storageHits.push(storage[1]!);
      const file = fake.staged[storage[1]!];
      res.statusCode = file?.status ?? (file ? 200 : 404);
      res.setHeader("content-type", file?.contentType ?? "text/plain");
      return res.end(res.statusCode === 200 ? file!.bytes : "AccessDenied");
    }
    // A Cloud home registers its own installation (electron/managed-composio.mjs) and checks it later.
    if (req.method === "POST" && req.url === "/v1/installations") return res.end(JSON.stringify({ token: "c".repeat(64), installationId: "fake-installation" }));
    if (req.method === "GET" && req.url === "/v1/me") return res.end(JSON.stringify({ installationId: "fake-installation" }));
    if (req.method === "GET" && req.url?.split("?")[0] === "/v1/connectors/connected") {
      fake.listReads += 1;
      if (fake.inventoryFailsAfter !== undefined && fake.inventoryFailsAfter-- <= 0) {
        res.statusCode = 503;
        return res.end(JSON.stringify({ error: "fake connected apps: account inventory down" }));
      }
      return res.end(JSON.stringify({ services: Object.fromEntries(Object.entries(fake.connected).map(([slug, connected]) =>
        [slug, { connected, ...(fake.accounts[slug] ? { accounts: fake.accounts[slug] } : {}) }])) }));
    }
    // A connection card's status check: the services it names.
    if (req.method === "GET" && req.url?.startsWith("/v1/connectors?")) {
      const asked = (new URL(req.url, "http://fake").searchParams.get("services") ?? "").split(",").filter(Boolean);
      return res.end(JSON.stringify({ services: Object.fromEntries(asked.map((slug) => [slug, { connected: fake.connected[slug] === true }])) }));
    }
    if (req.method === "POST" && req.url === "/v1/mcp") {
      const body = (raw ? JSON.parse(raw) : {}) as Frame;
      if (body.method === "initialize") {
        res.setHeader("mcp-session-id", "fake-session");
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake-connected-apps", version: "1" } } }));
      }
      if (body.method === "notifications/initialized") {
        res.statusCode = 202;
        return res.end();
      }
      if (body.method === "tools/list") {
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", description: "Run app tools", inputSchema: { type: "object" } }] } }));
      }
      if (body.method === "tools/call") {
        const items = body.params?.name === "COMPOSIO_MULTI_EXECUTE_TOOL" ? body.params.arguments?.tools ?? [{}] : [{ tool_slug: body.params?.name, arguments: body.params?.arguments }];
        const results = items.map((item, index) => {
          const slug = String(item.tool_slug ?? "");
          fake.calls.push({ tool: slug, arguments: item.arguments, item });
          let response: { successful: boolean; data: unknown; error: string | null };
          try {
            response = { successful: true, data: answer(slug, item.arguments, item), error: null };
          } catch (error) {
            if (!(error instanceof ToolFailure)) throw error;
            response = { successful: false, data: null, error: error.message };
          }
          return { tool_slug: slug, ...(items.length > 1 ? { index } : {}), response };
        });
        const text = JSON.stringify({ successful: true, data: { results }, error: null });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } }));
      }
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "fake connected apps: unknown path" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return Object.assign(fake, {
    url: `http://127.0.0.1:${port}`,
    token: "c".repeat(64),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
}
