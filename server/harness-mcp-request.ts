// One MCP request to OpenMausBot's own browser, computer, data, Email, phone or iCloud Calendar tools, made with a turn's capability: the
// stdio proxy an engine starts and the HTTP endpoint an engine reaches both answer through it.
import { DATA_INSTRUCTIONS } from "./data/instructions.ts";
import { EMAIL_INSTRUCTIONS } from "./email/instructions.ts";
import { ICLOUD_CALENDAR_INSTRUCTIONS } from "./icloud-calendar/instructions.ts";
import { PHONE_INSTRUCTIONS, PHONE_RECOVERY } from "./phones/instructions.ts";
import { HARNESS_PROXY_TIMEOUT_MS, HARNESS_PROXY_TIMEOUTS_MS } from "./harness-budget.ts";
import { capToolListResult } from "./tool-count-limit.ts";
import { toolsListResultForShareProfile } from "./tool-list-budget.ts";
import { withoutResultImages } from "./mcp-text-only.ts";

export const MAX_INPUT_BYTES = 1_048_576;
export const MAX_OUTPUT_BYTES = 16_777_216;
export type RpcId = string | number | null;
export type HarnessMcpKind = "browser" | "computer" | "data" | "email" | "device" | "icloudcalendar";

const NAMES: Record<HarnessMcpKind, string> = { browser: "Browser", computer: "Cloud computer", data: "Data", email: "Email", device: "Phone", icloudcalendar: "iCloud Calendar" };
const INSTRUCTIONS: Partial<Record<HarnessMcpKind, string>> = { data: DATA_INSTRUCTIONS, email: EMAIL_INSTRUCTIONS, device: PHONE_INSTRUCTIONS, icloudcalendar: ICLOUD_CALENDAR_INSTRUCTIONS };
const RECOVERY: Record<HarnessMcpKind, string> = {
  browser: " This failure does not establish that all browsers are unavailable. Inspect available connections with select_computer if that tool is present. Keep the requested computer and account; do not bypass a permission refusal or human takeover, and do not repeat an uncertain action without checking its result.",
  computer: " Keep working on the assigned cloud computer only; do not bypass a person's control of it, and take a fresh screenshot before repeating an action whose result is uncertain.",
  data: " The tables already loaded are unchanged; check with data_describe or SHOW TABLES before repeating a load, and do not repeat a statement whose result is uncertain.",
  email: " A send may or may not have gone; look in the Sent folder (EMAIL_SEARCH_MESSAGES) before repeating one.",
  device: PHONE_RECOVERY,
  icloudcalendar: " Reading a calendar changes nothing, so try a read once more; an event being added or changed may already be saved, so list the events before trying that again, then tell the person what failed.",
};

export function parseHarnessMcpKind(value: unknown): HarnessMcpKind | null {
  return value === "browser" || value === "computer" || value === "data" || value === "email" || value === "device" || value === "icloudcalendar" ? value : null;
}

/** Node's fetch (undici) rejects with the socket error as its `cause`: refused before anything was sent, reset or closed after. */
function unansweredText(error: unknown, name: string, timeoutMs: number): string {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  const call = `this ${name.toLowerCase()} call`;
  if (code === "ECONNREFUSED") return `OpenMausBot is restarting, so ${call} did not reach it and did not run. Wait a few seconds, then make it again.`;
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return `OpenMausBot restarted while ${call} was running, so it may or may not have taken effect. Check its result before repeating it.`;
  if ((error as { name?: unknown } | null)?.name === "TimeoutError") {
    return `OpenMausBot did not answer ${call} within ${timeoutMs / 1_000} seconds. It may still be running, or it may already have taken effect. Do not repeat it until its result is checked.`;
  }
  return error instanceof Error && !/fetch failed|abort|timeout|terminated/i.test(error.message)
    ? error.message : `${name} connection was interrupted. Do not repeat the action until its state is checked.`;
}

export function failure(id: RpcId, method: unknown, message: string, code = -32603): unknown {
  return method === "tools/call"
    ? { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: message }], isError: true } }
    : { jsonrpc: "2.0", id, error: { code, message } };
}

async function boundedJson(response: Response, name: string): Promise<unknown> {
  if (!response.body) throw new Error(`${name} server returned an empty response.`);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_OUTPUT_BYTES) throw new Error(`${name} response exceeded the size limit.`);
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(() => {}); }
}

const timeoutOrCancel = (timeout: AbortSignal, signal: AbortSignal | undefined) => signal ? AbortSignal.any([signal, timeout]) : timeout;

export async function harnessMcpRequest(
  frame: unknown,
  connection: { url: string; token: string; kind: HarnessMcpKind; toolLimit?: number; schemaProfile?: unknown; textOnly?: boolean },
  /** The caller's own cancel (Stop, or its client closing): ends the request, so the endpoint sees the disconnect and stops. */
  signal?: AbortSignal,
): Promise<unknown | undefined> {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return failure(null, null, "Invalid request.", -32600);
  const message = frame as { id?: RpcId; jsonrpc?: unknown; method?: unknown; params?: unknown };
  const id = message.id ?? null;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || (id !== null && typeof id !== "number" && typeof id !== "string")) return failure(null, null, "Invalid request.", -32600);
  if (!Object.hasOwn(message, "id")) return undefined;
  const name = NAMES[connection.kind];
  if (message.method === "initialize") return {
    jsonrpc: "2.0", id,
    result: {
      protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: `openmausbot-${connection.kind}`, version: "1" },
      ...(INSTRUCTIONS[connection.kind] ? { instructions: INSTRUCTIONS[connection.kind] } : {}),
    },
  };
  if (message.method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (message.method !== "tools/list" && message.method !== "tools/call") return failure(id, message.method, "Method not found.", -32601);
  try {
    const url = new URL(connection.url);
    if (!connection.token || url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error(`${name} connection is not configured. Start a new bot turn from OpenMausBot.`);
    }
    const body = JSON.stringify({ method: message.method, params: message.params ?? {} });
    if (Buffer.byteLength(body) > MAX_INPUT_BYTES) throw new Error(`${name} request exceeded the size limit.`);
    const response = await fetch(new URL(`/api/internal/${connection.kind}/mcp`, url), {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${connection.token}` },
      body, signal: timeoutOrCancel(AbortSignal.timeout(HARNESS_PROXY_TIMEOUTS_MS[connection.kind] ?? HARNESS_PROXY_TIMEOUT_MS), signal),
    });
    const payload = await boundedJson(response, name) as { result?: unknown; error?: unknown };
    if (!response.ok || !payload || typeof payload !== "object" || !Object.hasOwn(payload, "result")) {
      throw new Error(typeof payload?.error === "string" ? payload.error.slice(0, 2_000) : `${name} server is unavailable. Start a new bot turn or try again.`);
    }
    const log = (line: string) => console.warn(`[${connection.kind}] ${line}`);
    const result = message.method === "tools/list"
      ? toolsListResultForShareProfile(capToolListResult(payload.result, connection.toolLimit, log), connection.schemaProfile, log) : payload.result;
    if (message.method === "tools/call" && connection.textOnly === true && withoutResultImages(result)) {
      log("replaced an image in a tool's result with a note: this model reads text only");
    }
    return { jsonrpc: "2.0", id, result };
  } catch (error) {
    return failure(id, message.method, unansweredText(error, name, HARNESS_PROXY_TIMEOUTS_MS[connection.kind] ?? HARNESS_PROXY_TIMEOUT_MS) + RECOVERY[connection.kind]);
  }
}

