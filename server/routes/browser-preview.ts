// GET /api/bots/:botId/browser/preview: whether a dev server a conversation's work started can show in the bot's own
// browser here, the browser every device's browser view streams. That browser runs on the machine that runs the
// conversation's commands, so the server's own loopback address stays the same server and the same origin. On the
// person's own server whose commands run on their lent computer, a dev server there opens through that computer: `open=1`
// (the person pressed Open preview) opens that one port of it to the bots' browsers, and a check that finds it stopped
// closes it again.
import { connect } from "node:net";

import { devPreviewLink, type DevPreviewCheck, type DevPreviewUnavailable } from "../../shared/dev-preview.ts";
import type { Audience } from "../audience.ts";
import type { PreviewRoute } from "../device-links.ts";
import type { Refusal } from "../browser/egress/policy.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const PREVIEW = /^\/api\/bots\/([\w-]+)\/browser\/preview$/;
const PROBE_TIMEOUT_MS = 1_500;
const MAX_URL_CHARS = 2_048;

type Outcome = { state: "running" | "stopped" } | { state: "unavailable"; reason: DevPreviewUnavailable };

export interface BrowserPreviewRouteDeps {
  /** Whose browser of the bot this person's view shows; null when they may not see that conversation. */
  audience(auth: RequestAuth, threadId: string | null): Audience | null;
  /** Whether the bot's browser is on here; null for no such bot. */
  browserOn(botId: string): boolean | null;
  /** The name people know this computer by. */
  machine(): string;
  /** Why bots' commands here run in another network than their browser, or null when they share this one. */
  apart(): "sandbox" | "cloud" | null;
  /** Why the bot's browser would refuse this loopback destination, or null. */
  refusal(target: { host: string; port: number }, addresses: readonly string[]): Promise<Refusal | null>;
  /** Whether something accepts connections on this loopback address and port. */
  listening?(address: string, port: number): Promise<boolean>;
  /** This person's lent computer that runs this server's commands and opens the sites they serve there, or null. */
  lent?(auth: RequestAuth): PreviewRoute | null;
  /** The person opened a dev server that answers on that computer: the bots' browsers here may open that one port of its
   * loopback until it goes unused for a while. */
  lendPreview?(port: number, from: () => PreviewRoute | null): void;
  /** That dev server no longer answers there: the bots' browsers here may no longer open its port. */
  endPreview?(port: number): void;
}

/** The loopback addresses a dev server's host name reaches: `localhost` is both families. */
export function loopbackAddresses(hostname: string): string[] {
  if (hostname === "localhost") return ["127.0.0.1", "::1"];
  return [hostname.replace(/^\[|\]$/g, "")];
}

export function acceptsConnections(address: string, port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port });
    const done = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function unavailableReason(refusal: Refusal): DevPreviewUnavailable {
  return refusal === "omb" ? "omb-port" : "refused";
}

export function createBrowserPreviewRoutes(deps: BrowserPreviewRouteDeps): RouteHandler {
  const listening = deps.listening ?? acceptsConnections;
  return async ({ res, url, path, method, auth, json }) => {
    const botId = PREVIEW.exec(path)?.[1];
    if (!botId) return PASS;
    res.setHeader("cache-control", "no-store");
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    const raw = url.searchParams.get("url") ?? "";
    const link = raw.length <= MAX_URL_CHARS ? devPreviewLink(raw) : null;
    if (!link) return json(res, 400, { error: "Pass a loopback address with its port, as http://localhost:5173/." });
    if (!deps.audience(auth, url.searchParams.get("threadId"))) return json(res, 404, { error: "no such conversation" });
    const on = deps.browserOn(botId);
    if (on === null) return json(res, 404, { error: "no such bot" });
    const machine = deps.machine();
    const answer = (check: Outcome, where = machine) => json(res, 200, { ...check, url: link.url, machine: where } satisfies DevPreviewCheck);
    if (!on) return answer({ state: "unavailable", reason: "browser-off" });
    // A lent computer's commands run there whatever this server's sandbox does, and the bots' browsers reach it through
    // their gate, which runs beside them, so it is asked before "sandbox" is.
    const apart = deps.apart();
    const lent = apart === "cloud" ? null : deps.lent?.(auth) ?? null;
    if (apart && !lent) return answer({ state: "unavailable", reason: apart });
    const host = new URL(link.url).hostname;
    const addresses = loopbackAddresses(host);
    // Security: a port the bot's browser may not open reads as stopped before anything connects to it, so this route
    // never tells a viewer whether some other service listens on this machine.
    const refusal = await deps.refusal({ host: host.replace(/^\[|\]$/g, ""), port: link.port }, addresses);
    if (refusal === "this-computer" && lent) {
      const opened = await lent.open(link.port);
      if ("join" in opened) {
        opened.cancel();
        if (url.searchParams.get("open") === "1") deps.lendPreview?.(link.port, () => deps.lent?.(auth) ?? null);
        return answer({ state: "running" }, lent.machine || machine);
      }
      deps.endPreview?.(link.port);
    }
    if (apart) return answer({ state: "unavailable", reason: apart });
    if (refusal === "this-computer") return answer({ state: "stopped" });
    if (refusal) return answer({ state: "unavailable", reason: unavailableReason(refusal) });
    const open = await Promise.all(addresses.map((address) => listening(address, link.port)));
    return answer({ state: open.some(Boolean) ? "running" : "stopped" });
  };
}
