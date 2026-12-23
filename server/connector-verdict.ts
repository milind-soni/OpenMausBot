// The harness-side verdict for connected-app tool calls: every Composio call crosses POST /api/internal/connectors/mcp,
// where the loopback token names the bot. Unrecognized argument shapes are denied: "this bot may call exactly these tools"
// must hold even against a model that garbles the protocol.
import { CONNECTOR_TOOL_NAME_PATTERN, type ConnectorToolGrant } from "../shared/wire.ts";
import { EMAIL_SLUG } from "../shared/email.ts";
import { canonicalToolName } from "../shared/outbound.ts";
import { APP_SANDBOX_TOOLS, appSandboxUse } from "../shared/app-sandbox.ts";

/** The connected apps' sandbox: Composio's code tools. Code run there can reach any connected app, past a bot's per-app
 * grants and scopes, and can put a file in Composio's storage behind a link anyone can open. The managed connection
 * service never has it. With the person's own Composio key every bot runs it only at Full access, only by a direct call,
 * never while its scopes limit its apps (a read-only app holds even at Full access); a run waits on the person's approval
 * only where a send would (server/outbound-hold.ts). */
export { APP_SANDBOX_TOOLS };

/** The service Composio's own tools are named for (COMPOSIO_REMOTE_WORKBENCH → composio). */
export const APP_SANDBOX_SERVICE = "composio";

/** A bot asked to run code in the apps' sandbox below Full access, with its apps limited, or inside a batch. */
export const APP_SANDBOX_REFUSAL = "This call was not performed. Running code in the apps' sandbox is not available on OpenMausBot's "
  + "connected-apps service. With the person's own Composio key, a bot runs it only at Full access, only by calling "
  + "COMPOSIO_REMOTE_WORKBENCH or COMPOSIO_REMOTE_BASH_TOOL directly (never inside COMPOSIO_MULTI_EXECUTE_TOOL). "
  + "It never runs while the bot's settings limit its connected apps, such as an app set to read only, "
  + "because that code could reach past the limit. Use a direct app tool, or tell the person what this needs.";

/** A JSON-RPC batch: the checks here read one request, so more than one at a time is never sent on. */
export const BATCH_REFUSAL = "This request was not performed. Send one request at a time: batches of requests are not accepted.";

const OPAQUE_CODE_REFUSAL = "OpenMausBot cannot verify this code against this bot's tool grants. Use a direct app tool.";

/** The bot fields the sandbox's rule reads. */
type SandboxBot = { connectorScopes?: unknown; connectorTools?: unknown };

/** Whether the apps' sandbox may be offered to a bot at all: a bot whose scopes limit its apps never gets it. */
export const appSandboxAllowed = (bot: { connectorScopes?: unknown }): boolean => bot.connectorScopes === undefined;

/** The relay's rule for the apps' sandbox, judged again each time it is asked (at dispatch too, with the bot as it is then).
 * `available`: the bot's apps run on the person's own Composio key and the turn is at Full access. `open`: this request is a
 * direct call (`direct`), it is available, and the bot's scopes limit nothing. `refused`: the request must not go out. That is
 * any bot's sandbox call that is not open or that hides inside another tool or a batch, and any other code call (`opaque`)
 * by a bot with per-app grants. `refusal` is what the bot is told. */
export function appSandboxRule(frame: unknown, available: () => boolean): {
  direct: boolean;
  open(bot: SandboxBot): boolean;
  refused(bot: SandboxBot, opaque: boolean): boolean;
  refusal: string;
} {
  const use = appSandboxUse(frame);
  const direct = use === "direct";
  const open = (bot: SandboxBot) => direct && appSandboxAllowed(bot) && available();
  return {
    direct, open,
    refused: (bot, opaque) => use === "hidden" || (direct && !open(bot)) || (opaque && bot.connectorTools !== undefined && !open(bot)),
    refusal: use === "none" ? OPAQUE_CODE_REFUSAL : APP_SANDBOX_REFUSAL,
  };
}

/** The last check before a request leaves for Composio (composio.relayMcp). Security: `allowed` is true only from a bot's
 * relay, on the person's own Composio key, for a run the person approved on a card or by setting the bot to Full access. Any other caller's sandbox call is answered
 * here and never sent: the managed connection service has no sandbox. So is one hidden inside another tool, and any batch of
 * requests, which no check upstream of here reads. */
export function appSandboxRelayRefusal(payload: unknown, allowed: boolean): { status: number; bytes: Uint8Array; contentType: string } | null {
  const use = appSandboxUse(payload);
  if (!Array.isArray(payload) && (use === "none" || (use === "direct" && allowed))) return null;
  const id = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as { id?: unknown }).id ?? null : null;
  const text = Array.isArray(payload) && use === "none" ? BATCH_REFUSAL : APP_SANDBOX_REFUSAL;
  const answer = { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
  return { status: 200, bytes: new TextEncoder().encode(JSON.stringify(answer)), contentType: "application/json" };
}

export { withheldFileLinks } from "./connector-file-links.ts";

/** The only Composio meta-tool whose arguments name target tools. */
export const COMPOSIO_MULTI_EXECUTE_TOOL = "COMPOSIO_MULTI_EXECUTE_TOOL";

export type ConnectorCall =
  | { kind: "passthrough" }
  | { kind: "tools"; invoked: string; names: string[] }
  | { kind: "unrecognized"; invoked: string; reason: string };

export interface ConnectorDenial {
  tool: string;
  /** null when the name carries no service prefix at all. */
  service: string | null;
  /** the service is granted but the exact tool is not on its list. */
  onGrantedService: boolean;
}

export interface ConnectorVerdict {
  allowed: boolean;
  legacy: boolean;
  denials: ConnectorDenial[];
  rule: string;
}

/** Composio's upper-snake prefix before the first underscore, lowercased (GMAIL_SEND_EMAIL → gmail); no underscore, no service.
 * A leading underscore is part of the slug (`_1PASSWORD_GET_ITEM` → `_1password`). */
export function serviceSlugFor(tool: string): string | null {
  const start = tool.startsWith("_") ? 1 : 0;
  const underscore = tool.indexOf("_", start);
  if (underscore <= start) return null;
  return tool.slice(0, underscore).toLowerCase();
}

/** Real slugs may contain underscores (bland_ai), so the longest matching candidate wins over the plain split. */
export function serviceSlugForCandidates(tool: string, candidates: readonly string[]): string | null {
  let match: string | null = null;
  for (const candidate of candidates) {
    if (tool.startsWith(candidate.toUpperCase() + "_") && (match === null || candidate.length > match.length)) {
      match = candidate;
    }
  }
  return match;
}

export function connectorCallFromFrame(payload: unknown): ConnectorCall {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { kind: "passthrough" };
  const frame = payload as { method?: unknown; params?: unknown };
  if (frame.method !== "tools/call") return { kind: "passthrough" };
  const params = frame.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { kind: "unrecognized", invoked: "tools/call", reason: "the call carried no params object" };
  }
  const given = (params as { name?: unknown }).name;
  if (typeof given !== "string" || !given) {
    return { kind: "unrecognized", invoked: "tools/call", reason: "the call named no tool" };
  }
  // Composio reads a name in any letter case; so does every check from here on.
  const name = canonicalToolName(given);
  if (name === COMPOSIO_MULTI_EXECUTE_TOOL) {
    return multiExecuteCall(name, (params as { arguments?: unknown }).arguments);
  }
  if (name.startsWith("COMPOSIO_")) return { kind: "passthrough" };
  // Per-service connection cards keep their card flow in any spelling.
  if (name.endsWith("_MANAGE_CONNECTIONS") || name.endsWith("_WAIT_FOR_CONNECTIONS")) {
    return { kind: "passthrough" };
  }
  if (!CONNECTOR_TOOL_NAME_PATTERN.test(name)) {
    return { kind: "unrecognized", invoked: name, reason: "the tool name is not a Composio tool name" };
  }
  return { kind: "tools", invoked: name, names: [name] };
}

/** Composio's schema is a 1-50 item `tools` array of { tool_slug, arguments } (a legacy single { tool_slug } is accepted); anything else is denied. */
function multiExecuteCall(invoked: string, args: unknown): ConnectorCall {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { kind: "unrecognized", invoked, reason: "the arguments were not an object" };
  }
  const tools = (args as { tools?: unknown }).tools;
  const singleSlug = (args as { tool_slug?: unknown }).tool_slug;
  if (Array.isArray(tools)) {
    if (tools.length === 0) {
      return { kind: "unrecognized", invoked, reason: "the tools list was empty" };
    }
    const names: string[] = [];
    for (const item of tools) {
      const slug = item && typeof item === "object" && !Array.isArray(item)
        ? (item as { tool_slug?: unknown }).tool_slug
        : undefined;
      if (typeof slug !== "string" || !slug) {
        return { kind: "unrecognized", invoked, reason: "an entry in the tools list named no tool_slug" };
      }
      names.push(canonicalToolName(slug));
    }
    return { kind: "tools", invoked, names };
  }
  if (typeof singleSlug === "string" && singleSlug) {
    return { kind: "tools", invoked, names: [canonicalToolName(singleSlug)] };
  }
  return { kind: "unrecognized", invoked, reason: "the arguments named no tools to execute" };
}

/** No record is the legacy all-tools bot; a record, even empty, allows only what it names. Service keys are own properties
 * only, so CONSTRUCTOR_X never matches an inherited property. Empty `candidates` (catalog unreachable) degrades open. */
export function evaluateConnectorTools(
  names: string[],
  grants: Record<string, ConnectorToolGrant> | undefined,
  candidates: readonly string[] = [],
): ConnectorVerdict {
  if (grants === undefined) {
    return { allowed: true, legacy: true, denials: [], rule: "composio" };
  }
  const denials: ConnectorDenial[] = [];
  let rule = "";
  for (const tool of new Set(names)) {
    const service = serviceSlugForCandidates(tool, candidates) ?? serviceSlugFor(tool);
    const grant = service !== null && Object.hasOwn(grants, service)
      ? grants[service]
      : undefined;
    if (grant && (grant.tools === "*" || grant.tools.includes(tool))) {
      if (!rule) rule = "connectorTools." + service;
      continue;
    }
    denials.push({ tool, service, onGrantedService: Boolean(grant) });
  }
  return { allowed: denials.length === 0, legacy: false, denials, rule };
}

/** What the decision log records for one tools call: a row per refused tool, or one row for a call that went through. */
export function connectorVerdictRows(
  names: string[],
  verdict: ConnectorVerdict,
): Array<{ tool: string; summary: string; decision: "auto-denied" | "auto-approved"; rule: string }> {
  if (verdict.allowed) {
    return [{ tool: names[0], summary: ("allowed " + names.join(", ")).slice(0, 240), decision: "auto-approved", rule: verdict.rule }];
  }
  return verdict.denials.map((denial) => ({
    tool: denial.tool,
    summary: denial.service === null
      ? "tool name does not name a service"
      : denial.onGrantedService
        ? "tool is not in this service's grant"
        : "service is not granted",
    decision: "auto-denied" as const,
    rule: denial.service ? "connectorTools." + denial.service : "connectorTools",
  }));
}

/** Never lists what the bot could have called instead: enumerating adjacent grants teaches the model to probe. */
export function connectorRefusalText(denials: ConnectorDenial[]): string {
  if (denials.length && denials.every((denial) => APP_SANDBOX_TOOLS.includes(denial.tool))) return APP_SANDBOX_REFUSAL;
  const named = denials.map((denial) => '"' + denial.tool + '"').join(", ");
  const one = denials.length === 1;
  return [
    named + " " + (one ? "is" : "are") + " not granted to this bot.",
    "This call was not performed.",
    "Ask the person to grant " + (one ? "it" : "these tools") + " in OpenMausBot if they want " + (one ? "it" : "them") + " run.",
  ].join(" ");
}

export function connectorUnrecognizedText(invoked: string, reason: string): string {
  return [
    "A " + invoked + " call arrived in a shape OpenMausBot could not read (" + reason + "), so it was not performed.",
    invoked === COMPOSIO_MULTI_EXECUTE_TOOL
      ? "Send it again with the tools to execute as tools: [{ tool_slug, arguments }]."
      : "Send a well-formed call that names the tools to execute.",
    "Ask the person to grant any tool this bot needs.",
  ].join(" ");
}

export function connectorScopeRefusalText(call: ConnectorCall, reason: "app" | "write" | "account", bot: string, app: string, tool: string, allowed: readonly string[] = []): string {
  if (call.kind === "unrecognized") return connectorUnrecognizedText(call.invoked, call.reason);
  if (reason === "account") {
    const guidance = call.kind === "tools" && call.invoked === COMPOSIO_MULTI_EXECUTE_TOOL
      ? `For each ${app} item, put the intended account ID in tools[].account alongside tool_slug and outside arguments. If you need another account, ask the user to allow it in Access settings.`
      : "Name one of those in the call's account field, or ask the user to allow another account under the bot's Access settings.";
    return `OpenMausBot did not run this: ${bot} may use only account id ${allowed.map((id) => `"${id}"`).join(" or ")} in ${app}. `
      + guidance;
  }
  return reason === "app"
    ? `OpenMausBot did not run this: ${bot} has not been given access to ${app}. Ask the user to allow it under the bot's Access settings, and do not retry.`
    : `OpenMausBot did not run this: ${app} is read-only for ${bot}, and ${tool} would write to it. Ask the user before trying again.`;
}

/** Connected-app services a connectorTools grant names. The built-in Email app is never in the connected-apps inventory or
 * catalog; its own tools check its grant when called. */
export function connectedAppGrantSlugs(grants: Record<string, ConnectorToolGrant>): string[] {
  return Object.keys(grants).filter((slug) => slug !== EMAIL_SLUG);
}
