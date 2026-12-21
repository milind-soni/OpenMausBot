// "Connect with Hindsight": the browser connect page of Hindsight Cloud hands a new API key back to this computer. The page
// is opened with a free loopback port and a random state; after the person approves, Hindsight's page sends the browser to
// `http://127.0.0.1:<port>/callback?state=…&key=…`. The key is checked with Hindsight before it is kept, and is kept in
// memory only until Settings takes it once and saves it the way a pasted key is saved.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname as machineName } from "node:os";

import { checkHindsightKey, type HindsightKeyCheck } from "./hindsight.ts";

export const HINDSIGHT_CONNECT_PAGE = "https://ui.hindsight.ai/connect/desktop";
export const HINDSIGHT_CONNECT_SOURCE = "mausbot";
export const HINDSIGHT_CONNECT_CALLBACK = "/callback";
export const HINDSIGHT_CONNECT_LIFETIME_MS = 10 * 60_000;
const KEY_MAX_CHARS = 512;

export type HindsightConnectFailure = "rejected" | "unreachable" | "unexpected" | "invalid" | "expired" | "unavailable";
export type HindsightConnectStatus =
  | { state: "idle" }
  | { state: "waiting" }
  | { state: "ready" }
  | { state: "failed"; reason: HindsightConnectFailure };

/** The computer's name as Hindsight lists the key it makes ("MausBot (<host>)"): short, with nothing but name characters. */
export function connectHostName(name: string = machineName()): string {
  return name.replace(/\.local$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

const sameText = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** A small fixed page: no script, no link, nothing from the request, and never the key. */
function page(title: string, text: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>`
    + `<style>body{font:16px/1.5 system-ui,sans-serif;margin:15vh auto;max-width:28rem;padding:0 1.5rem;color:#1a1a1a;background:#fff}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#555}@media(prefers-color-scheme:dark){body{color:#eee;background:#151515}p{color:#aaa}}</style>`
    + `</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body></html>`;
}

const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" };

function reply(res: ServerResponse, status: number, title: string, text: string): void {
  res.writeHead(status, { ...HEADERS, "content-type": "text/html; charset=utf-8", connection: "close", ...(status === 405 ? { allow: "GET" } : {}) });
  res.end(page(title, text));
}

export interface HindsightConnectOptions {
  /** Checks a key with Hindsight before it is kept. */
  check?: (key: string) => Promise<HindsightKeyCheck>;
  hostname?: () => string;
  lifetimeMs?: number;
}

/** One connect attempt at a time. Starting again, cancelling, or the time running out closes the listener and forgets the state. */
export class HindsightConnect {
  private flow: { server: Server; state: string; timer: NodeJS.Timeout; handled: boolean } | null = null;
  private outcome: HindsightConnectStatus = { state: "idle" };
  private key: string | null = null;
  /** Counts attempts started and cancelled: a start still opening its listener when this moves on has been superseded. */
  private attempts = 0;
  private readonly check: (key: string) => Promise<HindsightKeyCheck>;
  private readonly hostname: () => string;
  private readonly lifetimeMs: number;

  constructor(options: HindsightConnectOptions = {}) {
    this.check = options.check ?? ((key) => checkHindsightKey(key));
    this.hostname = options.hostname ?? connectHostName;
    this.lifetimeMs = options.lifetimeMs ?? HINDSIGHT_CONNECT_LIFETIME_MS;
  }

  status(): HindsightConnectStatus {
    return this.outcome;
  }

  /** Listens on this computer only, on a port the system picks, and returns the Hindsight page to open in the browser. */
  async start(): Promise<{ url: string }> {
    this.reset();
    const attempt = this.attempts;
    const state = randomBytes(24).toString("base64url");
    const server = createServer((req, res) => void this.answer(req, res));
    server.on("clientError", (_error, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (attempt !== this.attempts) {
      // Another start or a cancel came in while this listener was opening: it must not outlive its attempt.
      server.close();
      server.closeAllConnections();
      throw new Error("Connecting with Hindsight was restarted or cancelled.");
    }
    const timer = setTimeout(() => this.expire(server), this.lifetimeMs);
    timer.unref();
    this.flow = { server, state, timer, handled: false };
    this.outcome = { state: "waiting" };
    const { port } = server.address() as AddressInfo;
    const url = new URL(HINDSIGHT_CONNECT_PAGE);
    url.searchParams.set("port", String(port));
    url.searchParams.set("state", state);
    url.searchParams.set("source", HINDSIGHT_CONNECT_SOURCE);
    const host = this.hostname();
    if (host) url.searchParams.set("host", host);
    return { url: url.href };
  }

  cancel(): void {
    this.reset();
  }

  /** The verified key, once: after this it is gone. */
  claim(): string | null {
    const key = this.key;
    this.key = null;
    if (key) this.outcome = { state: "idle" };
    return key;
  }

  private reset(): void {
    this.attempts += 1;
    this.closeFlow();
    this.key = null;
    this.outcome = { state: "idle" };
  }

  /** `answering`: the request being answered keeps its connection until its reply is sent; so does one whose key is still being checked. */
  private closeFlow(answering = false): void {
    const flow = this.flow;
    this.flow = null;
    if (!flow) return;
    clearTimeout(flow.timer);
    flow.server.close();
    if (!answering && !flow.handled) flow.server.closeAllConnections();
  }

  private expire(server: Server): void {
    if (this.flow?.server !== server) return;
    this.closeFlow();
    this.key = null;
    this.outcome = { state: "failed", reason: "expired" };
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const flow = this.flow;
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      return reply(res, 400, "Link not valid", "This link is not valid. Return to MausBot and start again.");
    }
    if (url.pathname !== HINDSIGHT_CONNECT_CALLBACK) return reply(res, 404, "Not found", "Nothing is here.");
    if (req.method !== "GET") return reply(res, 405, "Link not valid", "This link is not valid. Return to MausBot and start again.");
    // A request that does not carry this attempt's state changes nothing: it cannot end or fail the attempt.
    const given = url.searchParams.get("state") ?? "";
    if (!flow || flow.handled || !sameText(given, flow.state)) {
      return reply(res, 400, "Link not valid", "This link is not valid or has already been used. Return to MausBot and start again.");
    }
    const key = (url.searchParams.get("key") ?? "").trim();
    if (!key || key.length > KEY_MAX_CHARS || /\s/.test(key)) return reply(res, 400, "No key received", "Hindsight did not send a key. Return to MausBot and try again.");
    flow.handled = true;
    const verdict = await this.check(key).catch((): HindsightKeyCheck => ({ ok: false, reason: "unexpected", message: "check failed" }));
    if (this.flow !== flow) return reply(res, 410, "Connection ended", "This connection was cancelled or timed out. Return to MausBot and start again.");
    this.closeFlow(true);
    if (verdict.ok) {
      this.key = key;
      this.outcome = { state: "ready" };
      return reply(res, 200, "Connected to Hindsight", "You can close this tab and return to MausBot.");
    }
    this.outcome = { state: "failed", reason: verdict.reason };
    reply(res, 400, "Hindsight did not accept the key", "Return to MausBot and try again, or paste a key.");
  }
}
