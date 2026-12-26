// This computer on the home network while it is shared there: a listener on each address a link named, open only while
// that link is open or the device paired with it can still sign in, and only while this computer still has that address
// (on another network it answers nothing there).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { paceUploads } from "./body-deadline.ts";
import { IDLE_HTTP_SERVER } from "./due-timer.ts";
import { privateConnection, reachableAddresses } from "./lan-address.ts";
import { hostAllowed } from "./tailnet-listener.ts";

const FOLLOW_MS = 15_000;
const CLOSE_MS = 1_000;

type Handle = (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;

export interface LanShareState {
  /** Wanted open: a home-network link or device exists, and policy allows it. */
  on: boolean;
  /** The addresses it answers on now. */
  listening: string[];
  error: string | null;
}

export interface LanShareOptions {
  port(): number;
  handle: Handle;
  attach: (server: Server, handle: Handle) => void;
  /** The home network addresses links and devices were made for; none while nothing is shared there. */
  wanted: () => string[];
  /** The main listener's own address: one on 0.0.0.0 (OMB_LAN=1) already answers the home network. */
  primaryAddress?: () => ReturnType<Server["address"]>;
  addresses?: () => string[];
  log?: (line: string) => void;
}

/** The origins a home-network link may name, read afresh: a new Wi-Fi network or DHCP lease shows in the next one. */
export const lanOrigin = (address: string, port: number) => `http://${address}:${port}`;

export function createLanShare(options: LanShareOptions) {
  const log = options.log ?? (() => {});
  const addresses = options.addresses ?? (() => reachableAddresses().lan);
  let started = false;
  let listeners = new Map<string, Server>();
  let covered: string[] = [];
  let allowed: ReadonlySet<string> = new Set();
  let error: string | null = null;
  let loggedError: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let applying = Promise.resolve();
  const connections = new WeakMap<Server, Set<Socket>>();
  const listening = () => [...covered, ...listeners.keys()];

  // Security: a Host header names this listener's own address, so a page elsewhere can't rebind a name onto it.
  const guarded: Handle = async (req, res) => {
    if (!hostAllowed(req.headers.host, allowed)) {
      res.writeHead(421, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "misdirected: this listener answers only this computer's home network address" }));
      return;
    }
    return options.handle(req, res);
  };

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
    // Security: both ends on a network the person runs; nobody on the open internet is answered.
    server.on("connection", (socket) => {
      if (!privateConnection(socket.localAddress, socket.remoteAddress)) return void socket.destroy();
      held.add(socket);
      socket.once("close", () => held.delete(socket));
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port: options.port(), host: address }, () => {
        server.off("error", reject);
        server.on("error", (failure) => log(`home network: ${address} ${failure.message}`));
        resolve(server);
      });
    });
  }

  async function bind(asked: string[]): Promise<void> {
    const primary = options.primaryAddress?.();
    const wildcard = Boolean(primary && typeof primary === "object" && primary.port === options.port() && primary.address === "0.0.0.0");
    const here = asked.length ? addresses() : [];
    const wanted = asked.filter((address) => here.includes(address));
    const on = asked.length > 0;
    covered = wildcard ? wanted : [];
    for (const [address, server] of listeners) {
      if (wanted.includes(address) && !covered.includes(address)) continue;
      listeners.delete(address);
      await close(server);
    }
    const failures: string[] = [];
    for (const address of wanted) {
      if (listeners.has(address) || covered.includes(address)) continue;
      try {
        listeners.set(address, await open(address));
        log(`home network: listening on ${address}:${options.port()}`);
      } catch (failure) {
        failures.push(`${address}: ${(failure as NodeJS.ErrnoException).code ?? (failure as Error).message}`);
      }
    }
    allowed = new Set(listening().map((address) => `${address}:${options.port()}`));
    error = on && listening().length === 0
      ? failures.length ? `could not listen on the home network (${failures.join("; ")})` : "this computer isn't on that home network now"
      : failures.length ? `could not listen on ${failures.join("; ")}` : null;
    if (error && error !== loggedError) log(`home network: ${error}`);
    loggedError = error;
  }

  const share = {
    /** Opens or closes the door to match what is shared, and follows the addresses while it is open. */
    sync(): Promise<void> {
      applying = applying.then(() => (started ? bind(options.wanted()) : undefined)).catch((failure: Error) => log(`home network: ${failure.message}`));
      return applying;
    },
    start(): Promise<void> {
      started = true;
      timer ??= setInterval(() => void share.sync(), FOLLOW_MS);
      timer.unref?.();
      return share.sync();
    },
    state(): LanShareState {
      return { on: started && options.wanted().length > 0, listening: listening(), error };
    },
    async close(): Promise<void> {
      started = false;
      if (timer) clearInterval(timer);
      timer = null;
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

export type LanShare = ReturnType<typeof createLanShare>;
