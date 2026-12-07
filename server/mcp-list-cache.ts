// Which of a Claude turn's MCP mounts answer the CLI from their last answers while the real server starts
// (mcp-list-front.ts), and where those answers are kept: per bot, per server, per configuration. The slow ones only:
// connected apps, the host computer's driver and the bot's own (the person's) servers, each behind one of OpenMausBot's
// stdio proxies. A team member's own apps are left out: they are that member's, and the file is the bot's. OpenMausBot's own servers answer in a few hundred ms, and some list only during a turn, so they always
// answer themselves. A server the CLI reaches by URL, or one mounted without a proxy (a result budget of 0), has no proxy
// to answer for it and is not covered.
import { createHash } from "node:crypto";
import { join } from "node:path";

import { OWN_APPS_SERVER } from "../shared/own-apps.ts";
import { DATA_DIR } from "./config.ts";
import type { SendTurnInput } from "./contracts.ts";
import { LIST_CACHE_ENV } from "./mcp-list-front.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

const PROXIES: readonly string[] = [SPAWNED_PROXIES.mcpGate, SPAWNED_PROXIES.connectors, SPAWNED_PROXIES.localComputer];
const SECRET_NAME = /key|token|secret|pass|auth|cookie|credential|session|bearer|header/i;
const SECRET_VALUE = /\b[a-f0-9]{32,}\b|\bsk-[A-Za-z0-9_-]{16,}|\bBearer\s+\S{8,}/i;
const BOT_ID = /^[\w-]{1,64}$/;

/** The mount as it decides what the server answers, without a credential or the conversation's id: two mounts with the
 * same identity are the same server with the same configuration. */
export function listIdentity(value: unknown, threadId: string, name = "", depth = 0): unknown {
  if (depth > 8) return null;
  if (typeof value === "string") {
    if (SECRET_NAME.test(name) || SECRET_VALUE.test(value)) return "<secret>";
    if (/^\s*[[{]/.test(value)) {
      try { return { json: listIdentity(JSON.parse(value), threadId, name, depth + 1) }; } catch {}
    }
    // The harness's loopback port can change between starts and changes nothing the server lists.
    const portless = value.replace(/^(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])):\d+/, "$1:<port>");
    return threadId ? portless.replaceAll(threadId, "<thread>") : portless;
  }
  if (Array.isArray(value)) return value.map((item) => listIdentity(item, threadId, name, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, listIdentity((value as Record<string, unknown>)[key], threadId, key, depth + 1)]));
  }
  return value;
}

/** Where `name`'s answers are kept for this bot and this configuration of it. Neither the server's name nor anything of
 * its configuration is readable from the path. */
export function listCacheFile(dataDir: string, botId: string, name: string, server: unknown, threadId: string): string {
  const hash = (text: string, size: number) => createHash("sha256").update(text).digest("hex").slice(0, size);
  return join(dataDir, "mcp-lists", botId, `${hash(`server ${name}`, 12)}.${hash(JSON.stringify(listIdentity(server, threadId)), 16)}.json`);
}

function proxied(server: unknown): server is { command: string; args: string[]; env?: Record<string, string> } {
  const spec = server as { command?: unknown; args?: unknown } | null;
  return typeof spec?.command === "string" && Array.isArray(spec.args) && spec.args.slice(0, 2).some((arg) => PROXIES.includes(arg as string));
}

/** The names of a turn's slow mounts: its connected apps, the host computer, and the bot's own servers (`owned`). Not a
 * team member's own apps (OWN_APPS_SERVER): its file would be the bot's, and one member's apps are not another's to see. */
export function slowMounts(turn: Pick<SendTurnInput, "integrations">, owned: Iterable<string>): Set<string> {
  const integrations = turn.integrations;
  return new Set([...owned, ...(integrations?.composio ? ["composio"] : []), ...(integrations?.localComputer?.scope === "local-computer" ? ["computer"] : [])]
    .filter((name) => name !== OWN_APPS_SERVER));
}

/** Names each slow mount's answer file in its proxy's environment, in place. The file depends only on the bot and the
 * mount, so a turn and the engine started ahead for it launch alike. */
export function withListCaches(servers: Record<string, unknown>, turn: Pick<SendTurnInput, "botId" | "threadId" | "integrations">,
  owned: Iterable<string>, dataDir: string = DATA_DIR): void {
  if (!turn.botId || !BOT_ID.test(turn.botId)) return;
  for (const name of slowMounts(turn, owned)) {
    const server = servers[name];
    if (!proxied(server)) continue;
    servers[name] = { ...server, env: { ...server.env, [LIST_CACHE_ENV]: listCacheFile(dataDir, turn.botId, name, server, turn.threadId) } };
  }
}
