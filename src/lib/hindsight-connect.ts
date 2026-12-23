// "Connect with Hindsight" as the page sees it: four requests to this computer's own server. The page never calls Hindsight
// and never sees the callback; it opens Hindsight's connect page in the browser and later takes the checked key once.
import { openExternalLink } from "@/lib/app-links";
import { api } from "@/state/api";
import type { ConfigStatus } from "@/state/store";

const LOCAL_HOSTS = ["127.0.0.1", "localhost"];
const CONNECT_PATH = "/connect/desktop";

export type HindsightConnectState =
  | { state: "idle" }
  | { state: "waiting" }
  | { state: "ready" }
  | { state: "failed"; reason: "rejected" | "unreachable" | "unexpected" | "invalid" | "expired" | "unavailable" };

/** Offered only on this computer's own page and only where the server offers it; a hosted Cloud, a self-hosted server and a
 * page reached from another device show the key field alone. */
export function hindsightConnectShown(
  config: Pick<ConfigStatus, "hindsight"> | null | undefined,
  page: Pick<Location, "hostname"> | undefined = typeof window === "undefined" ? undefined : window.location,
): boolean {
  return Boolean(page && config?.hindsight?.connect === true && LOCAL_HOSTS.includes(page.hostname));
}

/** Only Hindsight Cloud's own connect page is ever opened: anything else the server says is not. */
export function isHindsightConnectUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === "https:" && url.hostname === "ui.hindsight.ai" && url.port === "" && url.username === "" && url.password === ""
    && url.pathname === CONNECT_PATH && url.hash === "";
}

export async function startHindsightConnect(): Promise<void> {
  const answer = await api<{ url?: unknown }>("/api/hindsight/connect/start", { method: "POST" });
  if (!isHindsightConnectUrl(answer.url)) throw new Error("not the connect page");
  await openExternalLink(answer.url);
}

export const hindsightConnectState = (): Promise<HindsightConnectState> => api("/api/hindsight/connect/status");

export const cancelHindsightConnect = (): Promise<unknown> => api("/api/hindsight/connect/cancel", { method: "POST" });

/** The checked key, once. */
export async function claimHindsightKey(): Promise<string> {
  const answer = await api<{ key?: unknown }>("/api/hindsight/connect/claim", { method: "POST" });
  if (typeof answer.key !== "string" || !answer.key) throw new Error("no key");
  return answer.key;
}
