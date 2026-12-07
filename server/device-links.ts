// My Cloud's end of each lent computer's device link: while that computer is online and lends its internet
// connection, the bots' browsers here reach the web through it, so sites see the person's own connection.
import { isIP, type Socket } from "node:net";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

import { createLinkMux, LINK_ASLEEP, LINK_ENDED, MAX_CHUNK, type LinkMux, type LinkOpened, type LinkStream } from "../electron/device-link-protocol.mjs";

export { createLinkMux, LINK_ASLEEP, MAX_CHUNK, type LinkMux, type LinkOpened, type LinkStream };

const PING_MS = 10_000;
/** A page opens many connections: the computer is marked used at most this often. */
const USED_EVERY_MS = 60_000;

/** A lent computer's internet connection, as one connection's way out. */
export interface DeviceRoute { open(target: { host: string; port: number }): Promise<LinkOpened> }

/** The sites a lent computer's commands serve on its own loopback, by port, under the name the computer gave. */
export interface PreviewRoute { machine: string; open(port: number): Promise<LinkOpened> }

/** A lent computer's real Chrome, as one connection's way in. */
export interface ChromeRoute { open(): Promise<LinkOpened> }

/** Optional targeting when a person has multiple computers online at once: prefer the named computer, or the computer
 * belonging to the session they are typing from, before falling back to the newest connected link. */
export interface DeviceRoutePreference {
  computerId?: string | null;
  session?: string | null;
}

export interface LinkedComputer {
  /** The lending registration's own key: its session and computer id. */
  key: string;
  person: string;
  /** The lent computer's id, when known, for deterministic multi-computer routing. */
  computerId?: string;
  /** The sign-in session that registered this computer, so traffic prefers the machine the user is typing on. */
  session?: string;
  internet: boolean;
  chrome: boolean;
  /** It opens the sites its lent commands serve on its own loopback. */
  preview?: boolean;
  /** The name the computer registered under. */
  name?: string;
  /** Its sign-in is still live: asked at each page and each ping, so a session signed out carries no more browsing and
   * its link ends. */
  live: () => boolean;
  /** The address My Cloud sees the computer connect from: its home's public address, which it never connects to. */
  seenAs: string | null;
  /** A page opened through it: its "Last used" moves. */
  used?: () => void;
}

export interface ActiveDeviceLink {
  key: string;
  computerId?: string;
  session?: string;
  internet: boolean;
  chrome: boolean;
  since: number;
}

interface Link { ws: WebSocket; mux: LinkMux; computer: LinkedComputer; since: number; heard: boolean; usedAt: number }

export class DeviceLinks {
  readonly #server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_CHUNK + 4 });
  readonly #links = new Map<string, Link>();
  readonly #pingMs: number;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  constructor(options: { pingMs?: number } = {}) {
    this.#pingMs = options.pingMs ?? PING_MS;
  }

  #syncPingTimer(): void {
    if (this.#closed || this.#links.size === 0) {
      if (this.#pingTimer) {
        clearInterval(this.#pingTimer);
        this.#pingTimer = null;
      }
      return;
    }
    if (this.#pingTimer) return;
    this.#pingTimer = setInterval(() => {
      for (const link of Array.from(this.#links.values())) {
        if (!link.computer.live()) { link.ws.close(LINK_ENDED, "lending ended"); continue; }
        if (!link.heard) { link.ws.terminate(); continue; }
        link.heard = false;
        try { link.ws.ping(); } catch {}
      }
    }, this.#pingMs);
    this.#pingTimer.unref?.();
  }

  /** Picks the best live link for `person` supporting `capability`: explicit `computerId` match first, then matching
   * `session` (the machine the user is currently typing from), then newest connected link. */
  #pick(person: string, capability: "internet" | "chrome" | "preview", prefer?: DeviceRoutePreference | null): Link | null {
    const score = (link: Link): number => {
      if (prefer?.computerId && link.computer.computerId === prefer.computerId) return 2;
      if (prefer?.session && link.computer.session === prefer.session) return 1;
      return 0;
    };
    let best: Link | null = null;
    let bestScore = -1;
    for (const link of this.#links.values()) {
      if (link.computer.person !== person || link.computer[capability] !== true || link.ws.readyState !== link.ws.OPEN || !link.computer.live()) continue;
      const rank = score(link);
      if (!best || rank > bestScore || (rank === bestScore && link.since > best.since)) {
        best = link;
        bestScore = rank;
      }
    }
    return best;
  }

  /** Answers the handshake for a computer the route has authorized. A Cloud going to sleep closes it as asleep, so the
   * computer waits for it to wake instead of dialling it; a newer link for the same computer replaces this one. */
  accept(upgrade: { req: IncomingMessage; socket: Socket; head: Buffer }, computer: LinkedComputer, power?: { sleeping(): boolean; sleepSignal(): AbortSignal } | null): void {
    this.#server.handleUpgrade(upgrade.req, upgrade.socket, upgrade.head, (ws) => {
      if (this.#closed) { ws.close(1001, "restarting"); return; }
      if (power?.sleeping()) { ws.close(LINK_ASLEEP, "asleep"); return; }
      this.drop(computer.key, 1000);
      const mux = createLinkMux({ send: (frame) => { if (ws.readyState === ws.OPEN) ws.send(frame); } });
      const link: Link = { ws, mux, computer: { ...computer, seenAs: computer.seenAs && isIP(computer.seenAs) ? computer.seenAs : null }, since: Date.now(), heard: true, usedAt: 0 };
      this.#links.set(computer.key, link);
      this.#syncPingTimer();
      ws.send(JSON.stringify({ t: "hello", ...(link.computer.seenAs ? { seenAs: link.computer.seenAs } : {}) }));
      ws.on("pong", () => { link.heard = true; });
      ws.on("message", (data, binary) => {
        link.heard = true;
        const frame = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        if (binary) return mux.receive(frame);
        const text = frame.toString("utf8");
        if (text === JSON.stringify({ t: "ping" })) { ws.send(JSON.stringify({ t: "pong" })); return; }
        mux.receive(text);
      });
      ws.on("error", () => ws.terminate());
      const sleep = power?.sleepSignal();
      const asleep = () => ws.close(LINK_ASLEEP, "asleep");
      sleep?.addEventListener("abort", asleep, { once: true });
      ws.once("close", () => {
        sleep?.removeEventListener("abort", asleep);
        mux.close();
        if (this.#links.get(computer.key) === link) this.#links.delete(computer.key);
        this.#syncPingTimer();
      });
    });
  }

  /** All live open device links belonging to `person`, newest first. */
  activeLinks(person: string): ActiveDeviceLink[] {
    const out: ActiveDeviceLink[] = [];
    for (const link of this.#links.values()) {
      if (link.computer.person !== person || link.ws.readyState !== link.ws.OPEN || !link.computer.live()) continue;
      out.push({
        key: link.computer.key,
        ...(link.computer.computerId ? { computerId: link.computer.computerId } : {}),
        ...(link.computer.session ? { session: link.computer.session } : {}),
        internet: link.computer.internet,
        chrome: link.computer.chrome,
        since: link.since,
      });
    }
    return out.sort((a, b) => b.since - a.since);
  }

  /** Best open link of `person`'s computers that lends its internet connection, or null. */
  route(person: string, prefer?: DeviceRoutePreference | null): DeviceRoute | null {
    const chosen = this.#pick(person, "internet", prefer);
    return chosen ? { open: async (target) => {
      const opened = await chosen.mux.open(target);
      if ("join" in opened && Date.now() - chosen.usedAt >= USED_EVERY_MS) { chosen.usedAt = Date.now(); chosen.computer.used?.(); }
      return opened;
    } } : null;
  }

  /** Best open link of `person`'s computers that lends its Chrome, or null. */
  chromeRoute(person: string, prefer?: DeviceRoutePreference | null): ChromeRoute | null {
    const chosen = this.#pick(person, "chrome", prefer);
    return chosen ? { open: async () => {
      const opened = await chosen.mux.open({ chrome: true });
      if ("join" in opened && Date.now() - chosen.usedAt >= USED_EVERY_MS) { chosen.usedAt = Date.now(); chosen.computer.used?.(); }
      return opened;
    } } : null;
  }

  /** Best open link of `person`'s computers that opens the sites its commands serve, or null. */
  previewRoute(person: string, prefer?: DeviceRoutePreference | null): PreviewRoute | null {
    const chosen = this.#pick(person, "preview", prefer);
    return chosen ? { machine: chosen.computer.name ?? "", open: async (port) => {
      const opened = await chosen.mux.open({ preview: port });
      if ("join" in opened && Date.now() - chosen.usedAt >= USED_EVERY_MS) { chosen.usedAt = Date.now(); chosen.computer.used?.(); }
      return opened;
    } } : null;
  }

  /** Lending from that computer ended or changed: its link ends with it. */
  drop(key: string, code = LINK_ENDED): void {
    const link = this.#links.get(key);
    if (!link) return;
    this.#links.delete(key);
    this.#syncPingTimer();
    link.ws.close(code, code === LINK_ENDED ? "lending ended" : "replaced");
  }

  close(): void {
    this.#closed = true;
    this.#syncPingTimer();
    for (const link of this.#links.values()) link.ws.close(1001, "restarting");
    this.#links.clear();
  }
}
