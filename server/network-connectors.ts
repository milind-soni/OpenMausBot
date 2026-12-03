// A Team Cloud's network connectors: a small program the team's IT runs inside their own network, which dials this Cloud
// and carries the bots' connections to the sites an admin listed (shared/network-sites.ts). The link is the lent
// computer's (electron/device-link-protocol.mjs): one WebSocket carrying many TCP streams, the connector connecting each.
// Security:
//   - only an admin's listed sites ever go down a connector, never what the connector says it reaches;
//   - a listed site never falls back to this Cloud's own network while its connector is away: a name that is internal
//     there could be someone else's on the internet;
//   - an enrolment code is single use, short lived and stored hashed, and only a hash of each connector's secret is kept;
//   - every bot of the team can reach every listed site (the box's gate knows no bot).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { readFileSync } from "node:fs";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";

import { createLinkMux, LINK_ASLEEP, MAX_CHUNK, type LinkMux, type LinkOpened } from "./device-links.ts";
import { formatNetworkSite, NETWORK_SITES_MAX, parseNetworkSite, siteMatches, type NetworkSite } from "../shared/network-sites.ts";
import { writeFileAtomic } from "./atomic.ts";

export const NETWORK_CONNECTORS_FILE = "network-connectors.json";
export const CONNECTOR_SECRET_HEADER = "x-omb-connector-secret";
/** Sent when an admin removed the connector: it stops instead of dialling again. */
export const LINK_REMOVED = 4003;
const CODE_MS = 30 * 60_000;
const PING_MS = 10_000;
/** A bot's connection waits this long for its connector to come back (a Cloud that just woke) before it is refused. */
const LINK_WAIT_MS = 10_000;
/** Wrong codes: past this many in the window, every enrolment is refused until it passes. */
const ENROL_FAILURES = 10, ENROL_WINDOW_MS = 10 * 60_000;

const connectorSchema = z.object({
  id: z.string().regex(/^nc_[\w-]{12}$/),
  name: z.string().min(1).max(60),
  sites: z.array(z.string()).max(NETWORK_SITES_MAX),
  createdAt: z.number(),
  createdBy: z.string(),
  secretHash: z.string().nullable(),
  code: z.object({ hash: z.string(), expiresAt: z.number() }).nullable(),
  enrolledAt: z.number().optional(),
});
const fileSchema = z.object({ v: z.literal(1), connectors: z.array(connectorSchema) });
export type NetworkConnector = z.infer<typeof connectorSchema>;

const hash = (value: string) => createHash("sha256").update(value).digest();
const sameHash = (stored: string, given: string) => {
  const a = Buffer.from(stored, "hex"), b = hash(given);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The sites as typed, normalized, or the first one that can't be a site. */
export function readSites(raw: readonly unknown[]): { sites: string[] } | { bad: string } {
  const sites: string[] = [];
  for (const entry of raw) {
    const site = typeof entry === "string" ? parseNetworkSite(entry) : null;
    if (!site) return { bad: String(entry).slice(0, 80) };
    const text = formatNetworkSite(site);
    if (!sites.includes(text)) sites.push(text);
  }
  return sites.length && sites.length <= NETWORK_SITES_MAX ? { sites } : { bad: "" };
}

export class NetworkConnectorStore {
  readonly #file: string;
  readonly #now: () => number;
  #data: z.infer<typeof fileSchema>;
  #failures: number[] = [];

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
    let parsed: z.infer<typeof fileSchema> | null = null;
    try { parsed = fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))); } catch { parsed = null; }
    this.#data = parsed ?? { v: 1, connectors: [] };
  }

  #save(): void { writeFileAtomic(this.#file, `${JSON.stringify(this.#data, null, 2)}\n`, { mode: 0o600 }); }

  list(): NetworkConnector[] { return this.#data.connectors.map((connector) => ({ ...connector })); }
  get(id: string): NetworkConnector | null { return this.#data.connectors.find((connector) => connector.id === id) ?? null; }

  /** A new connector and its one-time code, which is shown once and kept only as a hash. */
  create(name: string, sites: string[], by: string): { connector: NetworkConnector; code: string } {
    const code = `ncc_${randomBytes(20).toString("base64url")}`;
    const connector: NetworkConnector = {
      id: `nc_${randomBytes(9).toString("base64url")}`, name, sites, createdAt: this.#now(), createdBy: by,
      secretHash: null, code: { hash: hash(code).toString("hex"), expiresAt: this.#now() + CODE_MS },
    };
    this.#data = { v: 1, connectors: [...this.#data.connectors, connector] };
    this.#save();
    return { connector: { ...connector }, code };
  }

  /** A fresh code for a connector whose program must enrol again (a new machine); its old secret stops working. */
  renew(id: string): string | null {
    const connector = this.get(id);
    if (!connector) return null;
    const code = `ncc_${randomBytes(20).toString("base64url")}`;
    this.#replace({ ...connector, secretHash: null, code: { hash: hash(code).toString("hex"), expiresAt: this.#now() + CODE_MS } });
    return code;
  }

  /** Trades a one-time code for the connector's secret; null for a wrong, used or expired code, or while too many wrong
   * codes were tried. */
  enrol(code: string): { connector: NetworkConnector; secret: string } | null {
    const now = this.#now();
    this.#failures = this.#failures.filter((at) => now - at < ENROL_WINDOW_MS);
    if (this.#failures.length >= ENROL_FAILURES) return null;
    const connector = /^ncc_[\w-]{20,60}$/.test(code)
      ? this.#data.connectors.find((entry) => entry.code !== null && sameHash(entry.code.hash, code)) : undefined;
    if (!connector || connector.code!.expiresAt < now) { this.#failures.push(now); return null; }
    const secret = randomBytes(32).toString("base64url");
    const enrolled = { ...connector, secretHash: hash(secret).toString("hex"), code: null, enrolledAt: now };
    this.#replace(enrolled);
    return { connector: { ...enrolled }, secret };
  }

  /** The connector this secret is for, or null. */
  verify(id: string, secret: string): NetworkConnector | null {
    const connector = this.get(id);
    return connector?.secretHash && secret && sameHash(connector.secretHash, secret) ? { ...connector } : null;
  }

  remove(id: string): boolean {
    const before = this.#data.connectors.length;
    this.#data = { v: 1, connectors: this.#data.connectors.filter((connector) => connector.id !== id) };
    if (this.#data.connectors.length === before) return false;
    this.#save();
    return true;
  }

  #replace(next: NetworkConnector): void {
    this.#data = { v: 1, connectors: this.#data.connectors.map((connector) => (connector.id === next.id ? next : connector)) };
    this.#save();
  }
}

/** One connection's way into the team's network, for the box's gate. */
export interface NetworkRoute { name: string; open(target: { host: string; port: number }): Promise<LinkOpened> }

interface Link { ws: WebSocket; mux: LinkMux; since: number; heard: boolean; reaches: string[]; version: string | null }

export interface NetworkLinksStatus { id: string; online: boolean; since: number | null; reaches: string[]; version: string | null }

export class NetworkLinks {
  readonly #server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_CHUNK + 4 });
  readonly #links = new Map<string, Link>();
  readonly #waiting = new Map<string, Set<() => void>>();
  readonly #connectors: () => readonly NetworkConnector[];
  readonly #waitMs: number;
  #pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: { connectors: () => readonly NetworkConnector[]; waitMs?: number; pingMs?: number }) {
    this.#connectors = options.connectors;
    this.#waitMs = options.waitMs ?? LINK_WAIT_MS;
    const pingMs = options.pingMs ?? PING_MS;
    this.#pingTimer = setInterval(() => {
      for (const [id, link] of this.#links) {
        if (!this.#connectors().some((connector) => connector.id === id)) { link.ws.close(LINK_REMOVED, "removed"); continue; }
        if (!link.heard) { link.ws.terminate(); continue; }
        link.heard = false;
        try { link.ws.ping(); } catch {}
      }
    }, pingMs);
    this.#pingTimer.unref?.();
  }

  /** Answers the handshake of a connector the route has verified; a newer link for it replaces the older one. */
  accept(upgrade: { req: IncomingMessage; socket: Socket; head: Buffer }, id: string, power?: { sleeping(): boolean; sleepSignal(): AbortSignal } | null): void {
    this.#server.handleUpgrade(upgrade.req, upgrade.socket, upgrade.head, (ws) => {
      if (power?.sleeping()) { ws.close(LINK_ASLEEP, "asleep"); return; }
      this.#links.get(id)?.ws.close(1000, "replaced");
      const mux = createLinkMux({ send: (frame) => { if (ws.readyState === ws.OPEN) ws.send(frame); } });
      const link: Link = { ws, mux, since: Date.now(), heard: true, reaches: [], version: null };
      this.#links.set(id, link);
      ws.send(JSON.stringify({ t: "hello" }));
      ws.on("pong", () => { link.heard = true; });
      ws.on("message", (data, binary) => {
        link.heard = true;
        const frame = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        if (binary) return mux.receive(frame);
        const text = frame.toString("utf8");
        let message: { t?: unknown; reaches?: unknown; version?: unknown } | null = null;
        try { message = JSON.parse(text); } catch { return; }
        if (message?.t === "ping") { ws.send(JSON.stringify({ t: "pong" })); return; }
        // What the connector says it reaches is shown to admins only; routing never reads it.
        if (message?.t === "about") {
          link.reaches = Array.isArray(message.reaches) ? message.reaches.filter((site): site is string => typeof site === "string").slice(0, 50).map((site) => site.slice(0, 120)) : [];
          link.version = typeof message.version === "string" ? message.version.slice(0, 40) : null;
          return;
        }
        mux.receive(text);
      });
      ws.on("error", () => ws.terminate());
      const sleep = power?.sleepSignal();
      const asleep = () => ws.close(LINK_ASLEEP, "asleep");
      sleep?.addEventListener("abort", asleep, { once: true });
      ws.once("close", () => {
        sleep?.removeEventListener("abort", asleep);
        mux.close();
        if (this.#links.get(id) === link) this.#links.delete(id);
      });
      for (const wake of this.#waiting.get(id) ?? []) wake();
    });
  }

  /** Ends a removed connector's link: it is told so and stops. */
  drop(id: string): void { this.#links.get(id)?.ws.close(LINK_REMOVED, "removed"); }

  status(id: string): NetworkLinksStatus {
    const link = this.#links.get(id);
    const online = Boolean(link && link.ws.readyState === link.ws.OPEN);
    return { id, online, since: online ? link!.since : null, reaches: online ? link!.reaches : [], version: online ? link!.version : null };
  }

  /** The connector an admin listed this site under, whatever its state; null for a site none lists. */
  route(target: { host: string; port: number }): NetworkRoute | null {
    const connector = this.#connectors().find((entry) => entry.secretHash !== null && entry.sites.some((raw) => {
      const site: NetworkSite | null = parseNetworkSite(raw);
      return site !== null && siteMatches(site, target);
    }));
    if (!connector) return null;
    return { name: connector.name, open: (wanted) => this.#open(connector.id, wanted) };
  }

  async #open(id: string, target: { host: string; port: number }): Promise<LinkOpened> {
    const live = () => { const link = this.#links.get(id); return link && link.ws.readyState === link.ws.OPEN ? link : null; };
    let link = live();
    if (!link) {
      await new Promise<void>((done) => {
        const waiters = this.#waiting.get(id) ?? new Set<() => void>();
        const wake = () => { clearTimeout(timer); waiters.delete(wake); done(); };
        const timer = setTimeout(wake, this.#waitMs);
        timer.unref?.();
        waiters.add(wake);
        this.#waiting.set(id, waiters);
      });
      link = live();
    }
    return link ? link.mux.open(target) : { gone: true };
  }

  close(): void {
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    this.#pingTimer = null;
    for (const link of this.#links.values()) link.ws.close(1001, "restarting");
    this.#links.clear();
  }
}

let current: NetworkLinks | null = null;
/** The Team Cloud's connectors, for the box's gate; null anywhere else. */
export function setNetworkLinks(links: NetworkLinks | null): void { current = links; }
export const networkRoute = (target: { host: string; port: number }): NetworkRoute | null => current?.route(target) ?? null;

/** One line for a bot's instructions naming the team's own sites it can reach, and through which connector. */
export function networkSitesPrompt(connectors: readonly NetworkConnector[], status: (id: string) => NetworkLinksStatus): string {
  const enrolled = connectors.filter((connector) => connector.secretHash !== null);
  if (!enrolled.length) return "";
  const parts = enrolled.map((connector) => `${connector.sites.join(", ")} (through "${connector.name}", ${status(connector.id).online ? "online" : "offline now"})`);
  return `\n\nYour shell reaches these sites inside the team's own network, by name, with curl or any HTTP client: ${parts.join("; ")}. Nothing else in that network is reachable, and a site whose connector is offline answers 503: say so rather than trying another way.`;
}
