// A URL MCP server whose address answers MCP's first request with HTTP 405 is no MCP endpoint (a web page that takes no
// POST). Every engine fails it at every session start, and a server that failed there makes the conversation's engine
// start again from cold on its next turn (bot-box/broker-mcp.ts, drivers/codex.ts), so one such entry cost every turn of
// every bot that has it. It is left out of turns as a command server that does not start is (mcp-health.ts), the person
// hears it once (across restarts), and it is tried again on its own. No other answer turns a server off: a timeout,
// a refused key or a redirect may pass on the next try, and such a server stays in; one that refuses the POST but answers a
// GET with an event stream speaks MCP's older HTTP+SSE transport and stays in too. Where bots' turns are boxed the check
// goes through the credential broker, as their turns do, so the egress rules apply; it never follows a redirect, so a
// server's keys never reach another address.
//
// An address that takes no connection at all holds every turn's start up to the engines' own timeouts (20 s). It is left
// out too, on the app's own patient connection try (mcp-reach.ts), never on an engine's word alone, and each message tries
// it briefly again. Once a connection opens the server is back, however it answers after that. It is left out only for the
// bots whose turns reach it by such a connection too, or whose AI waited for it in vain itself: another may have a way there
// this process can't see.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { writeFileAtomic } from "../atomic.ts";
import type { McpServerSpec, RemoteMcpSpec } from "../contracts.ts";
import { nameList, offNotice, toolLabel } from "../mcp-health.ts";
import { MAX_REMOTE_MCP_BYTES, McpHttpError, REMOTE_MCP_STARTUP_MS, RemoteMcpClient } from "../mcp-http.ts";

/** What an address that is no MCP endpoint answers MCP's initialize with. Not 404: a server that hides behind it until
 * signed in would be turned off by a check that sends no sign-in. */
export const NOT_MCP_STATUSES: ReadonlySet<number> = new Set([405]);
/** A server left out is tried again after this long, as a command server that did not start is. */
export const RECHECK_NOT_MCP_MS = 30 * 60_000;
/** An engine reports a failed server at every session start: one check per server address in this long is enough. */
export const RECHECK_AFTER_ENGINE_MS = 10 * 60_000;
/** An address that goes away again sooner than this after it came back is the same outage: the person is not told twice. */
export const SAME_OUTAGE_MS = 30 * 60_000;
/** A list that shows a server as unreachable has it tried again, at most this often. */
export const RETRY_LISTED_MS = 30_000;

type Bot = { id: string; name: string };
type UrlServer = { url: string; type?: string; headers?: Record<string, string> };
/** How the server answered MCP's first request: `status` when it answered with an HTTP error. */
export type UrlAnswer = { ok: true } | { ok: false; status?: number };

/** A fetch that never follows a redirect: the server's headers, its keys among them, would go along to another address.
 * A redirect is then an answer like any other HTTP status, which keeps a server in. */
export const withoutRedirects = (base: typeof fetch = fetch): typeof fetch => (input, init) => base(input, { ...init, redirect: "manual" });

/** MCP's backwards-compatibility rule for an address that refuses the POST: a server of the older HTTP+SSE transport
 * answers a GET with an event stream ("sse"). A GET that is answered with anything else is a plain page ("not"); one that
 * fails, is refused or redirects tells nothing ("unknown"). */
async function speaksSse(server: UrlServer, fetchImpl: typeof fetch, signal: AbortSignal): Promise<"sse" | "not" | "unknown"> {
  const stop = new AbortController();
  try {
    const response = await fetchImpl(server.url, {
      method: "GET", headers: { ...server.headers, accept: "text/event-stream" }, signal: AbortSignal.any([signal, stop.signal]),
    });
    if (!response.ok) return "unknown";
    // Media types are case-insensitive (RFC 9110).
    return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream") ? "sse" : "not";
  } catch {
    return "unknown";
  } finally {
    stop.abort();
  }
}

/** MCP's first request and nothing more: no tool list and no sign-in discovery, so a check reads nothing and costs the
 * server a request or two. `fetch`: how to reach it (a bot's broker); never one that follows redirects. */
export async function initializeAnswer(server: RemoteMcpSpec, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<UrlAnswer> {
  const fetchImpl = options.fetch ?? withoutRedirects();
  const signal = AbortSignal.timeout(options.timeoutMs ?? REMOTE_MCP_STARTUP_MS);
  const client = new RemoteMcpClient(server, { maxBytes: MAX_REMOTE_MCP_BYTES, fetch: fetchImpl });
  try {
    await client.initialize("OpenMausBot", signal);
    return { ok: true };
  } catch (error) {
    const status = error instanceof McpHttpError && error.kind === "status" ? error.status : undefined;
    if (status !== undefined && NOT_MCP_STATUSES.has(status) && server.type !== "sse") {
      const sse = await speaksSse(server, fetchImpl, signal);
      // An inconclusive GET is no answer either way: an included server stays in, an excluded one stays out.
      if (sse !== "not") return sse === "sse" ? { ok: true } : { ok: false };
    }
    return status !== undefined ? { ok: false, status } : { ok: false };
  } finally {
    await client.close().catch(() => {});
  }
}

export interface McpUrlChecksDeps {
  /** The enabled URL servers the organisation's policy allows, by name. */
  servers(): Record<string, UrlServer>;
  /** The bots whose turns start `name`. */
  users(name: string): Bot[];
  /** Sends the server MCP's first request (initializeAnswer). */
  probe(name: string, server: UrlServer): Promise<UrlAnswer>;
  addresses?: {
    /** Whether the bot's turns reach the server by a plain connection of this app's own, so its address can be judged for them. */
    judged(bot: Bot, name: string, server: UrlServer): boolean;
    /** Whether the server's address takes a connection, tried once briefly or patiently. */
    connects(server: UrlServer, patient: boolean): Promise<boolean>;
  };
  /** An address was found to take no connection, or to take one again. */
  reachChanged?(): void;
  /** Says it to the person, once. */
  tell(text: string, about: Bot): void;
  /** Where the servers the person was told about are kept, so a restart does not tell them again. */
  file?: string;
  now?(): number;
}

/** The plain words a bot and the person get for a server left out. */
export const notMcpError = (status: number) =>
  `Its address answered HTTP ${status} to MCP's first request, so it is not an MCP server endpoint. Check the server's URL.`;

/** Why a server whose address takes no connection is left out. */
export const UNREACHABLE = "No connection to its address could be made.";

/** The one plain line about the servers a message had to go without. */
export function unreachableNotice(names: readonly string[]): string {
  const tools = names.toSorted().map(toolLabel);
  return tools.length === 1
    ? `The ${tools[0]} tool can't be reached, so it's off for now. It comes back on its own once it answers.`
    : `The ${nameList(tools)} tools can't be reached, so they're off for now. They come back on their own once they answer.`;
}

const addressOf = (server: UrlServer): string => {
  const { protocol, hostname, port } = new URL(server.url);
  return `${hostname}:${port || (protocol === "https:" ? "443" : "80")}`;
};

/** The server's identity for its check: where it is and how it is reached, so a fixed URL is checked again. */
const urlKey = (server: UrlServer) => createHash("sha256")
  .update(JSON.stringify([server.url, server.type ?? "http", Object.entries(server.headers ?? {}).sort()])).digest("hex").slice(0, 32);

export function createMcpUrlChecks(deps: McpUrlChecksDeps) {
  const now = deps.now ?? Date.now;
  /** Own names only: a person may call a server "constructor". */
  const serverOf = (name: string, servers = deps.servers()): UrlServer | undefined => (Object.hasOwn(servers, name) ? servers[name] : undefined);
  const off = new Map<string, { key: string; at: number; error: string }>();
  const told = new Set<string>();
  /** Addresses that take no connection, with when that was last found. */
  const away = new Map<string, number>();
  /** Since when each address has taken connections, and how often one opened, as far as the tries saw. */
  const upSince = new Map<string, number>(), opened = new Map<string, number>();
  const toldAway = new Set<string>();
  if (deps.file) {
    try {
      const saved = JSON.parse(readFileSync(deps.file, "utf8")) as { told?: unknown; unreachable?: unknown };
      if (Array.isArray(saved.told)) for (const id of saved.told) if (typeof id === "string") told.add(id);
      if (Array.isArray(saved.unreachable)) for (const address of saved.unreachable) if (typeof address === "string") toldAway.add(address);
    } catch {}
  }
  const saveTold = () => {
    if (!deps.file) return;
    // Only servers still configured as they were told about: a changed or removed one is told about afresh.
    const current = new Set(Object.entries(deps.servers()).map(([name, server]) => `${name}\u0000${urlKey(server)}`));
    for (const id of told) if (!current.has(id)) told.delete(id);
    const addresses = new Set(Object.values(deps.servers()).map(addressOf));
    for (const address of toldAway) if (!addresses.has(address)) toldAway.delete(address);
    try { writeFileAtomic(deps.file, JSON.stringify({ told: [...told], unreachable: [...toldAway] }), { mode: 0o600 }); } catch (error) { console.warn("[mcp] could not save URL server checks:", error); }
  };
  /** The next time this address goes away is news again once it has been back for SAME_OUTAGE_MS. */
  const retireTold = (address: string): boolean => now() - (upSince.get(address) ?? now()) >= SAME_OUTAGE_MS && toldAway.delete(address);
  const checkedAt = new Map<string, number>();
  const running = new Map<string, Promise<void>>();

  const check = (name: string, force: boolean): Promise<void> => {
    const server = serverOf(name);
    if (!server) { off.delete(name); return Promise.resolve(); }
    const key = urlKey(server);
    const id = `${name}\u0000${key}`;
    const pending = running.get(id);
    if (pending) return pending;
    const last = checkedAt.get(id);
    if (!force && last !== undefined && now() - last < RECHECK_AFTER_ENGINE_MS) return Promise.resolve();
    checkedAt.set(id, now());
    const work = deps.probe(name, server).catch((): UrlAnswer => ({ ok: false })).then((answer) => {
      const current = serverOf(name);
      if (!current || urlKey(current) !== key) return;
      const wasOff = Boolean(offNow(name));
      if (answer.ok) {
        off.delete(name);
        if (wasOff) deps.reachChanged?.();
        return;
      }
      if (answer.status === undefined || !NOT_MCP_STATUSES.has(answer.status)) {
        // An answer that is no MCP answer (a timeout, a refusal) proves nothing either way: a server left out stays out
        // until it answers as MCP, so it does not flip in and out on a busy computer; one in stays in.
        const entry = off.get(name);
        if (entry?.key === key) entry.at = now();
        return;
      }
      off.set(name, { key, at: now(), error: notMcpError(answer.status) });
      if (!wasOff) deps.reachChanged?.();
      if (told.has(id)) return;
      const about = deps.users(name)[0];
      if (!about) return;
      told.add(id);
      saveTold();
      deps.tell(offNotice(name, null), about);
    }).finally(() => running.delete(id));
    running.set(id, work);
    return work;
  };

  /** The server's entry while it still describes the server as configured now. */
  const offNow = (name: string) => {
    const entry = off.get(name), server = serverOf(name);
    return entry && server && entry.key === urlKey(server) ? entry : undefined;
  };
  const judged = (bot: Bot, name: string, server: UrlServer): boolean => deps.addresses?.judged(bot, name, server) === true;
  const awayFor = (bot: Bot, name: string): boolean => {
    if (!away.size) return false;
    const server = serverOf(name);
    return Boolean(server && away.has(addressOf(server)) && judged(bot, name, server));
  };
  const awayUsers = (name: string): Bot[] => (away.size ? deps.users(name).filter((bot) => awayFor(bot, name)) : []);

  const trying = { patient: new Map<string, Promise<void>>(), brief: new Map<string, Promise<void>>() };
  /** Tries the server's address, for `about` or any bot it can be judged for; judged for none, it is not left out. Only the
   * patient try leaves it out; either brings it back. */
  const tryAddress = (name: string, server: UrlServer, how: "patient" | "brief", about?: Bot): Promise<void> => {
    const address = addressOf(server), pending = trying[how].get(address);
    if (pending || !deps.addresses) return pending ?? Promise.resolve();
    const { connects } = deps.addresses;
    const forSomeone = (about && judged(about, name, server)) || Object.entries(deps.servers()).some(([other, same]) =>
      addressOf(same) === address && deps.users(other).some((bot) => judged(bot, other, same)));
    const back = (): boolean => {
      const wasAway = away.delete(address);
      if (wasAway) deps.reachChanged?.();
      return wasAway;
    };
    if (!forSomeone) { back(); return Promise.resolve(); }
    const openedBefore = opened.get(address);
    const work = connects(server, how === "patient").catch(() => undefined).then((open) => {
      if (open) {
        if (!upSince.has(address)) upSince.set(address, now());
        opened.set(address, (opened.get(address) ?? 0) + 1);
        if (!back()) return;
        for (const [other, same] of Object.entries(deps.servers())) if (addressOf(same) === address && (other === name || deps.users(other).length)) void check(other, false);
        return;
      }
      if (open === undefined) { back(); return; }
      if (how === "brief" || opened.get(address) !== openedBefore) return;
      retireTold(address);
      upSince.delete(address);
      const isNews = !away.has(address);
      away.set(address, now());
      if (isNews) deps.reachChanged?.();
    }).finally(() => trying[how].delete(address));
    trying[how].set(address, work);
    return work;
  };
  /** The address first, then, when it takes a connection, whether an MCP server is there. */
  const checkBoth = async (name: string, force: boolean, about?: Bot): Promise<void> => {
    const server = serverOf(name);
    if (server) {
      await tryAddress(name, server, "patient", about);
      if (away.has(addressOf(server))) return;
    }
    return check(name, force);
  };
  const verifying = new Set<Promise<void>>();
  const verify = (name: string, force: boolean, about?: Bot): void => {
    const work = checkBoth(name, force, about).finally(() => verifying.delete(work));
    verifying.add(work);
  };

  return {
    /** The bot's `mounted` without the URL servers that are no MCP endpoint or can't be reached; one of the first kind that is due to
     * be tried again is, in the background. */
    usable<T extends McpServerSpec>(bot: Bot, mounted: Record<string, T>): Record<string, T> {
      return Object.fromEntries(Object.entries(mounted).filter(([name]) => {
        const entry = offNow(name);
        if (entry && now() - entry.at >= RECHECK_NOT_MCP_MS) void check(name, true);
        return !entry && !awayFor(bot, name);
      }));
    },
    /** Which of the bot's `names` are left out, with why. */
    off(bot: Bot, names: readonly string[]): Array<{ name: string; error: string; unreachable?: true }> {
      return names.flatMap((name) => {
        const entry = offNow(name);
        if (entry) return [{ name, error: entry.error }];
        return awayFor(bot, name) ? [{ name, error: UNREACHABLE, unreachable: true as const }] : [];
      });
    },
    /** Before a turn of `about`: each of these servers left out as unreachable is tried briefly, so one that is back is in
     * this very turn, and patiently in the background when that failed. A patient try already under way is waited for: the
     * engine would wait far longer for the same address. The person hears once per outage which ones the turn goes without. */
    async prepare(names: readonly string[], about: Bot): Promise<void> {
      const servers = deps.servers();
      if ([...toldAway].filter(retireTold).length) saveTold();
      const used = names.flatMap((name) => {
        const server = serverOf(name, servers);
        if (!server) return [];
        const address = addressOf(server);
        return (away.has(address) || trying.patient.has(address)) && judged(about, name, server) ? [{ name, server, address }] : [];
      });
      if (!used.length) return;
      await Promise.all(used.map(async ({ name, server, address }) => {
        if (!away.has(address)) return trying.patient.get(address);
        await tryAddress(name, server, "brief", about);
        const still = serverOf(name);
        if (still && addressOf(still) === address && away.has(address)) void tryAddress(name, still, "patient", about);
      }));
      const news = used.flatMap(({ name }) => {
        const server = serverOf(name);
        if (!server || offNow(name) || !awayFor(about, name)) return [];
        const address = addressOf(server);
        return toldAway.has(address) ? [] : [{ name, address }];
      });
      if (!news.length) return;
      for (const { address } of news) toldAway.add(address);
      saveTold();
      deps.tell(unreachableNotice(news.map(({ name }) => name)), about);
    },
    /** Who a server is left out for, by bot id. */
    offFor(name: string): string[] {
      const server = serverOf(name);
      if (server && now() - (away.get(addressOf(server)) ?? now()) >= RETRY_LISTED_MS) void tryAddress(name, server, "patient");
      return (offNow(name) ? deps.users(name) : awayUsers(name)).map((bot) => bot.id);
    },
    /** Whether it is left out only because its address takes no connection. */
    unreachable: (name: string): boolean => !offNow(name) && awayUsers(name).length > 0,
    /** A server was added, changed or turned on: checked now. */
    changed(names: readonly string[]): void {
      for (const name of names) if (serverOf(name)) verify(name, true);
    },
    /** A bot's AI (`about`'s) reported these did not connect: each address is tried, and each server that takes a connection is
     * checked, at most once per address in RECHECK_AFTER_ENGINE_MS. */
    engineFailed(names: readonly string[], about?: Bot): void {
      for (const name of names) if (serverOf(name)) verify(name, false, about);
    },
    /** In the background, every enabled URL server some bot's turns start. */
    checkAll(): void {
      for (const name of Object.keys(deps.servers())) if (deps.users(name).length) verify(name, false);
    },
    /** Settles once every check started so far has. */
    async settled(): Promise<void> {
      const work = () => [...verifying, ...trying.patient.values(), ...trying.brief.values(), ...running.values()];
      while (work().length) await Promise.all(work());
    },
  };
}
