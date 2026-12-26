// The browser links MausBot opens from the person's Chrome to this place: the handshake, the heartbeat, the end of a
// link when its session ends, and the tabs each link's grants name.
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

import {
  agreedProtocol, compareVersions, frame, LINK_CLOSE, LINK_LIMITS, LINK_PROTOCOL, readExtensionFrame,
  type Hello, type OpResult, type PlaceFrame, type Pong, type SessionEnded, type StatusValue, type TabEndReason, type TabEvent, type TabInfo, type UpdateRequired, type Welcome,
} from "../../../shared/browser-link.ts";
import { MIN_EXTENSION_VERSION } from "../../../shared/mausbot-protocol.ts";
import type { SessionEndCode } from "../../../shared/session-end.ts";
import { grantControl, type OpenedBrowser } from "../backends.ts";
import { keepOffOwnPages, OwnPageWatch, type OwnPages } from "./own-pages.ts";
import { OpClient, type SentOp } from "./ops.ts";

/** Who a link is: the route checked each of these before the upgrade. */
export interface LinkIdentity {
  sessionId: string;
  /** The person whose Chrome it is, as the place keys lenders. */
  person: string;
  installation: string;
}

export interface Grant {
  grant: string;
  botId: string;
  via: "handover" | "open";
  url: string;
  title: string;
  /** The person took the tab over. */
  heldByPerson: boolean;
  /** The conversation whose op last used this tab: a download in it stops that conversation. */
  threadId?: string;
}

/** One welcomed link, as selection and the tools see it. */
export interface LiveLink extends LinkIdentity {
  computerId: string | null;
  extensionVersion: string;
  since: number;
  ops: Pick<OpClient, "request">;
  /** This computer: a private address is the person's own here, so it may be opened. */
  local: boolean;
  grants(): Grant[];
  grant(grant: string): Grant | null;
  /** A tab an op's result named: kept up to date, or added for `botId` when its tab.granted hasn't arrived yet. */
  remember(tab: TabInfo, botId: string, via?: "open"): void;
  /** A tab the bot closed or let go of. */
  forget(grant: string): void;
  /** `threadId`'s op used this tab just now. */
  noteThread(grant: string, threadId: string): void;
  /** tab.held and tab.handed-back, as a backend's person control. */
  personControl: NonNullable<OpenedBrowser["personControl"]>;
}

export interface ExtensionLinksOptions {
  placeVersion: string;
  environmentId: string;
  /** This computer: the extension's private-network block doesn't apply. */
  local: boolean;
  /** Security: this server's own pages, which its bots never use in the person's Chrome (own-pages.ts). */
  ownPages?: OwnPages;
  /** The link's session is still live; asked at each sweep. */
  live(sessionId: string): boolean;
  /** Its person may still link here (the lending rule, shared computers); asked at each sweep, and a link that may not
   * ends as `notHere`. */
  mayStay?(sessionId: string): boolean;
  /** The page in a tab a bot held started a download the extension couldn't stop. */
  onDownload?(event: { person: string; sessionId: string; grant: string; url: string; botId: string | null; threadId: string | null }): void;
  /** Links or grants changed. */
  changed?(): void;
  now?(): number;
  helloMs?: number;
  deadMs?: number;
  sweepMs?: number;
  linkGoneMs?: number;
  settleMs?: number;
}

/** What asking a tab for its address may take, the place's own allowance included. */
const WHERE_MS = 4_000;
const UPDATE_EXTENSION = "Update MausBot to keep using it with this place.";
const UPDATE_PLACE = "This place needs an update before MausBot can use it.";

interface Link {
  ws: WebSocket;
  identity: LinkIdentity;
  hello: Hello | null;
  since: number;
  heardAt: number;
  ops: OpClient;
  helloTimer: ReturnType<typeof setTimeout> | null;
}

interface Grants { byGrant: Map<string, Grant>; goneAt: number | null }

function frameText(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function stopHelloTimer(link: Link): void {
  if (!link.helloTimer) return;
  clearTimeout(link.helloTimer);
  link.helloTimer = null;
}

export class ExtensionLinks {
  readonly #server = new WebSocketServer({ noServer: true, maxPayload: LINK_LIMITS.extensionFrameMaxBytes });
  readonly #options: ExtensionLinksOptions;
  readonly #now: () => number;
  /** Welcomed links by session: one per session. */
  readonly #links = new Map<string, Link>();
  readonly #opening = new Set<Link>();
  /** Each session's grants outlive its link for linkGoneMs, so a reconnect keeps them. */
  readonly #grants = new Map<string, Grants>();
  readonly #sweep: ReturnType<typeof setInterval>;
  readonly #ownPages: OwnPageWatch;
  #closed = false;

  constructor(options: ExtensionLinksOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#ownPages = new OwnPageWatch(options.ownPages, this.#now, options.settleMs);
    this.#sweep = setInterval(() => this.sweep(), options.sweepMs ?? 5_000);
    this.#sweep.unref?.();
  }

  /** Answers the handshake of an upgrade the route authorized. */
  accept(upgrade: { req: IncomingMessage; socket: Socket; head: Buffer }, identity: LinkIdentity): void {
    this.#server.handleUpgrade(upgrade.req, upgrade.socket, upgrade.head, (ws) => {
      if (this.#closed) { ws.close(1001, "restarting"); return; }
      const link: Link = { ws, identity, hello: null, since: this.#now(), heardAt: this.#now(), ops: new OpClient((sent) => this.#send(link, sent), this.#now, (op) => this.#ownPages.follow(op, () => this.#whereIs(link, op))), helloTimer: null };
      this.#opening.add(link);
      link.helloTimer = setTimeout(() => this.#end(link, LINK_CLOSE.helloTimeout, "no hello"), this.#options.helloMs ?? LINK_LIMITS.helloMs);
      link.helloTimer.unref?.();
      ws.on("message", (data, binary) => {
        // ws still emits frames that arrive after close(); answering one would throw out of this listener.
        if (ws.readyState !== ws.OPEN) return;
        link.heardAt = this.#now();
        if (binary) return this.#end(link, LINK_CLOSE.badFrame, "binary frame");
        this.#receive(link, frameText(data));
      });
      ws.on("close", () => this.#closedLink(link));
      ws.on("error", () => ws.terminate());
    });
  }

  /** The session ended: its link hears why, then closes. */
  sessionEnded(sessionId: string, code: SessionEndCode): void {
    for (const link of [...this.#opening, ...this.#links.values()]) {
      if (link.identity.sessionId !== sessionId) continue;
      if (link.ws.readyState === link.ws.OPEN) this.#send(link, frame<SessionEnded>({ t: "session-ended", code }));
      this.#end(link, LINK_CLOSE.sessionEnded, "session ended");
    }
  }

  /** Welcomed links, newest first; only `person`'s when given. */
  links(person?: string): LiveLink[] {
    return [...this.#links.values()]
      .filter((link) => link.ws.readyState === link.ws.OPEN && (person === undefined || link.identity.person === person))
      .sort((a, b) => b.since - a.since)
      .map((link) => this.#view(link));
  }

  link(sessionId: string): LiveLink | null {
    const link = this.#links.get(sessionId);
    return link && link.ws.readyState === link.ws.OPEN ? this.#view(link) : null;
  }

  /** Remembers which conversation's op last used a tab; it outlives a reconnect with the tab's grant. */
  noteThread(sessionId: string, grant: string, threadId: string): void {
    const known = this.#grants.get(sessionId)?.byGrant.get(grant);
    if (known) known.threadId = threadId;
  }

  /** Whether a change arriving now could be a bot's press on this server's page in someone's Chrome (own-pages.ts). Asks
   * every link, whoever the change comes from, and waits a few seconds for a step that is still running. */
  botAtOwnPage(): Promise<boolean> {
    return this.#ownPages.mayHavePressed(() => [...this.#grants.values()].flatMap(({ byGrant }) => [...byGrant.values()].filter((grant) => !grant.heldByPerson)));
  }

  /** Ends silent links, links whose session ended, and grants of links gone past linkGoneMs. */
  sweep(): void {
    const now = this.#now();
    const deadMs = this.#options.deadMs ?? LINK_LIMITS.deadMs;
    for (const link of [...this.#opening, ...this.#links.values()]) {
      if (link.ws.readyState !== link.ws.OPEN) continue;
      if (now - link.heardAt > deadMs) { this.#end(link, LINK_CLOSE.normal, "silent"); continue; }
      if (!this.#options.live(link.identity.sessionId)) this.#end(link, LINK_CLOSE.sessionEnded, "session ended");
      else if (this.#options.mayStay?.(link.identity.sessionId) === false) this.#end(link, LINK_CLOSE.notHere, "may no longer link here");
    }
    const goneMs = this.#options.linkGoneMs ?? LINK_LIMITS.linkGoneMs;
    let changed = false;
    for (const [sessionId, grants] of this.#grants) {
      if (grants.goneAt === null || now - grants.goneAt <= goneMs) continue;
      for (const grant of grants.byGrant.values()) this.#seen(grant);
      this.#grants.delete(sessionId);
      changed = true;
    }
    if (changed) this.#options.changed?.();
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#sweep);
    for (const link of [...this.#opening, ...this.#links.values()]) this.#end(link, 1001, "restarting");
    this.#server.close();
  }

  #view(link: Link): LiveLink {
    const grants = () => this.#grantsOf(link.identity.sessionId).byGrant;
    return {
      ...link.identity,
      computerId: link.hello?.computerId ?? null,
      extensionVersion: link.hello?.extensionVersion ?? "",
      since: link.since,
      ops: keepOffOwnPages(link.ops, (grant) => grants().get(grant)?.url, (url) => this.#ownPages.has(url)),
      local: this.#options.local,
      grants: () => [...grants().values()],
      grant: (grant) => grants().get(grant) ?? null,
      remember: (tab, botId, via) => {
        const known = grants().get(tab.grant);
        if (known) this.#moved(known, tab);
        else if (via) grants().set(tab.grant, { grant: tab.grant, botId, via, url: tab.url, title: tab.title, heldByPerson: false });
      },
      forget: (grant) => { this.#seen(grants().get(grant)); grants().delete(grant); },
      noteThread: (grant, threadId) => this.noteThread(link.identity.sessionId, grant, threadId),
      personControl: grantControl(() => [...grants().values()]),
    };
  }

  #grantsOf(sessionId: string): Grants {
    let grants = this.#grants.get(sessionId);
    if (!grants) { grants = { byGrant: new Map(), goneAt: null }; this.#grants.set(sessionId, grants); }
    return grants;
  }

  /** Where a bot's tab is, or was until now. */
  #seen(grant: Grant | undefined): void {
    if (grant && !grant.heldByPerson) this.#ownPages.seen(grant.url);
  }

  #moved(grant: Grant, { url, title }: { url: string; title: string }): void {
    this.#seen(grant);
    Object.assign(grant, { url, title });
    this.#seen(grant);
  }

  /** A step's answer says where its tab is, also when the bot never gets to see that answer. */
  #placed(link: Link, result: OpResult): void {
    if (!result.ok || typeof result.tab?.url !== "string" || typeof result.tab.title !== "string") return;
    const known = this.#grantsOf(link.identity.sessionId).byGrant.get(result.tab.grant);
    if (known) this.#moved(known, result.tab);
    else this.#ownPages.seen(result.tab.url);
  }

  /** Where a step left its tab, asked of the extension; undefined when nobody says. */
  async #whereIs(link: Link, { tab, botId, threadId }: SentOp): Promise<string | undefined> {
    if (!("grant" in tab)) return undefined;
    const answer = await link.ops.request({ op: "status", args: {}, tab, botId, threadId, remainingMs: WHERE_MS });
    const url: unknown = answer.ok ? answer.tab?.url ?? (answer.value as Partial<StatusValue> | null)?.url : undefined;
    return typeof url === "string" ? url : undefined;
  }

  #send(link: Link, body: PlaceFrame): void {
    if (link.ws.readyState !== link.ws.OPEN) throw new Error("link closed");
    link.ws.send(JSON.stringify(body));
  }

  #end(link: Link, code: number, reason: string): void {
    stopHelloTimer(link);
    if (link.ws.readyState === link.ws.OPEN || link.ws.readyState === link.ws.CONNECTING) link.ws.close(code, reason);
    this.#closedLink(link);
  }

  #closedLink(link: Link): void {
    this.#opening.delete(link);
    link.ops.close();
    if (this.#links.get(link.identity.sessionId) !== link) return;
    this.#links.delete(link.identity.sessionId);
    const grants = this.#grants.get(link.identity.sessionId);
    if (grants) grants.goneAt = this.#now();
    this.#options.changed?.();
  }

  #receive(link: Link, text: string): void {
    const parsed = readExtensionFrame(text);
    if (!parsed) return this.#end(link, LINK_CLOSE.badFrame, "bad frame");
    if (!link.hello) {
      if (parsed.t !== "hello") return this.#end(link, LINK_CLOSE.badFrame, "hello first");
      return this.#hello(link, parsed);
    }
    switch (parsed.t) {
      case "hello": return this.#end(link, LINK_CLOSE.badFrame, "second hello");
      case "ping": return this.#send(link, frame<Pong>({ t: "pong", at: parsed.at, placeNow: this.#now() }));
      case "result": this.#placed(link, parsed); return link.ops.receive(parsed);
      case "otp-needed": return void link.ops.otpNeeded(parsed);
      case "event": return this.#event(link, parsed);
      case "error": return;
    }
  }

  #hello(link: Link, hello: Hello): void {
    stopHelloTimer(link);
    if (hello.installation !== link.identity.installation) return this.#end(link, LINK_CLOSE.unauthenticated, "wrong installation");
    const agreed = agreedProtocol(LINK_PROTOCOL, hello.protocol);
    const placeOld = agreed === null && hello.protocol.min > LINK_PROTOCOL.max;
    if (agreed === null || compareVersions(hello.extensionVersion, MIN_EXTENSION_VERSION) < 0) {
      this.#send(link, frame<UpdateRequired>(placeOld
        ? { t: "update-required", who: "place", minVersion: this.#options.placeVersion, message: UPDATE_PLACE }
        : { t: "update-required", who: "extension", minVersion: MIN_EXTENSION_VERSION, message: UPDATE_EXTENSION }));
      return this.#end(link, LINK_CLOSE.updateRequired, "update required");
    }
    link.hello = hello;
    this.#opening.delete(link);
    const previous = this.#links.get(link.identity.sessionId);
    if (previous && previous !== link) {
      this.#links.delete(link.identity.sessionId);
      this.#end(previous, LINK_CLOSE.replaced, "replaced");
    }
    this.#links.set(link.identity.sessionId, link);
    const grants = this.#grants.get(link.identity.sessionId);
    if (grants) grants.goneAt = null;
    this.#send(link, frame<Welcome>({
      t: "welcome", protocol: agreed, placeVersion: this.#options.placeVersion, environmentId: this.#options.environmentId,
      minExtensionVersion: MIN_EXTENSION_VERSION, heartbeatMs: LINK_LIMITS.heartbeatMs,
      limits: { uploadMaxBytes: LINK_LIMITS.uploadMaxBytes, resultMaxBytes: LINK_LIMITS.resultMaxBytes, queueDepth: LINK_LIMITS.queueDepth, tabs: LINK_LIMITS.tabsPerPlace },
      local: this.#options.local,
    }));
    this.#options.changed?.();
  }

  #event(link: Link, event: TabEvent): void {
    const sessionId = link.identity.sessionId;
    const grants = this.#grantsOf(sessionId);
    const known = grants.byGrant.get(event.grant);
    switch (event.event) {
      case "tab.granted":
        if (typeof event.botId !== "string" || (event.via !== "handover" && event.via !== "open") || typeof event.url !== "string" || typeof event.title !== "string") return;
        this.#seen(known);
        grants.byGrant.set(event.grant, { grant: event.grant, botId: event.botId, via: event.via, url: event.url, title: event.title, heldByPerson: false, ...(known?.threadId ? { threadId: known.threadId } : {}) });
        this.#ownPages.seen(event.url);
        break;
      case "tab.navigated":
        if (typeof event.url !== "string" || typeof event.title !== "string") return;
        if (known) this.#moved(known, event);
        else this.#ownPages.seen(event.url);
        break;
      case "tab.held":
        this.#seen(known);
        if (known) known.heldByPerson = true;
        break;
      case "tab.handed-back":
        if (known) known.heldByPerson = false;
        this.#seen(known);
        break;
      case "tab.ended":
        this.#endGrant(grants, event.grant, event.reason);
        break;
      case "tab.download": {
        const botId = known?.botId ?? null;
        this.#options.onDownload?.({ person: link.identity.person, sessionId, grant: event.grant, url: event.url, botId, threadId: known?.threadId ?? null });
        break;
      }
    }
    this.#options.changed?.();
  }

  #endGrant(grants: Grants, grant: string, reason: TabEndReason): void {
    const ended = reason === "debugger-cancelled" ? [...grants.byGrant.keys()] : [grant];
    for (const one of ended) {
      this.#seen(grants.byGrant.get(one));
      grants.byGrant.delete(one);
    }
  }
}
