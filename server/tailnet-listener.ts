// This server on the tailnet: either `tailscale serve` fronts it with HTTPS (nothing is bound here, the origin goes into
// links), or it listens on each tailnet address itself.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";

import { paceUploads } from "./body-deadline.ts";
import { IDLE_HTTP_SERVER } from "./due-timer.ts";
import { bareAddress, inTailscaleRange, isNodeName, isTailnetName, tailnetHosts, tailnetInterfaceAddresses, tailnetOrigin } from "../electron/tailnet.mjs";

/** `addresses: "interface"` follows whatever Tailscale's own interface carries. `customDomain` marks a Headscale / custom MagicDNS suffix.
 * A share served on a port other than 443 may also listen on the interface, so `http://<name>:<port>` addresses reach this
 * server too. */
export type TailnetShareConfig =
  | { name: string; served: string; addresses?: string[] | "interface"; customDomain?: boolean }
  | { name: string; addresses: string[] | "interface"; customDomain?: boolean };

export interface TailnetShareState {
  origin: string | null;
  listening: string[];
  error: string | null;
}

const FOLLOW_MS = 15_000;
const CLOSE_MS = 1_000;

/** A served origin must be `https://<name>[:port]` and nothing more. */
function servedOrigin(name: string, value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const bare = url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
    return bare && url.hostname === name ? url.origin : null;
  } catch {
    return null;
  }
}

/** Fails closed: anything malformed is no share at all, and an address must be Tailscale's. `standIn` is a test rig's own
 * address playing a tailnet one, where CI has no Tailscale. Pass `allowCustomDomain: true` (or `customDomain: true` in
 * `input` when opted in) for Headscale / custom MagicDNS suffixes. */
export function readTailnetShare(
  input: unknown,
  standIn = process.env.OMB_TEST_TAILNET_STAND_IN,
  options: { allowCustomDomain?: boolean } = {},
): TailnetShareConfig | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const name = typeof raw.name === "string" ? raw.name.trim().toLowerCase().replace(/\.$/, "") : "";
  const customDomain = options.allowCustomDomain === true && !isTailnetName(name) && isNodeName(name);
  if (!isTailnetName(name) && !customDomain) return null;
  const domainTag = customDomain ? { customDomain: true as const } : {};
  if (raw.served !== undefined) {
    const served = servedOrigin(name, raw.served);
    if (!served) return null;
    const alsoListen = raw.addresses === "interface" && new URL(served).port !== "" ? { addresses: "interface" as const } : {};
    return { name, served, ...alsoListen, ...domainTag };
  }
  if (raw.addresses === undefined || raw.addresses === "interface") return { name, addresses: "interface", ...domainTag };
  if (!Array.isArray(raw.addresses) || raw.addresses.length === 0 || raw.addresses.length > 8) return null;
  const addresses = raw.addresses.map((address) => bareAddress(String(address)));
  return addresses.every((address) => isIP(address) !== 0 && (inTailscaleRange(address) || address === standIn))
    ? { name, addresses: [...new Set(addresses)], ...domainTag }
    : null;
}

/** `OMB_TAILNET_NAME`, set by `openmausbot serve --tailscale`, follows Tailscale's interface. With `OMB_TAILNET_SERVED`
 * (the HTTPS origin `tailscale serve` gives it) nothing is bound on 443, and on another port (8443, 10000) the interface is
 * listened on too; `OMB_TAILNET_ADDRESSES` (a comma list) pins the addresses.
 * Set `OMB_TAILNET_CUSTOM_DOMAIN=1` to allow Headscale / custom MagicDNS suffixes. */
export function tailnetShareFromEnv(env: NodeJS.ProcessEnv): TailnetShareConfig | null {
  if (!env.OMB_TAILNET_NAME) return null;
  const addresses = env.OMB_TAILNET_ADDRESSES?.split(",").map((part) => part.trim()).filter(Boolean);
  const allowCustomDomain = env.OMB_TAILNET_CUSTOM_DOMAIN === "1" || env.OMB_TAILNET_CUSTOM_DOMAIN === "true";
  // readTailnetShare keeps `addresses: "interface"` beside a served origin only when that origin has a port of its own.
  const listen = addresses?.length ? { addresses } : env.OMB_TAILNET_SERVED ? { addresses: "interface" } : {};
  return readTailnetShare(
    { name: env.OMB_TAILNET_NAME, ...(env.OMB_TAILNET_SERVED ? { served: env.OMB_TAILNET_SERVED } : {}), ...listen },
    env.OMB_TEST_TAILNET_STAND_IN ?? process.env.OMB_TEST_TAILNET_STAND_IN,
    { allowCustomDomain },
  );
}

/**
 * Security: a peer is answered only when it is a Tailscale address or this machine itself (a connection to one of its own
 * addresses comes from that address). Tailscale delivers a peer's packets only with that peer's own source address.
 */
export function tailnetPeerAllowed(remoteAddress: string | undefined, bound: readonly string[]): boolean {
  const remote = bareAddress(remoteAddress);
  return Boolean(remote) && (inTailscaleRange(remote) || bound.includes(remote));
}

export function hostAllowed(host: string | string[] | undefined, allowed: ReadonlySet<string>): boolean {
  const value = (Array.isArray(host) ? host[0] : host)?.trim().toLowerCase();
  return Boolean(value) && allowed.has(value!);
}

type Handle = (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;

export interface TailnetShareOptions {
  port(): number;
  /** The existing primary server's live address, for reusing its listener. */
  primaryAddress?: () => ReturnType<Server["address"]>;
  handle: Handle;
  /** WebSocket upgrades through the same handler. */
  attach: (server: Server, handle: Handle) => void;
  log?: (line: string) => void;
  interfaces?: () => ReturnType<typeof networkInterfaces>;
}

export function createTailnetShare(options: TailnetShareOptions) {
  const log = options.log ?? (() => {});
  const interfaces = options.interfaces ?? networkInterfaces;
  let started = false;
  let desired: TailnetShareConfig | null = null;
  let listeners = new Map<string, Server>();
  let covered: string[] = [];
  const listening = () => [...covered, ...listeners.keys()];
  const connections = new WeakMap<Server, Set<Socket>>();
  let allowed: ReadonlySet<string> = new Set();
  let error: string | null = null;
  /** The last error written to the log: the follow loop re-binds every 15 s, so the same failure is logged once. */
  let loggedError: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let applying = Promise.resolve();
  let tellParent: ((answer: object) => void) | null = null;
  let toldParent = "";

  /** The desktop app hears what changed by itself: the share comes up after its message, or Tailscale's interface moves. */
  function announce(): void {
    const answer = JSON.stringify(share.state());
    if (!tellParent || answer === toldParent) return;
    toldParent = answer;
    tellParent({ type: "openmausbot:tailnet-share-state", ...share.state() });
  }

  const guarded: Handle = async (req, res) => {
    if (!hostAllowed(req.headers.host, allowed)) {
      res.writeHead(421, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "misdirected: this listener answers only this computer's tailnet name" }));
      return;
    }
    return options.handle(req, res);
  };

  /** Node's closeAllConnections skips upgraded sockets and close() waits for them, so an open WebSocket would outlive the
   * share and hold up every later change. */
  const close = (server: Server) => {
    for (const socket of connections.get(server) ?? []) socket.destroy();
    return Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, CLOSE_MS).unref()),
    ]);
  };

  function open(address: string): Promise<Server> {
    const server = createServer(IDLE_HTTP_SERVER, guarded);
    paceUploads(server);
    options.attach(server, guarded);
    const held = new Set<Socket>();
    connections.set(server, held);
    server.on("connection", (socket) => {
      if (!tailnetPeerAllowed(socket.remoteAddress, listening())) return void socket.destroy();
      held.add(socket);
      socket.once("close", () => held.delete(socket));
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port: options.port(), host: address, ipv6Only: address.includes(":") }, () => {
        server.off("error", reject);
        server.on("error", (failure) => log(`tailnet: ${address} ${failure.message}`));
        resolve(server);
      });
    });
  }

  async function bind(config: TailnetShareConfig | null): Promise<void> {
    const primary = options.primaryAddress?.();
    const wildcard = primary && typeof primary === "object" && primary.port === options.port() && primary.address === "0.0.0.0";
    const currentInterfaces: ReturnType<typeof networkInterfaces> = config && "addresses" in config && (config.addresses === "interface" || wildcard) ? interfaces() : {};
    const wanted = config && "addresses" in config && config.addresses ? (config.addresses === "interface" ? tailnetInterfaceAddresses(currentInterfaces) : config.addresses) : [];
    const local = Object.values(currentInterfaces).flatMap((entries) => (entries ?? []).map((entry) => bareAddress(entry.address)));
    covered = primary && typeof primary === "object" && primary.port === options.port()
      ? wanted.filter((address) => primary.address === address || (wildcard && isIP(address) === 4 && local.includes(address))) : [];
    for (const [address, server] of listeners) {
      if (!wanted.includes(address) || covered.includes(address)) {
        listeners.delete(address);
        await close(server);
      }
    }
    const failures: string[] = [];
    for (const address of wanted) {
      if (listeners.has(address) || covered.includes(address)) continue;
      try {
        listeners.set(address, await open(address));
        log(`tailnet: listening on ${address.includes(":") ? `[${address}]` : address}:${options.port()} for ${config!.name}`);
      } catch (failure) {
        failures.push(`${address}: ${(failure as NodeJS.ErrnoException).code ?? (failure as Error).message}`);
      }
    }
    allowed = config
      ? tailnetHosts({ name: config.name, addresses: listening(), port: options.port(), allowCustomDomain: config.customDomain === true })
      : new Set();
    error = config && "addresses" in config && listening().length === 0
      ? failures.length ? `could not listen on the tailnet (${failures.join("; ")})` : "Tailscale's interface has no address on this computer"
      : failures.length ? `could not listen on ${failures.join("; ")}` : null;
    if (error && error !== loggedError) log(`tailnet: ${error}`);
    loggedError = error;
  }

  function follow(config: TailnetShareConfig | null) {
    if (timer) clearInterval(timer);
    timer = null;
    if (!config || !("addresses" in config) || config.addresses !== "interface") return;
    timer = setInterval(() => void reconcile().then(announce), FOLLOW_MS);
    timer.unref?.();
  }

  const reconcile = () => {
    applying = applying.then(() => (started ? bind(desired) : undefined)).catch((failure: Error) => log(`tailnet: ${failure.message}`));
    return applying;
  };

  const share = {
    /** Takes effect once the main listener is up; until then it is remembered. */
    apply(config: TailnetShareConfig | null): Promise<void> {
      desired = config;
      follow(config);
      return reconcile();
    },
    start(env: NodeJS.ProcessEnv = {}): Promise<void> {
      started = true;
      const fromEnv = desired ?? tailnetShareFromEnv(env);
      return (fromEnv ? share.apply(fromEnv) : reconcile()).then(announce);
    },
    /** The origin a pairing link uses: the served HTTPS one, or this listener's while it listens somewhere. */
    origin(): string | null {
      if (!desired) return null;
      if ("served" in desired) return desired.served;
      return listening().length ? tailnetOrigin(desired.name, options.port()) : null;
    },
    state(): TailnetShareState {
      return { origin: share.origin(), listening: listening(), error: desired && "served" in desired ? null : error };
    },
    /** The desktop app's private message; anything else is not ours. Replies with the state once it is applied. */
    receive(message: unknown, reply: (answer: object) => void): boolean {
      if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== "openmausbot:tailnet-share") return false;
      tellParent = reply;
      const config = readTailnetShare((message as { share?: unknown }).share);
      void share.apply(config).then(() => {
        toldParent = JSON.stringify(share.state());
        reply({ type: "openmausbot:tailnet-share-state", ...share.state() });
      });
      return true;
    },
    async close(): Promise<void> {
      started = false;
      follow(null);
      await applying;
      const open = [...listeners.values()];
      listeners = new Map();
      covered = [];
      allowed = new Set();
      loggedError = null;
      await Promise.all(open.map(close));
    },
  };
  return share;
}
