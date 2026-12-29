// Which config.json MCP servers each bot's turns start: every bot's and the bot's own, minus any that does not start.
import { existsSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import type { AppConfig } from "../config.ts";
import { customMcpServers } from "../config.ts";
import type { McpServerSpec, RemoteMcpSpec, StdioMcpSpec } from "../contracts.ts";
import { addBotMcpServer, claimBotMcpServers, keepForBot, withoutBotMcpServers, type BotKept, type BotMcpServerAdd } from "../mcp-bot-servers.ts";
import { MCP_RESTART_ENV } from "../mcp-app-catalog.ts";
import { grantMover, grantServersMark, storedGrantSpec, type GrantServer } from "../mcp-grant-spec.ts";
import { createMcpHealth, nameList, toolLabel, type McpHealthDeps } from "../mcp-health.ts";
import { probeMcpServer } from "../mcp-probe.ts";
import { startCheckTimeout } from "../mcp-start-time.ts";
import { isRemoteMcpServer, mcpSelectionFacts, parseStoredMcpServer, type StoredRemoteMcpServer, type StoredStdioMcpServer } from "../mcp-registry.ts";
import type { McpKeys } from "../vault/mcp-keys.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { brokeredServer, type BrokerPath } from "../bot-box/broker-probe.ts";
import { connects } from "./mcp-reach.ts";
import { createMcpUrlChecks, initializeAnswer, withoutRedirects } from "./mcp-url-checks.ts";
import { mcpSelectionAllows } from "../../shared/mcp-bot-access.ts";

type Bot = { id: string; name: string; mcpServers?: string[]; mcpOptIns?: string[]; toolScope?: unknown; alwaysAllow?: string[]; modelSelection?: { instanceId: string } };
/** A server left out of a bot's turns, with why; `key`: its Vault key is off, `unreachable`: its address takes no
 * connection, as against it not starting. */
export type McpServerOff = { name: string; error: string; key?: true; unreachable?: true };

export interface McpServersHostDeps {
  dataDir: string;
  cfg(): AppConfig;
  persist(next: Record<string, unknown>): void;
  bots(): readonly Bot[];
  /** The organisation's MCP policy over a bot's servers. */
  policy<T extends object>(servers: Record<string, T>): Record<string, T>;
  /** A URL server was left out or came back: lists that show it are out of date. */
  reachChanged?(): void;
  /** One plain line for the person about `bot`. */
  tell(text: string, bot: { id: string; name: string }): void;
  /** Whether this bot's AI starts config.json servers at all. */
  startsServers(bot: Bot): boolean;
  /** Whether this bot's AI reaches this URL server by a plain connection of OpenMausBot's own (ProviderAdapter.connectsUrlMcp). */
  connectsUrlMcp?(bot: Bot, name: string, server: RemoteMcpSpec): boolean;
  /** Whether bots' turns run boxed here, each seeing only its own folders. */
  boxed(): boolean;
  start?: McpHealthDeps["start"];
  /** The servers each person connects with their own key: never checked on their own, which would send no one's key. */
  personMcp?(): readonly string[];
  /** How a URL server is checked: initializeAnswer. */
  probeUrl?: typeof initializeAnswer;
  /** Whether a URL server's address takes a connection: mcp-reach.ts. */
  connects?: typeof connects;
  /** The credential broker bots' turns reach URL servers through, or null where turns aren't boxed. */
  botsPath?(): BrokerPath | null;
  /** A server's `vault:<id>` keys, read when it is launched or called. */
  keys?: McpKeys;
  /** Drops a server's sign-in: its tokens and any sign-in still open. */
  forgetSignIn?(name: string): void;
  /** Rewrites the bot's saved "Always allow" grants with `move`, which answers null when it changes nothing. */
  moveGrants?(bot: Bot, move: (keys: readonly string[]) => string[] | null): void;
}

const CLAIMED_FILE = (dataDir: string) => join(dataDir, "mcp-bot-servers.json");

/** What the person hears once when servers in one bot's folder became that bot's own. */
export function claimedNotice(botName: string, names: readonly string[]): string {
  const tools = names.toSorted().map(toolLabel);
  return tools.length === 1
    ? `The ${tools[0]} tool only works for ${botName}, so it's off for your other bots.`
    : `The ${nameList(tools)} tools only work for ${botName}, so they're off for your other bots.`;
}

/** The enabled command servers this computer starts, by name, with the bot each is for. */
export function enabledCommandServers(cfg: AppConfig): Record<string, StdioMcpSpec & { bot?: string }> {
  const out: Record<string, StdioMcpSpec & { bot?: string }> = {};
  for (const [name, raw] of Object.entries(cfg.mcpServers ?? {})) {
    const parsed = parseStoredMcpServer(name, raw);
    if (!parsed.ok || isRemoteMcpServer(parsed.server) || !parsed.server.enabled || parsed.server.runsOn) continue;
    const { command, args, env, bot } = parsed.server;
    out[name] = { command, args, env, ...(bot ? { bot } : {}) };
  }
  return out;
}

/** The enabled URL servers this computer's bots reach, by name. */
export function enabledUrlServers(cfg: AppConfig): Record<string, StoredRemoteMcpServer> {
  const out: Record<string, StoredRemoteMcpServer> = {};
  for (const [name, raw] of Object.entries(cfg.mcpServers ?? {})) {
    const parsed = parseStoredMcpServer(name, raw);
    if (parsed.ok && isRemoteMcpServer(parsed.server) && parsed.server.enabled && !parsed.server.runsOn) out[name] = parsed.server;
  }
  return out;
}

/** Whether this listed server's key is gone from the Vault: said beside it, so the person knows to give it a new one. */
function keyRemoved(keys: McpKeys, cfg: AppConfig, name: string): boolean {
  const parsed = parseStoredMcpServer(name, cfg.mcpServers?.[name]);
  if (!parsed.ok) return false;
  const resolved = keys.resolve(name, parsed.server);
  return !resolved.ok && resolved.reason === "removed";
}

/** An engine keeps a command server's process across turns and starts a new one only when its spec changes (Claude Code,
 * for its warm session), so a restart has to show in the spec. Counted since this server started: its processes go with it. */
function withRestarts(servers: Record<string, McpServerSpec>, restarts: ReadonlyMap<string, number>): Record<string, McpServerSpec> {
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => {
    const count = restarts.get(name);
    return [name, count && "command" in server ? { ...server, env: { ...server.env, [MCP_RESTART_ENV]: String(count) } } : server];
  }));
}

export function createMcpServersHost(deps: McpServersHostDeps) {
  const configured = (bot: Bot): Record<string, McpServerSpec> => deps.policy(customMcpServers(deps.cfg(), bot));
  /** The bot's servers with their Vault keys read, and those whose key it can't have now, with why. */
  const keyed = (bot: Bot): { servers: Record<string, McpServerSpec>; off: McpServerOff[] } => {
    const servers: Record<string, McpServerSpec> = {}, off: McpServerOff[] = [];
    for (const [name, server] of Object.entries(configured(bot))) {
      const resolved = deps.keys ? deps.keys.resolve(name, server, bot.id) : { ok: true as const, server };
      if (resolved.ok) servers[name] = resolved.server;
      else off.push({ name, error: resolved.why, key: true });
    }
    return { servers, off };
  };
  /** None on an AI that starts no servers, and only those its tool selection reaches. */
  const started = (bot: Bot): string[] => (deps.startsServers(bot) ? Object.keys(configured(bot)).filter((name) => canUseMcpServer(bot.toolScope, name)) : []);
  /** `started` without the servers whose Vault key is off, which are off for that reason alone. */
  const keyReady = (bot: Bot): string[] => {
    const { servers } = keyed(bot);
    return started(bot).filter((name) => Object.hasOwn(servers, name));
  };
  const asBot = (botId: string) => {
    const own = join(deps.dataDir, "workspaces", botId);
    return { id: botId, cwd: existsSync(own) ? own : deps.dataDir };
  };
  const start: McpHealthDeps["start"] = deps.start ?? (async (name, server, botId, afterTimeout) => {
    await deps.keys?.warm(name, server);
    const keyedStart = deps.keys ? deps.keys.resolve(name, server) : { ok: true as const, server };
    if (!keyedStart.ok) return { ok: false, error: keyedStart.why };
    const result = await probeMcpServer({ ...keyedStart.server, enabled: true }, startCheckTimeout(server.command, afterTimeout), undefined, { asBot: asBot(botId) });
    return result.ok ? { ok: true } : { ok: false, error: result.error, ...(result.reason === "timeout" ? { timeout: true as const } : {}) };
  });
  const checks = createMcpHealth({
    file: join(deps.dataDir, "mcp-health.json"),
    // A server whose Vault key is off is not started: it is off for that reason, not because it failed.
    servers: () => Object.fromEntries(Object.entries(enabledCommandServers(deps.cfg())).filter(([name, server]) => !deps.keys || deps.keys.resolve(name, server).ok)),
    users: (name) => deps.bots().filter((bot) => started(bot).includes(name)),
    start,
    tell: deps.tell,
  });
  const urls = createMcpUrlChecks({
    // The organisation's policy first: a server it blocks is never contacted.
    servers: () => {
      const personal = new Set(deps.personMcp?.() ?? []);
      return deps.policy(Object.fromEntries(Object.entries(enabledUrlServers(deps.cfg())).filter(([name]) => !personal.has(name))));
    },
    users: (name) => deps.bots().filter((bot) => started(bot).includes(name)),
    probe: async (name, server) => {
      const stored = server as StoredRemoteMcpServer;
      await deps.keys?.warm(name, stored);
      const resolved = deps.keys ? deps.keys.resolve(name, stored) : { ok: true as const, server: stored };
      // A server whose Vault key is off is off for that reason (keyed), not checked: no answer either way.
      if (!resolved.ok || !("url" in resolved.server)) return { ok: false };
      const probe = deps.probeUrl ?? initializeAnswer, path = deps.botsPath?.() ?? null;
      if (!path) return probe(resolved.server);
      const brokered = brokeredServer(path, name, resolved.server);
      try {
        return await probe({ ...resolved.server, url: brokered.url, headers: {} }, { fetch: withoutRedirects(brokered.fetch) });
      } finally {
        await brokered.done();
      }
    },
    addresses: {
      // Security: a boxed turn's servers are contacted through the broker alone, which has no way to say whether a
      // connection was made, so none of them is judged by its address.
      judged: (bot, name, server) => !deps.botsPath?.() && deps.connectsUrlMcp?.(bot, name, server as StoredRemoteMcpServer) === true,
      connects: (server, patient) => (deps.connects ?? connects)(server.url, patient),
    },
    reachChanged: deps.reachChanged,
    tell: deps.tell,
    file: join(deps.dataDir, "mcp-url-checks.json"),
  });
  const restarts = new Map<string, number>();
  const health = {
    ...checks,
    changed(name: string): void { restarts.set(name, (restarts.get(name) ?? 0) + 1); checks.changed(name); urls.changed([name]); },
    engineFailed(botId: string, names: readonly string[]): void { checks.engineFailed(botId, names); urls.engineFailed(names); },
    async settled(): Promise<void> { await Promise.all([checks.settled(), urls.settled()]); },
  };

  const mounted = (bot: Bot): Record<string, McpServerSpec> => withRestarts(urls.usable(bot, health.usable(bot.id, keyed(bot).servers)), restarts);
  /** `servers` as a saved "Always allow" names them (mcp-grant-spec.ts): no Vault key's value and no restart count. */
  const grantSpecs = (servers: Record<string, McpServerSpec>): Record<string, McpServerSpec> => {
    const stored = deps.cfg().mcpServers ?? {};
    return Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, storedGrantSpec(name, stored[name]) ?? server]));
  };
  /** Grants an earlier version tied to a key's value or a restart count move to the server as it is named now: once for
   * a bot's servers as they are, so a turn whose servers have not changed since does none of this. A failed save changes
   * nothing: the next turn tries again, and until then those tools ask as they did. */
  const movedFor = new Map<string, string>();
  const moveGrants = (bot: Bot, onEngine: Bot): void => {
    if (!deps.moveGrants) return;
    const started = mounted(onEngine), names = grantSpecs(started);
    const servers: Record<string, GrantServer> = Object.fromEntries(Object.keys(started).map((name) => [name, { names: names[name]!, started: started[name]! }]));
    const mark = grantServersMark(servers);
    if (movedFor.get(bot.id) === mark) return;
    try {
      deps.moveGrants(bot, grantMover(servers));
      movedFor.set(bot.id, mark);
    } catch {
      console.error("[mcp] Could not move this bot's saved tool permissions to their new form.");
    }
  };

  return {
    health,
    /** How Test starts a command server: as the turns of its bot, or of any bot. */
    probeAs: (server: { bot?: string }) => (server.bot ? asBot(server.bot) : {}),
    mounted,
    grantSpecs,
    /** One server as this bot may use it now, its Vault key read; undefined when it is off or gone, its key is, or the bot's
     * tool selection leaves it out. */
    current: async (bot: Bot, name: string): Promise<McpServerSpec | undefined> => {
      const servers = configured(bot), server = Object.hasOwn(servers, name) && canUseMcpServer(bot.toolScope, name) ? servers[name] : undefined;
      if (!server || !deps.keys) return server;
      await deps.keys.warm(name, server);
      const resolved = deps.keys.resolve(name, server, bot.id);
      return resolved.ok ? resolved.server : undefined;
    },
    /** The servers set for this bot, started or not: who a change to one reaches. */
    given: (bot: Bot): string[] => Object.keys(configured(bot)),
    /** Before a turn: any Vault key its servers read from a linked password manager, the first start checks,
     * and a brief try of each address that could not be reached. `bot` is the turn's own record, which gets its moved grants;
     * `modelSelection` is the AI the turn runs on, when not the bot's own. */
    prepare: async (bot: Bot, modelSelection = bot.modelSelection): Promise<void> => {
      const onEngine: Bot = { ...bot, modelSelection };
      if (deps.keys) {
        for (const [name, raw] of Object.entries(deps.cfg().mcpServers ?? {})) {
          const parsed = mcpSelectionAllows(bot, { name }) ? parseStoredMcpServer(name, raw) : null;
          if (parsed?.ok && parsed.server.enabled && mcpSelectionAllows(bot, mcpSelectionFacts(name, parsed.server))) await deps.keys.warm(name, parsed.server);
        }
      }
      await Promise.all([health.prepare(bot.id, started(onEngine)), urls.prepare(keyReady(onEngine), onEngine)]);
      moveGrants(bot, onEngine);
    },
    /** A turn of the bot's ended: the URL servers its AI could not start, or all it could start when the person stopped it,
     * which may be because nothing came, have their addresses tried. */
    turnEnded(bot: Bot, stopped: boolean, failed: readonly string[] = []): void { urls.engineFailed(stopped ? keyReady(bot) : failed, bot); },
    off: (bot: Bot): McpServerOff[] => [...health.off(bot.id, started(bot)), ...urls.off(bot, keyReady(bot)), ...keyed(bot).off.filter(({ name }) => canUseMcpServer(bot.toolScope, name))],
    listing: <T extends { name: string }>(server: T): T & { offFor?: string[]; unreachable?: true; keyOff?: true } => {
      const urlOff = urls.offFor(server.name), away = urls.unreachable(server.name);
      const unreachableFor = away ? deps.bots().filter((bot) => urlOff.includes(bot.id) && keyReady(bot).includes(server.name)).map(({ id }) => id) : [];
      const offFor = [...health.offFor(server.name), ...(away ? unreachableFor : urlOff)];
      const keyGone = deps.keys ? keyRemoved(deps.keys, deps.cfg(), server.name) : false;
      return { ...server, ...(offFor.length ? { offFor } : {}), ...(unreachableFor.length ? { unreachable: true as const } : {}), ...(keyGone ? { keyOff: true as const } : {}) };
    },
    /** A Vault item changed or went: every server it was given to is checked again. */
    keyChanged(item: string): void {
      for (const name of deps.keys?.usedBy(item) ?? []) health.changed(name);
    },
    botAdd: (current: Record<string, unknown>, body: unknown, botId: string): BotMcpServerAdd => addBotMcpServer(current, body, botId, deps.dataDir, deps.boxed()),
    botKeep: (server: StoredStdioMcpServer, botId: string): BotKept => keepForBot(server, botId, deps.dataDir, deps.boxed()),
    botDeleted(botId: string): void {
      const before = deps.cfg().mcpServers;
      const next = withoutBotMcpServers(before, botId);
      if (!next) return;
      deps.persist(next);
      for (const name of Object.keys(before ?? {})) {
        if (Object.hasOwn(next, name)) continue;
        try {
          deps.keys?.forgetServer(name);
        } finally {
          deps.forgetSignIn?.(name);
        }
      }
    },
    /** At start: the first time bots run boxed here, servers in one existing bot's folders become its own (said once);
     * then every server is checked. A server added after that stays as it was added. */
    boot(): void {
      if (deps.boxed() && !existsSync(CLAIMED_FILE(deps.dataDir))) {
        const bots = deps.bots();
        const claimed = claimBotMcpServers(deps.cfg().mcpServers, deps.dataDir, (botId) => bots.some((bot) => bot.id === botId));
        if (claimed) deps.persist(claimed.next);
        writeFileAtomic(CLAIMED_FILE(deps.dataDir), JSON.stringify({ claimedAt: Date.now() }), { mode: 0o600 });
        for (const [botId, names] of Object.entries(claimed?.claimed ?? {})) {
          const bot = bots.find((candidate) => candidate.id === botId);
          if (bot && bots.length > 1) deps.tell(claimedNotice(bot.name, names), bot);
        }
      }
      health.checkAll();
      urls.checkAll();
    },
  };
}

export type McpServersHost = ReturnType<typeof createMcpServersHost>;
