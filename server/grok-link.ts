// The Grok Bot connector: the link. Grok Bot runs a connector from its own cloud computer, which cannot reach this
// one, so the address it calls is on the connected-apps service (cloudflare/composio-broker), and this app holds one
// outbound socket to that service and answers each tool call the service relays.
// Security: nothing listens here and the main API is never exposed; the socket carries only the move MCP
// (grok-move-mcp.ts). The link's secret lives in this process and in <data>/grok-connector-key (0600, never in a
// backup) and leaves only as the header that attaches the socket. The address holds a one-way hash of it, so whoever
// has the address can call its tools and can never attach in this app's place.
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WebSocket } from "ws";

import { managedComposioBrokerOff, normalizeManagedComposioBrokerUrl } from "../electron/managed-composio.mjs";
import {
  GROK_LINK_ANSWER_MAX,
  GROK_LINK_ATTACH_PATH,
  GROK_LINK_BODY_MAX,
  GROK_LINK_IN_FLIGHT,
  GROK_LINK_PATH_PREFIX,
  GROK_LINK_PING,
  GROK_LINK_PONG,
  GROK_LINK_REPLACED,
  GROK_LINK_SECRET_HEADER,
  isLinkSecret,
  linkKey,
  toDesktopSchema,
  type FromDesktop,
  type LinkSecret,
} from "../shared/grok-link.ts";
import { writeFileAtomic } from "./atomic.ts";
import { createMoveLink, moveAssetsFor, moveBusy, moveManifest, moveMcp, moveRpcError, type HandoffState, type MoveAsset, type MoveHost, type MoveLink, type MoveMcpAnswer } from "./grok-move-mcp.ts";

export async function cleanupGrokInboxDir(
  dir: string,
  remove: typeof rm = rm,
  warn: (message: string, error: unknown) => void = console.warn,
): Promise<void> {
  try {
    await remove(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    warn(`[grok-link] failed to remove inbox dir ${dir}:`, error);
    throw error;
  }
}

/** In the data folder while the link is on: its secret. */
export const GROK_CONNECTOR_KEY_FILE = "grok-connector-key";
/** Beside it: the addresses (their LinkKey, never a secret) of links turned off here, so a copy that still keeps one of
 * their secrets (a computer whose bots moved here) never brings one back. */
export const GROK_CONNECTOR_ENDED_FILE = "grok-connector-ended.json";
/** Beside it: what arrived and is not imported yet, one file per arrival (grok-move-mcp.ts). */
export const GROK_CONNECTOR_INBOX_DIR = "grok-connector-inbox";
const ENDED_KEPT = 20;
const CONNECT_WAIT_MS = 10_000;
const PING_MS = 30_000;
const PONG_MS = 10_000;
const RETRY_MAX_MS = 60_000;
const TURN_OFF_TIMEOUT_MS = 8_000;

/** `elsewhere`: another copy of the app attached with the same secret, so this one stays away until asked again. */
export type GrokReach = "connecting" | "connected" | "elsewhere";

export interface GrokConnector {
  /** False where there is no connected-apps service to hold the link's address. */
  available: boolean;
  /** Present while the connector is on. The address is the same for as long as it stays on. */
  link?: { url: string; reach: GrokReach };
  /** What arrived after the asked-for `seq`, oldest first, each as the text of one export. */
  arrived: Array<{ seq: number; at: number; text: string }>;
  /** Every page and file waiting to be imported, oldest first. Security: never its content. */
  assets: GrokAssetSummary[];
  /** The last few tasks Grok Bot handed off, newest first. */
  handoffs: GrokHandoff[];
}

/** `name`: a page's title or a file's path. */
export interface GrokAssetSummary { seq: number; kind: MoveAsset["kind"]; bot: string; name: string; bytes: number }

export interface GrokHandoff { title: string; state: HandoffState; botId: string; threadId: string; at: number }

/** The place a link hands tasks to, and what it shows of them in the app's own window. */
export interface GrokMoveHost extends MoveHost { recent(): GrokHandoff[] }

export interface GrokMove {
  /** Turns the connector on if it is off, and answers once the service is reached or after a few seconds of trying. */
  connect(): Promise<GrokConnector>;
  look(after: number): GrokConnector;
  /** The person imported everything up to `seq`: the link lets it go and stays on. */
  taken(seq: number): GrokConnector;
  /** The pages and files waiting for one Bot, by its Grok Bot name. */
  assetsFor(bot: string): MoveAsset[];
  /** These pages and files were imported: the link lets them go. */
  dropAssets(seqs: readonly number[]): void;
  /** Turns the connector off. Turning it on again makes a new address. */
  end(): Promise<GrokConnector>;
  /** Takes on a link another copy held (a computer whose bots moved to My Cloud), at the same address: `adopted`, also
   * when it already holds that link. `kept`: a link of its own is on, which the person made here, so it is the one their
   * agents use. `ended`: that link was turned off here. `unavailable`: no service to hold it. */
  adopt(secret: LinkSecret): Promise<{ outcome: "adopted" | "kept" | "ended" | "unavailable"; connector: GrokConnector }>;
  /** Lets go of the link at `url` without ending it, for the copy its bots went home to, which keeps the same secret:
   * the socket closes, the secret is forgotten here and the service is not told. `ended`: that link was turned off here,
   * so the other copy must not bring it back. `none`: it is not the link on here. */
  release(url: string): Promise<"released" | "ended" | "none">;
}

export interface LinkSocket { send(text: string): void; close(): void }
export interface LinkSocketEvents { open(): void; text(text: string): void; closed(code: number): void }
export type LinkDial = (url: string, headers: Record<string, string>, events: LinkSocketEvents) => LinkSocket;

const dialWs: LinkDial = (url, headers, events) => {
  const ws = new WebSocket(url, { headers, handshakeTimeout: 15_000, maxPayload: GROK_LINK_BODY_MAX + 4_096 });
  ws.on("open", events.open);
  ws.on("message", (data, binary) => { if (!binary) events.text(data.toString()); });
  // ws 8 emits "close" after every "error", a refused handshake among them.
  ws.on("error", () => {});
  ws.on("close", (code) => events.closed(code));
  return { send: (text) => { if (ws.readyState === WebSocket.OPEN) ws.send(text); }, close: () => ws.terminate() };
};

/** The connected-apps service the desktop app named for this server, "" for none. */
export function grokLinkBrokerUrl(env: NodeJS.ProcessEnv = process.env): string {
  return managedComposioBrokerOff(env) ? "" : normalizeManagedComposioBrokerUrl(env.OMB_COMPOSIO_BROKER_URL);
}

interface EndedState {
  keys: string[];
  dirtyInbox: boolean;
}

/** The addresses of links turned off here, newest last. */
function readEndedState(file: string | undefined): EndedState {
  if (!file) return { keys: [], dirtyInbox: false };
  try {
    const parsed = Object(JSON.parse(readFileSync(file, "utf8")));
    const keys: unknown = Reflect.get(parsed, "keys");
    return {
      keys: Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [],
      dirtyInbox: Reflect.get(parsed, "dirtyInbox") === true,
    };
  } catch {
    return { keys: [], dirtyInbox: false };
  }
}

function writeEndedState(file: string | undefined, state: EndedState, context: string): void {
  if (!file) return;
  try {
    writeFileAtomic(
      file,
      JSON.stringify({ v: 1, keys: state.keys.slice(-ENDED_KEPT), ...(state.dirtyInbox ? { dirtyInbox: true } : {}) }),
      { mode: 0o600 },
    );
  } catch (error) {
    console.error(`Grok Bot connector: ${context}: ${(error as Error).message}`);
  }
}

function keptSecret(file: string): LinkSecret | null {
  try {
    const secret = readFileSync(file, "utf8").trim();
    return isLinkSecret(secret) ? secret : null;
  } catch {
    return null;
  }
}

const rpcId = (message: unknown): string | number | null => {
  const id = (message as { id?: unknown } | null)?.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
};

interface On {
  secret: LinkSecret;
  base: string;
  url: string;
  reach: GrokReach;
  move: MoveLink;
  /** The socket now open or opening; a socket that is not this one is ignored. */
  socket: LinkSocket | null;
  attempt: number;
  inFlight: number;
  retry?: ReturnType<typeof setTimeout>;
  ping?: ReturnType<typeof setInterval>;
  pong?: ReturnType<typeof setTimeout>;
  /** connect() calls waiting to hear that the service was reached. */
  waiting: Array<() => void>;
}

export function createGrokMove(options: {
  now?: () => number;
  host?: GrokMoveHost;
  /** Where the secret is kept while the link is on. A secret kept there brings the link back on at once, at the same address. */
  keyFile?: string;
  brokerUrl?: () => string;
  /** The frozen copy's lifecycle (move-freeze.ts `hold`): a kept link comes on when this copy may run and goes quiet
   * while its bots live on My Cloud, which takes the address over, so this copy never takes it back. Absent, it comes on
   * at once. */
  hold?: (start: () => void, stop: () => void) => void;
  dial?: LinkDial;
  fetch?: typeof fetch;
  cleanupInbox?: (dir: string) => Promise<void>;
} = {}): GrokMove {
  const now = options.now ?? Date.now;
  const brokerUrl = options.brokerUrl ?? grokLinkBrokerUrl;
  const dial = options.dial ?? dialWs;
  const cleanupInbox = options.cleanupInbox ?? cleanupGrokInboxDir;
  const endedFile = options.keyFile ? join(dirname(options.keyFile), GROK_CONNECTOR_ENDED_FILE) : undefined;
  const ended = async (secret: LinkSecret) => readEndedState(endedFile).keys.includes(await linkKey(secret));
  const inboxDir = options.keyFile ? join(dirname(options.keyFile), GROK_CONNECTOR_INBOX_DIR) : undefined;
  let inboxDirty = readEndedState(endedFile).dirtyInbox;
  let on: On | null = null;
  let seq = 0;
  /** connect() and end() take turns, so a link is never turned on and off at once. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const next = turn.then(run);
    turn = next.catch(() => {});
    return next;
  };
  const clearInbox = async () => {
    if (!inboxDir) return;
    inboxDirty = true;
    try {
      await cleanupInbox(inboxDir);
      inboxDirty = false;
      const saved = readEndedState(endedFile);
      if (saved.dirtyInbox) writeEndedState(endedFile, { keys: saved.keys, dirtyInbox: false }, "could not clear dirty inbox state");
    } catch (error) {
      const saved = readEndedState(endedFile);
      if (!saved.dirtyInbox) writeEndedState(endedFile, { keys: saved.keys, dirtyInbox: true }, "could not note dirty inbox");
      throw error;
    }
  };

  const state = (after = 0): GrokConnector => ({
    available: brokerUrl() !== "",
    ...(on ? { link: { url: on.url, reach: on.reach } } : {}),
    arrived: (on?.move.inbox.arrivals ?? []).filter((arrival) => arrival.seq > after).map(({ seq, at, text }) => ({ seq, at, text })),
    assets: (on?.move.inbox.assets ?? []).map((asset) => (asset.kind === "page"
      ? { seq: asset.seq, kind: asset.kind, bot: asset.bot, name: asset.title, bytes: Buffer.byteLength(asset.page) }
      : { seq: asset.seq, kind: asset.kind, bot: asset.bot, name: asset.path, bytes: asset.data.byteLength })),
    handoffs: options.host?.recent() ?? [],
  });

  const heard = (link: On) => { for (const done of link.waiting.splice(0)) done(); };
  const quiet = (link: On) => {
    clearTimeout(link.retry);
    clearInterval(link.ping);
    clearTimeout(link.pong);
  };

  function take(link: On, socket: LinkSocket, text: string) {
    const parsed = toDesktopSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return;
    const { id, message } = parsed.data;
    const say = (frame: FromDesktop) => socket.send(JSON.stringify(frame));
    const answer = (reply: MoveMcpAnswer) => {
      const frame = JSON.stringify({ t: "answer", id, ...reply } satisfies FromDesktop);
      socket.send(frame.length <= GROK_LINK_ANSWER_MAX ? frame
        : JSON.stringify({ t: "answer", id, ...moveRpcError(rpcId(message), -32603, "The answer was too large to send.") } satisfies FromDesktop));
    };
    say({ t: "got", id });
    if (link.inFlight >= GROK_LINK_IN_FLIGHT) return answer(moveBusy(rpcId(message)));
    link.inFlight += 1;
    // Never awaited here: a task_status that holds for 25 seconds must not keep the next call waiting.
    void moveMcp(message, link.move, now())
      .catch(() => moveRpcError(rpcId(message), -32603, "Internal error"))
      .then((reply) => {
        link.inFlight -= 1;
        answer(reply);
      });
  }

  function open(link: On) {
    quiet(link);
    link.reach = "connecting";
    const current = () => on === link && link.socket === socket;
    const closed = (code: number) => {
      if (!current()) return;
      quiet(link);
      link.socket = null;
      if (code === GROK_LINK_REPLACED) {
        link.reach = "elsewhere";
        return heard(link);
      }
      link.reach = "connecting";
      const wait = Math.min(RETRY_MAX_MS, 1_000 * 2 ** link.attempt) * (0.5 + Math.random() / 2);
      link.attempt += 1;
      link.retry = setTimeout(() => open(link), wait);
      link.retry.unref();
    };
    const socket: LinkSocket = dial(`${link.base.replace(/^http/, "ws")}${GROK_LINK_ATTACH_PATH}`, { [GROK_LINK_SECRET_HEADER]: link.secret }, {
      open() {
        if (!current()) return;
        socket.send(JSON.stringify({ t: "hello", manifest: moveManifest() } satisfies FromDesktop));
        link.reach = "connected";
        link.attempt = 0;
        link.ping = setInterval(() => {
          socket.send(GROK_LINK_PING);
          clearTimeout(link.pong);
          // A socket through a sleeping computer or a dropped network stays "open": no pong means it is dead.
          link.pong = setTimeout(() => {
            socket.close();
            closed(0);
          }, PONG_MS);
          link.pong.unref();
        }, PING_MS);
        link.ping.unref();
        heard(link);
      },
      text(text) {
        if (!current()) return;
        if (text === GROK_LINK_PONG) return clearTimeout(link.pong);
        try {
          take(link, socket, text);
        } catch {
          // A frame that is not JSON asks for nothing.
        }
      },
      closed,
    });
    link.socket = socket;
  }

  async function turnOn(secret: LinkSecret, base: string): Promise<On> {
    const link: On = {
      secret, base, url: `${base}${GROK_LINK_PATH_PREFIX}${await linkKey(secret)}`, reach: "connecting",
      move: createMoveLink(() => ++seq, options.host, inboxDir), socket: null, attempt: 0, inFlight: 0, waiting: [],
    };
    // What an earlier run kept keeps its numbers: what arrives now comes after it.
    for (const kept of [...link.move.inbox.arrivals, ...link.move.inbox.assets]) seq = Math.max(seq, kept.seq);
    on = link;
    open(link);
    return link;
  }

  /** Answers once the service was reached, or after a few seconds of trying. */
  const reached = (link: On) => (link.reach !== "connecting" ? Promise.resolve() : new Promise<void>((done) => {
    const timer = setTimeout(done, CONNECT_WAIT_MS);
    link.waiting.push(() => {
      clearTimeout(timer);
      done();
    });
  }));

  const start = () => void inTurn(async () => {
    const kept = options.keyFile ? keptSecret(options.keyFile) : null, base = brokerUrl();
    if (on || !kept || !base) return;
    // Turned off where its bots lived meanwhile (a restore brought that word here): the address stays off.
    if (await ended(kept)) {
      rmSync(options.keyFile!, { force: true });
      if (inboxDirty) await clearInbox().catch(() => {});
      return;
    }
    await turnOn(kept, base);
  });
  /** Closes the link here, keeping nothing of it running; its address is not ended. */
  const drop = (link: On) => {
    if (on === link) on = null;
    quiet(link);
    link.socket?.close();
    heard(link);
  };
  // The secret stays kept and the service is not told: the address lives on wherever the link went.
  const stop = () => void inTurn(async () => {
    if (on) drop(on);
  });
  if (options.hold) options.hold(start, stop);
  else start();

  return {
    async connect() {
      const base = brokerUrl();
      if (!base) return state();
      const link = await inTurn(async () => {
        if (on) {
          if (on.reach === "elsewhere") open(on);
          return on;
        }
        if (inboxDirty) await clearInbox();
        const secret = randomBytes(32).toString("base64url") as LinkSecret;
        if (options.keyFile) writeFileAtomic(options.keyFile, `${secret}\n`, { mode: 0o600 });
        return turnOn(secret, base);
      });
      await reached(link);
      return state();
    },
    look: (after) => state(after),
    async adopt(secret) {
      const base = brokerUrl();
      if (!base) return { outcome: "unavailable", connector: state() };
      const link = await inTurn(async () => {
        // Ended first: a computer still keeping a link turned off here forgets it, even once another link is on here.
        if (await ended(secret)) return "ended" as const;
        if (on && on.secret !== secret) return "kept" as const;
        if (on) {
          if (on.reach === "elsewhere") open(on);
          return on;
        }
        if (inboxDirty) await clearInbox();
        if (options.keyFile) writeFileAtomic(options.keyFile, `${secret}\n`, { mode: 0o600 });
        return turnOn(secret, base);
      });
      if (typeof link === "string") return { outcome: link, connector: state() };
      await reached(link);
      return { outcome: "adopted", connector: state() };
    },
    release: (url) => inTurn(async () => {
      const kept = options.keyFile ? keptSecret(options.keyFile) : null;
      // By the address's own part, so a service that moved to another base since still names the same link.
      const names = async (secret: LinkSecret) => url.endsWith(`${GROK_LINK_PATH_PREFIX}${await linkKey(secret)}`);
      if (on ? await names(on.secret) : kept && await names(kept)) {
        if (on) drop(on);
        if (options.keyFile) rmSync(options.keyFile, { force: true });
        return "released";
      }
      return readEndedState(endedFile).keys.some((key) => url.endsWith(`${GROK_LINK_PATH_PREFIX}${key}`)) ? "ended" : "none";
    }),
    taken(through) {
      on?.move.inbox.take(through);
      return state(through);
    },
    assetsFor: (bot) => (on ? moveAssetsFor(on.move.inbox, bot) : []),
    dropAssets: (seqs) => on?.move.inbox.drop(seqs),
    async end() {
      await inTurn(async () => {
        const link = on;
        if (endedFile && (link || inboxDir)) {
          const key = link ? await linkKey(link.secret) : null;
          const saved = readEndedState(endedFile);
          if (key || (inboxDir && !saved.dirtyInbox)) {
            writeEndedState(
              endedFile,
              {
                keys: key ? [...saved.keys.filter((existing) => existing !== key), key] : saved.keys,
                dirtyInbox: Boolean(inboxDir) || saved.dirtyInbox,
              },
              "could not note that the link is off",
            );
          }
        }
        if (options.keyFile) rmSync(options.keyFile, { force: true });
        if (link) drop(link);
        let cleanupError: unknown;
        if (inboxDir) {
          try {
            await clearInbox();
          } catch (error) {
            cleanupError = error;
          }
        }
        if (link) {
          // The secret is gone, so nothing can attach to the old address again even when this never arrives.
          await (options.fetch ?? fetch)(`${link.base}${GROK_LINK_ATTACH_PATH}`, {
            method: "DELETE", headers: { [GROK_LINK_SECRET_HEADER]: link.secret }, signal: AbortSignal.timeout(TURN_OFF_TIMEOUT_MS),
          }).catch((error: Error) => console.error(`Grok Bot connector: the service was not told the link is off: ${error.message}`));
        }
        if (cleanupError !== undefined) throw cleanupError;
      });
      return state();
    },
  };
}
