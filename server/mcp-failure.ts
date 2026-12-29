// The words a person reads when a step on one of their MCP servers fails: which server, why, and what to do. Only failures
// worded by an MCP client or by this server's own proxies are recognised. A tool's own error ("thread not found") is that
// tool's answer rather than the server failing, so it gets no line and its output speaks for itself.
import { googleService } from "../shared/google-mcp.ts";
import type { BuiltInGoogleApp } from "./google-sign-in-relay.ts";
import { GOOGLE_SIGN_IN } from "./mcp-oauth-google.ts";
import { serverLine, type ServerLineKey } from "./server-lines.ts";

export type McpFailureKind = "sign-in" | "refused" | "not-found" | "timeout" | "cant-connect";

const KIND_LINE: Readonly<Record<McpFailureKind, ServerLineKey>> = {
  "sign-in": "server.mcp.problem.signIn",
  refused: "server.mcp.problem.refused",
  "not-found": "server.mcp.problem.notFound",
  timeout: "server.mcp.problem.timeout",
  "cant-connect": "server.mcp.problem.cantConnect",
};

/** Google's words for a token that lacks a scope a call needs (Google's API errors; RFC 6750 section 3.1). */
const INSUFFICIENT_SCOPE = /insufficient[ _](?:authentication[ _])?scopes?|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i;
const NAMED = String.raw`(?:The )?MCP server "[^"]+"`;
const FAILURES: ReadonlyArray<readonly [RegExp, McpFailureKind]> = [
  // The credential broker's own answers (bot-box/broker-mcp-refusal.ts).
  [new RegExp(`^${NAMED} needs a sign-in\\b`), "sign-in"],
  [new RegExp(`^${NAMED} refused the sign-in or key\\b`), "refused"],
  // Claude Code's words for a server it can't use.
  [new RegExp(`^${NAMED} needs (?:authentication|additional permissions)\\b`), "sign-in"],
  [new RegExp(`^${NAMED} rejected\\b`), "refused"],
  [new RegExp(`^${NAMED} (?:is not connected|session expired)\\b`), "cant-connect"],
  [/^Dynamic Client Registration rejected\b/, "sign-in"],
  [/^HTTP 401 dialing /, "sign-in"],
  [/^HTTP 403 dialing /, "refused"],
  [/^HTTP 404 dialing /, "not-found"],
  [/^HTTP (?:408|504) dialing /, "timeout"],
  // Any other "<cause> dialing <address>": Claude Code hides the cause when the address holds a token.
  [/^\S+(?: \d{3})? dialing /, "cant-connect"],
  [/^(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/, "cant-connect"],
  [/^ETIMEDOUT\b/, "timeout"],
  // The remote proxy's words (mcp-remote-proxy.ts) and the MCP SDK's.
  [/^This MCP server refused (?:its credentials|the request)\b/, "refused"],
  [/^This MCP server closed the session \(HTTP 404\) and then refused\b/, "refused"],
  [/^This MCP server closed the session \(HTTP 404\), and a new session could not be opened\b/, "cant-connect"],
  [/^This MCP server's address was not found\b/, "not-found"],
  [/^Could not reach this MCP server\b/, "cant-connect"],
  [/^Request timed out\b/, "timeout"],
  [/^Connection closed\b/, "cant-connect"],
  // The chat runtime's MCP client (drivers/chat-mcp-tools.ts).
  [/^MCP (?:request|startup) timed out\b/, "timeout"],
  [/^MCP (?:server could not start|server exited|server input closed|session closed)\b/, "cant-connect"],
];

/** What the engine said, out of the JSON a step's output may be: the chat runtime's `{ ok, result }`, or MCP's own content list. */
function reportedText(output: string): string {
  try {
    const parsed = JSON.parse(output) as { result?: unknown } | Array<{ text?: unknown }>;
    const text = Array.isArray(parsed) ? parsed[0]?.text : parsed?.result;
    return typeof text === "string" ? text : output;
  } catch {
    return output;
  }
}

/** Why an MCP step failed, from the first line of what the engine reported; null when it is the tool's own error. */
export function mcpFailureKind(output: string): McpFailureKind | null {
  const first = reportedText(output).replace(/^\s*<tool_use_error>\s*/, "").split("\n", 1)[0]!.trim().replace(/^(?:Error: )?(?:MCP error -?\d+: )/, "");
  return FAILURES.find(([pattern]) => pattern.test(first))?.[1] ?? null;
}

/** The configured MCP server a step's tool belongs to, as each engine spells it: after `mcp__` with two underscores before
 * the tool (Claude Code), two underscores alone (ACP), one (the chat runtime, Pi), or a dot. The longest name that fits wins. */
export function mcpServerOfTool(tool: string, servers: readonly string[]): string | undefined {
  const name = tool.toLowerCase();
  return [...servers].sort((a, b) => b.length - a.length).find((server) => {
    const own = server.toLowerCase(), flat = own.replace(/[^a-z0-9_]+/g, "_");
    return name.startsWith(`mcp__${own}__`) || name.startsWith(`${own}__`) || name.startsWith(`${own}.`) || name.startsWith(`${flat}_`);
  });
}

/** The `problem` line for a finished step: only a failed step on a configured MCP server whose failure is recognised has one. */
export function mcpToolProblem(tool: string, ok: boolean | undefined, output: string | undefined, configured: readonly string[] | Readonly<Record<string, unknown>>, language?: string,
  builtInApp?: BuiltInGoogleApp | null): { problem?: string } {
  if (ok !== false || !output) return {};
  const servers = Array.isArray(configured) ? configured : Object.keys(configured);
  const server = mcpServerOfTool(tool, servers);
  if (!server) return {};
  const kind = mcpFailureKind(output);
  // Only the entry the Google card made: a server someone set up under such a name before is theirs.
  const entry = Array.isArray(configured) ? undefined : (configured as Record<string, { url?: unknown; oauth?: { clientId?: unknown } } | undefined>)[server];
  const google = entry ? googleService(server, entry.url) : undefined;
  // The built-in Google app asks for part of some services' scopes (google-sign-in-relay.ts): a call that needs the rest
  // is refused on its own, and only the person's own app can make it. Only when Google names the missing scope: a bare
  // 403 may be an API turned off, and the AI-agent refusal is every call's.
  const clientId = entry?.oauth?.clientId;
  // Asked for only here, so a failure that names no missing scope never sends the app to the relay.
  const app = google && INSUFFICIENT_SCOPE.test(output) ? (builtInApp === undefined ? GOOGLE_SIGN_IN.builtIn.current() : builtInApp) : null;
  if (google && app && (clientId === undefined || clientId === app.clientId) && (app.services[google.id]?.length ?? 0) < google.scopes.length) {
    return { problem: serverLine(language, "server.mcp.problem.googleScope", { name: google.label }) };
  }
  if (!kind) return {};
  // A Google service refusing its sign-in is most often a Google app not made for an AI agent: say what to change.
  const agentApp = kind === "sign-in" || kind === "refused" ? google : undefined;
  return { problem: agentApp ? serverLine(language, "server.mcp.problem.google", { name: agentApp.label }) : serverLine(language, KIND_LINE[kind], { name: server }) };
}
