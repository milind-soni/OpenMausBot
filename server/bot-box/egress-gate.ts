// The box's way to the internet: an HTTP proxy (CONNECT for TLS, absolute-URI for plain HTTP) on a unix socket that a
// loopback port inside the box is bridged to. Like the browser's SOCKS gate (server/browser/egress/gate.ts) it resolves
// names itself and connects only to public addresses, so a bot's shell reaches neither this server's loopback routes,
// the local network, the cloud metadata service nor Fly's private network, whatever name it uses.
// Security: a site a team's admin listed for a network connector (server/network-connectors.ts) goes down that connector
// before any name is resolved here, and never anywhere else: while the connector is away it is refused, not sent out to
// the internet, where the same name could be someone else's.
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { duplexPair, type Duplex } from "node:stream";

import type { LinkOpened, LinkStream } from "../device-links.ts";
import { connectChecked, resolveTarget, type ResolvedAddress } from "../browser/egress/gate.ts";
import { allowList, refusalFor, type EgressRules } from "../browser/egress/policy.ts";
import { guardedHandler } from "./broker-headers.ts";
import type { NetworkRoute } from "../network-route.ts";

export interface EgressGateOptions {
  socketPath: string;
  /** Why `target` is refused, or null; the default is the Cloud policy: public addresses only. */
  decide?(target: { host: string; port: number }, addresses: readonly ResolvedAddress[]): Promise<string | null>;
  /** Self-hosted servers: the owner's `browserEngine.egress.allow` entries; the default decide uses them in place of
   * the Cloud policy. A Cloud home passes none, so it keeps the public-internet-only policy whatever its config says. */
  allow?: () => readonly string[] | undefined;
  /** The server's own listening ports, which the allow list never opens (the default decide with an allow list). */
  ownPorts?: Pick<ReadonlySet<number>, "has">;
  resolve?(host: string): Promise<ResolvedAddress[]>;
  onRefusal?(target: { host: string; port: number }, reason: string): void;
  /** How long a CONNECT waits for the destination to answer before a 502. */
  connectTimeoutMs?: number;
  /** The team's own network, for the sites its admins listed; null for every other site. */
  upstream?(target: { host: string; port: number }): NetworkRoute | null;
}

const CONNECT_TIMEOUT_MS = 20_000;

export interface BoxEgressGate {
  socketPath: string;
  refused: number;
  close(): Promise<void>;
}

/** The box's rules: nothing on this machine, nothing private, nothing reserved; only the public internet. */
export const BOX_EGRESS_RULES: EgressRules = {
  host: "cloud",
  ownPort: () => true,
  botPort: async () => false,
  localNetwork: false,
  allowed: () => false,
};

export const boxRefusal = (target: { host: string; port: number }, addresses: readonly ResolvedAddress[]) => refusalFor(target, addresses, BOX_EGRESS_RULES);

/** On a self-hosted server the owner's `browserEngine.egress.allow` (the same list the browser gate honours) opens
 * private destinations to a boxed bot's shell too: every address a destination resolves to must be listed, and
 * OpenMausBot's own ports, the metadata service and link-local addresses stay closed. */
export function boxAllowDecide(allow: readonly string[], ownPorts: Pick<ReadonlySet<number>, "has">) {
  const rules: EgressRules = {
    host: "server",
    ownPort: (port) => ownPorts.has(port),
    botPort: async () => false,
    localNetwork: false,
    allowed: allowList(allow),
  };
  return (target: { host: string; port: number }, addresses: readonly ResolvedAddress[]) => refusalFor(target, addresses, rules);
}

const HOP_BY_HOP = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade"]);

/** Why a listed site was not reached through its connector, as the answer's status and one line. */
function unreached(name: string, opened: Exclude<LinkOpened, LinkStream>): [number, string] {
  if ("refused" in opened) return [403, `The "${name}" network connector doesn't allow this site in its own list.`];
  if ("failed" in opened) return [502, `The "${name}" network connector could not connect to this site inside its network (${opened.failed}).`];
  return [503, `The "${name}" network connector is offline, so this site inside the team's network can't be reached now.`];
}

function parseConnectTarget(raw: string | undefined): { host: string; port: number } | null {
  if (!raw) return null;
  const match = /^\[([^\]]+)\]:(\d{1,5})$/.exec(raw) ?? /^([^:]+):(\d{1,5})$/.exec(raw);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65_535 || /[\s/?#@\\%]/.test(match[1]!)) return null;
  // The host as the plain-HTTP path reads it (a URL's): an address written another way (`10.1.010.3`, `0x0a.1.2.3`, a
  // trailing dot) is the address a resolver would reach, so it is routed and checked as that address, not as typed.
  try {
    return { host: new URL(`http://${match[1]!.includes(":") ? `[${match[1]}]` : match[1]}/`).hostname.replace(/^\[|\]$/g, ""), port };
  } catch {
    return null;
  }
}

export function openBoxEgressGate(options: EgressGateOptions): Promise<BoxEgressGate> {
  const decide: NonNullable<EgressGateOptions["decide"]> = options.decide ?? (async (target, addresses) => {
    const allow = options.allow?.();
    if (!allow?.length || !options.ownPorts) return boxRefusal(target, addresses);
    return boxAllowDecide(allow, options.ownPorts)(target, addresses);
  });
  const resolve = options.resolve ?? resolveTarget;
  const sockets = new Set<Socket | Duplex | ClientRequest>();
  const track = <T extends Socket | Duplex | ClientRequest>(socket: T): T => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    return socket;
  };
  const gate = { socketPath: options.socketPath, refused: 0 } as BoxEgressGate;
  const refuse = (target: { host: string; port: number }, reason: string) => {
    gate.refused += 1;
    options.onRefusal?.(target, reason);
  };
  const check = async (target: { host: string; port: number }): Promise<{ addresses: ResolvedAddress[] } | { refused: string } | { unresolved: true }> => {
    const addresses = await resolve(target.host);
    if (!addresses.length) return { unresolved: true };
    const refusal = await decide(target, addresses).catch(() => "error");
    if (refusal !== null) { refuse(target, refusal); return { refused: refusal }; }
    return { addresses };
  };
  const server: Server = createServer(guardedHandler("box network gate", async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "");
      if (url.protocol !== "http:") throw new Error();
    } catch {
      res.writeHead(400, { "content-type": "text/plain" }).end("The box's network gate takes absolute http:// URLs or CONNECT.\n");
      return;
    }
    const target = { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 80) };
    const through = options.upstream?.(target) ?? null;
    if (through) {
      const opened = await through.open(target).catch((): LinkOpened => ({ gone: true }));
      if (req.socket.destroyed) { if ("join" in opened) opened.cancel(); return; }
      if (!("join" in opened)) { const [status, line] = unreached(through.name, opened); res.writeHead(status, { "content-type": "text/plain" }).end(`${line}\n`); return; }
      const [mine, theirs] = duplexPair();
      // A destroyed side only ends the other, so a client that left would keep the connector's stream open.
      mine.once("close", () => theirs.destroy());
      theirs.once("close", () => { if (!theirs.writableFinished) mine.destroy(new Error("the connector closed the stream")); });
      opened.join(theirs);
      const headers: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(req.headers)) if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
      // No `agent: false`: with it Node makes an agent of its own, which ignores createConnection and dials the host itself.
      const upstream = track(httpRequest({ host: target.host, port: target.port, method: req.method, path: `${url.pathname}${url.search}`, headers, createConnection: () => mine }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.on("error", () => res.destroy());
        answer.pipe(res);
      }));
      res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end("The connection failed.\n"); else res.destroy(); });
      req.pipe(upstream);
      return;
    }
    const verdict = await check(target);
    if (req.socket.destroyed) return;
    if ("refused" in verdict) { res.writeHead(403, { "content-type": "text/plain" }).end(`Blocked by the box's network gate: ${verdict.refused}.\n`); return; }
    if ("unresolved" in verdict) { res.writeHead(502, { "content-type": "text/plain" }).end("The name could not be resolved.\n"); return; }
    // Establish the checked socket before creating the HTTP request. Creating `http.request` first can let
    // Node write request headers as soon as the socket connects, before a listener-ownership recheck runs.
    let checkedSocket: Socket;
    try {
      checkedSocket = await connectChecked(target.port, verdict.addresses, track, req.socket, undefined, options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    } catch {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end("The connection failed.\n");
      return;
    }
    if (req.socket.destroyed) { checkedSocket.destroy(); return; }
    const refusal = options.ownPorts && !options.decide ? await decide(target, verdict.addresses).catch(() => "error" as const) : null;
    if (refusal !== null) {
      checkedSocket.destroy();
      refuse(target, refusal);
      res.writeHead(403, { "content-type": "text/plain" }).end("Blocked by the box's network gate: " + refusal + ".\n");
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
    headers.connection = "close";
    const upstream = track(httpRequest({
      host: target.host, port: target.port, method: req.method, path: `${url.pathname}${url.search}`, headers,
      createConnection: () => checkedSocket,
    }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.on("error", () => res.destroy());
      answer.pipe(res);
    }));
    res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end("The connection failed.\n"); else res.destroy(); });
    req.pipe(upstream);
  }));
  server.on("connection", track);
  server.on("connect", async (req: IncomingMessage, client: Duplex, head: Buffer) => {
    const target = parseConnectTarget(req.url);
    if (!target) { client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); return; }
    const through = options.upstream?.(target) ?? null;
    if (through) {
      const opened = await through.open(target).catch((): LinkOpened => ({ gone: true }));
      if (client.destroyed) { if ("join" in opened) opened.cancel(); return; }
      if (!("join" in opened)) {
        const [status, line] = unreached(through.name, opened);
        client.end(`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : status === 503 ? "Service Unavailable" : "Bad Gateway"}\r\nX-Omb-Network: ${encodeURIComponent(line)}\r\nConnection: close\r\n\r\n`);
        return;
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      opened.join(client, head.length ? [head] : []);
      return;
    }
    const verdict = await check(target);
    if (client.destroyed) return;
    if ("refused" in verdict) { client.end(`HTTP/1.1 403 Forbidden\r\nX-Omb-Blocked: ${verdict.refused}\r\nConnection: close\r\n\r\n`); return; }
    if ("unresolved" in verdict) { client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); return; }
    // Every checked address gets its own attempt, and one that never answers ends with a 502 the caller can retry.
    let upstream: Socket;
    try {
      upstream = await connectChecked(target.port, verdict.addresses, track, client, undefined, options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    } catch {
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      return;
    }
    // A listener can change ownership during staggered connection attempts. Check again before forwarding any bytes.
    if (options.ownPorts && !options.decide) {
      const reason = await decide(target, verdict.addresses).catch(() => "error");
      if (reason !== null) {
        upstream.destroy();
        refuse(target, reason);
        if (!client.destroyed) client.end(`HTTP/1.1 403 Forbidden\r\nX-Omb-Blocked: ${reason}\r\nConnection: close\r\n\r\n`);
        return;
      }
    }
    if (client.destroyed) { upstream.destroy(); return; }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(options.socketPath, () => {
      server.off("error", fail);
      server.on("error", () => {});
      gate.close = () => new Promise<void>((closed) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => closed());
      });
      done(gate);
    });
  });
}
