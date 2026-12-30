import { rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";

import { isLoopbackHost, isPrivateHost } from "../shared/private-host.ts";
import type { WebhookIngressStatus, WebhookReach } from "../shared/webhooks.ts";
import { parseJson, type JsonValue } from "./schema.ts";
import type { WebhookManager } from "./webhooks.ts";
import { IDLE_HTTP_SERVER } from "./due-timer.ts";

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
const statusErrorSchema = z.object({ status: z.number().int().optional() });
const serverAddressSchema = z.object({ port: z.number().int().min(1).max(65_535) });

export interface WebhookIngress {
  server: Server;
  /** Handles one request with the receiver's error boundary; another public edge may forward here. */
  handle: (req: IncomingMessage, res: ServerResponse) => void;
  /** The same receiver on a Unix socket (OMB_WEBHOOK_SOCKET), for a proxy in another container: the compose files' Caddy. */
  socketServer?: Server;
  host: string;
  port: number;
  baseUrl: string;
  /** The receiver's own address, for a service the public edge does not forward. */
  localBaseUrl: string;
}

export function json(res: ServerResponse, status: number, body: JsonValue): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

/** The body's text, for a receiver that does not check a signature over its bytes. */
export async function readRawBody(req: IncomingMessage, maxBytes = MAX_WEBHOOK_BODY_BYTES): Promise<string> {
  return (await readRawBytes(req, maxBytes)).toString("utf8");
}

/** The body's original bytes, which a signature is checked over. */
export async function readRawBytes(req: IncomingMessage, maxBytes = MAX_WEBHOOK_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        throw Object.assign(new Error("Webhook body is too large"), { status: 413 });
      }
      chunks.push(buffer);
    }
  } catch (error) {
    const parsed = statusErrorSchema.safeParse(error);
    if (parsed.success && parsed.data.status === 413) throw error;
    throw Object.assign(new Error("Could not read webhook body"), { status: 400 });
  }
  return Buffer.concat(chunks, bytes);
}

function parsePayload(raw: string, contentType: string): JsonValue {
  if (!raw) return {};
  if (contentType.includes("application/json") || contentType.includes("+json")) {
    try {
      return parseJson(raw);
    } catch {
      throw Object.assign(new Error("Invalid JSON webhook body"), { status: 400 });
    }
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return raw;
}

export function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function bearerSecret(req: IncomingMessage): string {
  const authorization = header(req, "authorization") ?? "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || header(req, "x-openmaus-secret")?.trim() || "";
}

function deliveryId(req: IncomingMessage): string | undefined {
  return (
    header(req, "idempotency-key") ??
    header(req, "x-webhook-id") ??
    header(req, "x-github-delivery") ??
    header(req, "webhook-id")
  )?.trim() || undefined;
}

function eventName(req: IncomingMessage): string | undefined {
  return (
    header(req, "x-github-event") ??
    header(req, "x-webhook-event") ??
    header(req, "x-event-type") ??
    header(req, "ce-type")
  )?.trim() || undefined;
}

/** Another public door on this receiver (a bot's API): true when it answered the request. */
export type IngressDoor = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;

export function createWebhookIngressHandler(manager: WebhookManager, claimRequest?: () => () => void, door?: IngressDoor) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return json(res, 400, { error: "Invalid request URL" });
    }
    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, { app: "openmausbot-webhooks", ready: true });
    }
    if (door && await door(req, res, url)) return;
    const match = url.pathname.match(/^\/hooks\/(wh_[A-Za-z0-9_-]+)(?:\/([^/]+))?$/);
    if (!match) return json(res, 404, { error: "Unknown webhook endpoint" });
    if (req.method !== "POST") return json(res, 405, { error: "Webhooks accept POST requests" });

    const github = match[2] === "github";
    const metadata = {
      contentType: header(req, "content-type"),
      eventName: github ? header(req, "x-github-event")?.trim() : eventName(req),
      deliveryId: github ? header(req, "x-github-delivery")?.trim() : deliveryId(req),
    };
    let authenticated = false;
    let release: (() => void) | undefined;
    try {
      let secret = "";
      let raw: Buffer | undefined;
      let secretUnavailable = false;
      if (github) {
        const signature = header(req, "x-hub-signature-256");
        if (metadata.deliveryId && metadata.eventName && signature && /^sha256=[a-f0-9]{64}$/.test(signature)) {
          raw = await readRawBytes(req);
          const verified = manager.githubSecret(match[1], signature, raw);
          if (verified && "secret" in verified) secret = verified.secret;
          secretUnavailable = Boolean(verified && "unavailable" in verified);
        }
      } else {
        try {
          secret = (match[2] ? decodeURIComponent(match[2]) : "") || bearerSecret(req);
        } catch {
        }
      }
      if (!manager.authorize(match[1], secret)) {
        if (!github || secretUnavailable) manager.recordUnauthorized(match[1], metadata, secretUnavailable);
        return json(res, 401, { error: "Invalid webhook URL or secret" });
      }
      authenticated = true;
      raw ??= await readRawBytes(req);
      const contentType = header(req, "content-type")?.split(";")[0]?.trim().toLowerCase() ?? "text/plain";
      const payload = parsePayload(raw.toString("utf8"), contentType);
      release = claimRequest?.();
      const result = await manager.receive(match[1], secret, {
        ...metadata,
        payload,
        contentType,
        userAgent: header(req, "user-agent"),
      });
      return json(res, 202, { accepted: true, ...result });
    } catch (error) {
      const parsedError = statusErrorSchema.safeParse(error);
      const status = parsedError.success ? parsedError.data.status ?? 500 : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (authenticated && (status === 400 || status === 413)) {
        manager.recordRejected(match[1], status, message, metadata);
      }
      return json(res, status, { error: message });
    } finally {
      release?.();
    }
  };
}

export function advertisedWebhookBase(raw: string): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(raw);
  } catch {
    parsed = undefined;
  }
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new Error(
      `webhook public base URL must be an absolute http(s) URL such as https://bots.example.com, got "${raw}"`,
    );
  }
  return raw.replace(/\/+$/, "");
}

export function webhookReach(baseUrl: string): WebhookReach {
  const { protocol, hostname } = new URL(baseUrl);
  if (isLoopbackHost(hostname)) return "computer";
  // Tailscale Funnel publishes a *.ts.net name on the internet, over https only.
  if (protocol === "https:" && /\.ts\.net\.?$/.test(hostname)) return "internet";
  return isPrivateHost(hostname) ? "network" : "internet";
}

export function webhookPublicUrlForEdge(options: { configured?: string; edge: boolean; publicUrl?: string }): string | undefined {
  if (options.configured?.trim()) return options.configured.trim();
  if (!options.edge || !options.publicUrl) return undefined;
  return advertisedWebhookBase(options.publicUrl);
}

export function isWebhookDeliveryPath(raw: string | undefined): boolean {
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw, "http://localhost");
  } catch {
    return false;
  }
  return /^\/hooks\/wh_[A-Za-z0-9_-]+(?:\/[^/]+)?$/u.test(url.pathname);
}

/** A public edge that already carries this server's app traffic, with hook posts routed only to the receiver. */
export function createTunnelRequestHandler(options: {
  webhook?: (req: IncomingMessage, res: ServerResponse) => void;
  app: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (options.webhook && req.method === "POST" && isWebhookDeliveryPath(req.url)) {
      options.webhook(req, res);
      return;
    }
    await options.app(req, res);
  };
}

/** Connections that can wait to be accepted: every open chat page comes back at once after a restart, and a Unix socket
 * refuses what its queue can't take, so the proxy answers 502. Linux lowers it to net.core.somaxconn, 4,096 by default. */
const BACKLOG = 4_096;

/** A TCP port on `host`, or a Unix socket's path when `host` is omitted. */
function listenOn(server: Server, where: number | string, host?: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    const listening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    if (typeof where === "number") server.listen(where, host, BACKLOG, listening);
    else server.listen(where, BACKLOG, listening);
  });
}

type WebhookIngressOptions = { host?: string; port: number; socketPath?: string; publicBaseUrl?: string; claimRequest?: () => () => void; door?: IngressDoor };

export async function startWebhookIngress(manager: WebhookManager, options: WebhookIngressOptions) {
  let webhookIngress: WebhookIngress | null = null;
  let webhookIngressError: string | null = null;
  try {
    webhookIngress = await listenWebhookIngress(manager, options);
    const advertised = options.publicBaseUrl ? ` (advertised as ${webhookIngress.baseUrl})` : "";
    console.log(`openmausbot webhook receiver on http://${webhookIngress.host}:${webhookIngress.port}${webhookIngress.socketServer ? ` and ${options.socketPath}` : ""}${advertised}`);
  } catch (error) {
    webhookIngressError = error instanceof Error ? error.message : String(error);
    console.error(`openmausbot webhook receiver unavailable: ${webhookIngressError}`);
  }

  const webhookIngressStatus = (): WebhookIngressStatus => {
    const baseUrl = webhookIngress?.baseUrl ?? `http://127.0.0.1:${options.port}`;
    return {
      available: Boolean(webhookIngress),
      baseUrl,
      reach: webhookReach(baseUrl),
      ...(webhookIngressError ? { error: webhookIngressError } : {}),
    };
  };
  return { webhookIngress, webhookIngressStatus };
}

export async function listenWebhookIngress(
  manager: WebhookManager,
  options: WebhookIngressOptions,
): Promise<WebhookIngress> {
  const host = options.host ?? "127.0.0.1";
  const advertised = options.publicBaseUrl === undefined ? undefined : advertisedWebhookBase(options.publicBaseUrl);
  const handle = createWebhookIngressHandler(manager, options.claimRequest, options.door);
  const receive = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      console.error("webhooks: receiver failed", error);
      if (res.headersSent) res.destroy();
      else json(res, 500, { error: "Webhook receiver failed" });
    });
  };
  const server = createServer(IDLE_HTTP_SERVER, receive);
  await listenOn(server, options.port, host);
  const address = serverAddressSchema.safeParse(server.address());
  if (!address.success) {
    server.close();
    throw new Error("Webhook receiver did not get a TCP address");
  }
  let socketServer: Server | undefined;
  if (options.socketPath) {
    // A socket left by a server that stopped without closing it would refuse the listen.
    if (process.platform !== "win32") rmSync(options.socketPath, { force: true });
    socketServer = createServer(IDLE_HTTP_SERVER, receive);
    try {
      await listenOn(socketServer, options.socketPath);
    } catch (error) {
      server.close();
      throw error;
    }
  }
  const local = `http://${host}:${address.data.port}`;
  return {
    server,
    handle: receive,
    ...(socketServer ? { socketServer } : {}),
    host,
    port: address.data.port,
    baseUrl: advertised ?? local,
    localBaseUrl: local,
  };
}

/** The base a door on this receiver advertises: the tunnel forwards hook deliveries only, so its doors stay on loopback. */
export function doorBaseUrl(ingress: WebhookIngress | null, servesTunnel: boolean): string | undefined {
  return servesTunnel ? ingress?.localBaseUrl : ingress?.baseUrl;
}

export function webhookCredential(baseUrl: string, endpointId: string, secret: string) {
  const endpointUrl = `${baseUrl.replace(/\/$/, "")}/hooks/${endpointId}`;
  return {
    endpointUrl,
    secret,
    url: `${endpointUrl}/${encodeURIComponent(secret)}`,
  };
}
