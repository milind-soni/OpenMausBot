// A URL MCP server's secret headers stay with the broker: the turn's server list points the engine at
// `http://127.0.0.1:<broker>/b/<token>/mcp-<name>` with no headers, and the broker adds them for the server's real
// address. The token is bound to the conversation and reused for its later turns while the servers are the same, so a
// long-lived engine process keeps its MCP sessions (the driver's launch key stays the same); it slides with each turn
// and ends at its TTL, or when the servers change. A server that failed when the engine started gets the conversation a
// new token on its next turn, so the engine starts again and reconnects instead of keeping that failed connection.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { listNames } from "../../shared/place-view.ts";
import { onConfigSaved } from "../config.ts";
import type { McpServerSpec } from "../contracts.ts";
import type { McpServerApp } from "../mcp-server-app.ts";
import { serverLine } from "../server-lines.ts";
import { botBox, type BoxBroker } from "./box.ts";
import { brokerUrl, type BrokerGrant } from "./broker.ts";

export interface BrokerTurn { botId: string; threadId: string }

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const MAX_REMEMBERED = 10_000;
/** The live token per conversation, the servers it was minted for, their names, and the broker that holds it. */
const remembered = new Map<string, { token: string; fingerprint: string; grant: string; names: string[]; broker: BoxBroker }>();
const conversation = (turn: BrokerTurn) => `${turn.botId}\u0000${turn.threadId}`;

/** A token the conversation no longer uses is revoked, not just forgotten: each turn slides every token of its
 * conversation, so a forgotten one would keep an old server's headers usable through the broker. */
function revokeRemembered(key: string): void {
  const known = remembered.get(key);
  if (known) known.broker.revoke(known.token);
  remembered.delete(key);
}

function mcpGrantView(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const { resultBudget: _ignored, ...rest } = entry as Record<string, unknown>;
  return rest;
}

/** Revokes remembered broker tokens for any URL MCP server whose config changed or was removed. */
export function revokeChangedMcpGrants(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): void {
  if (isDeepStrictEqual(before, after)) return;
  for (const [key, known] of remembered) if (known.names.some((name) => !isDeepStrictEqual(mcpGrantView(before?.[name]), mcpGrantView(after?.[name])))) revokeRemembered(key);
}

// A server changed or removed in Settings stops being reachable with the headers it had.
onConfigSaved((before, after) => {
  revokeChangedMcpGrants(before.mcpServers as Record<string, unknown> | undefined, after.mcpServers as Record<string, unknown> | undefined);
});

/** The grant name for a server: one URL server per name per conversation. */
export function mcpGrantName(name: string): string {
  return `mcp-${name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 48)}`;
}

/** Test seam: forget every remembered token. */
export function forgetBrokeredMcp(): void { remembered.clear(); }

/** The turn's custom servers with every URL server's headers moved to the broker; unchanged when the broker is off.
 * `appFor`: the connected app a sign-in refusal points to instead, for a server sent no credentials (broker-mcp-refusal.ts). */
export function brokerRemoteMcp(
  custom: Record<string, McpServerSpec>,
  turn: BrokerTurn,
  broker: BoxBroker | null = botBox.broker(),
  appFor?: (name: string, url: string) => McpServerApp | null,
): Record<string, McpServerSpec> {
  if (!broker) return custom;
  // A turn starting on this conversation keeps its earlier grants alive (a long-lived engine process reuses them).
  broker.touchThread(turn.threadId);
  const out: Record<string, McpServerSpec> = {};
  const grants: Record<string, BrokerGrant> = {};
  const brokered: string[] = [];
  for (const [name, server] of Object.entries(custom)) {
    if (!("url" in server) || typeof server.url !== "string" || !NAME.test(name)) { out[name] = server; continue; }
    const app = Object.values(server.headers ?? {}).some((value) => value !== "") ? null : appFor?.(name, server.url);
    grants[mcpGrantName(name)] = { upstream: server.url, headers: { ...server.headers }, mcpServer: name, ...(app ? { mcpApp: app } : {}), ...(server.type === "sse" ? { mcpSse: true as const } : {}) };
    brokered.push(name);
  }
  const key = conversation(turn);
  if (!brokered.length) { revokeRemembered(key); return custom; }
  const structure = Object.entries(grants).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, grant]) => [name, {
    upstream: grant.upstream,
    ...(grant.mcpServer ? { mcpServer: grant.mcpServer } : {}),
    ...(grant.mcpApp ? { mcpApp: grant.mcpApp } : {}),
    ...(grant.mcpSse ? { mcpSse: true as const } : {}),
  }]);
  const fingerprint = createHash("sha256").update(JSON.stringify(structure)).digest("hex");
  const known = remembered.get(key);
  let token = known && known.fingerprint === fingerprint && broker.lookup(known.token, known.grant).ok ? known.token : null;
  if (token) broker.updateThreadGrants({ botId: turn.botId, threadId: turn.threadId, grants });
  if (!token) {
    revokeRemembered(key);
    token = broker.mintForThread({ botId: turn.botId, threadId: turn.threadId, grants }).token;
    remembered.set(key, { token, fingerprint, grant: mcpGrantName(brokered[0]!), names: brokered, broker });
    if (remembered.size > MAX_REMEMBERED) revokeRemembered(remembered.keys().next().value!);
  }
  for (const name of brokered) {
    const server = custom[name] as McpServerSpec & { url: string; type?: string };
    out[name] = { ...server, url: brokerUrl(broker.port, token, mcpGrantName(name)), headers: {} } as McpServerSpec;
  }
  return out;
}

/** The engine of this conversation's turn reported servers that failed when it started: when any is a URL server it
 * reaches through the broker, its next turn gets a new token, so the driver starts the engine again and it reconnects.
 * The servers that will, by name. */
export function retryBrokeredMcp(turn: BrokerTurn, failed: readonly string[]): string[] {
  const known = remembered.get(conversation(turn));
  const retried = known ? failed.filter((name) => known.names.includes(name)) : [];
  // The turn that reported it is still running on this token, so its other servers keep it until the next turn: a
  // fingerprint no turn can match makes that turn revoke it and mint a new one.
  if (retried.length && known) known.fingerprint = "";
  return retried;
}

/** Returns whether a conversation currently mounts this URL MCP server through the credential broker. */
export function isBrokeredMcp(turn: BrokerTurn, name: string): boolean {
  const known = remembered.get(conversation(turn));
  return Boolean(known && known.names.includes(name) && known.broker.lookup(known.token, mcpGrantName(name)).ok);
}

/** Updates a live brokered MCP grant's Authorization header after an in-turn OAuth bearer renewal. */
export function refreshBrokeredMcpBearer(turn: BrokerTurn, name: string, token: string): boolean {
  const known = remembered.get(conversation(turn));
  if (!known || !known.names.includes(name)) return false;
  const verdict = known.broker.lookup(known.token, mcpGrantName(name));
  if (!verdict.ok) return false;
  verdict.grant.headers.authorization = `Bearer ${token}`;
  return true;
}

/** What the chat says when URL servers didn't connect as the engine started, and when they will, in `language`. */
export function mcpReconnectLine(names: readonly string[], language?: string): string {
  return names.length === 1
    ? serverLine(language, "server.mcp.reconnect.one", { name: names[0]! })
    : serverLine(language, "server.mcp.reconnect.many", { names: listNames(names, language) });
}
