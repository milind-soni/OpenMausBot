// How other devices reach a server `openmausbot serve` started, and the lines that say so. A route is chosen by a flag
// (or the saved setup); the link always uses the first one in ROUTE_ORDER.
import { allowedServerOrigin, isLoopbackHost } from "../electron/server-address.mjs";
import { reachableAddresses, type ReachableAddresses } from "./lan-address.ts";

export type Route = "public-url" | "domain" | "tunnel" | "tailscale" | "lan";

const DESCRIPTOR = "/.well-known/openmausbot/environment";
const MAX_DESCRIPTOR_BYTES = 64 * 1024;

function cancelResponseBody(response: Response): void {
  void response.body?.cancel?.().catch(() => {});
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const lenHeader = response.headers?.get("content-length");
  const contentLength = lenHeader != null ? Number(lenHeader) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    cancelResponseBody(response);
    return null;
  }

  try {
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const buffer = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = new TextDecoder().decode(buffer).replace(/^\uFEFF/, "");
      return JSON.parse(text) as unknown;
    }

    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) return null;
    return JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  } catch {
    return null;
  }
}

/** `--public-url`: https anywhere, or http on a private network; never plain http on the open internet. */
export function publicUrlProblem(url: string): string | null {
  if (!/^https?:\/\//i.test(url)) return "--public-url must start with https:// (or http:// on your own network)";
  if (allowedServerOrigin(new URL(url).origin)) return null;
  return `--public-url ${url} is on the open internet, where plain http isn't encrypted: use its https:// address, or --lan for this network only`;
}

/** OMB_PUBLIC_URL set in the environment: the address a server behind the person's own proxy or tunnel prints. */
export function envPublicUrl(env: NodeJS.ProcessEnv, log: (line: string) => void): string | undefined {
  const raw = env.OMB_PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (!raw) return undefined;
  const problem = publicUrlProblem(raw);
  if (problem) log(`OMB_PUBLIC_URL is ignored: ${problem.replace(/^--public-url /, "")}`);
  return problem ? undefined : raw;
}

/** `--lan` on a machine with no private address: say so, and serve on loopback only. */
export function lanProblem(addresses: ReachableAddresses = reachableAddresses()): string | null {
  return addresses.lan.length ? null : "--lan: this machine has no private network address, so --lan would reach nobody. Use --public-url, --domain or --tailscale.";
}

export type ReachCheck = { ok: true; at: number } | { ok: false; kind: "other-server" | "unreachable"; reason?: string };

/** Whether `origin` answers with this server's own descriptor; never sends a code or a credential. */
export async function checkReach(port: number, origin: string, fetchImpl: typeof fetch = fetch, now = Date.now): Promise<ReachCheck> {
  try {
    const localResponse = await fetchImpl(`http://127.0.0.1:${port}${DESCRIPTOR}`, { signal: AbortSignal.timeout(3_000) });
    if (!localResponse.ok) {
      cancelResponseBody(localResponse);
      return { ok: false, kind: "unreachable", reason: "this server didn't answer" };
    }
    const local = await readBoundedJson(localResponse, MAX_DESCRIPTOR_BYTES) as { environmentId?: unknown } | null;
    if (typeof local?.environmentId !== "string") return { ok: false, kind: "unreachable", reason: "this server didn't answer" };

    const response = await fetchImpl(`${origin}${DESCRIPTOR}`, { signal: AbortSignal.timeout(5_000), redirect: "error", cache: "no-store" });
    if (!response.ok) {
      cancelResponseBody(response);
      return { ok: false, kind: "unreachable", reason: `HTTP ${response.status}` };
    }
    const remote = await readBoundedJson(response, MAX_DESCRIPTOR_BYTES) as { environmentId?: unknown } | null;
    if (remote?.environmentId === local.environmentId) return { ok: true, at: now() };
    return remote?.environmentId ? { ok: false, kind: "other-server" } : { ok: false, kind: "unreachable", reason: `HTTP ${response.status}` };
  } catch (error) {
    const code = (error as { cause?: { code?: string } })?.cause?.code;
    return { ok: false, kind: "unreachable", reason: code === "ECONNREFUSED" ? "connection refused" : code === "ENOTFOUND" ? "no such name yet" : code ?? "no answer" };
  }
}

/** Checks again for up to `budgetMs`: a tunnel, a certificate or a tailnet name can take a few seconds to answer. */
export async function waitForReach(port: number, origin: string, budgetMs = 15_000, check = checkReach, pause = (ms: number) => new Promise((done) => setTimeout(done, ms)), now = Date.now): Promise<ReachCheck> {
  const deadline = now() + budgetMs;
  let last: ReachCheck = { ok: false, kind: "unreachable" };
  do {
    last = await check(port, origin);
    if (last.ok || last.kind === "other-server") return last;
    await pause(1_000);
  } while (now() < deadline);
  return last;
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const NOTE: Record<Route, string> = {
  "public-url": "",
  domain: "",
  tunnel: "MausBot web address",
  tailscale: "your tailnet",
  lan: "this network only, not encrypted",
};

/** A name this machine's resolver can't find may only be cached as missing: a record made minutes ago can stay "no such name" here until the zone's negative TTL runs out, while other networks already answer. */
const NO_NAME_HINT = "           This server's DNS may have cached the name as missing from just before the record existed. If the address already opens from another device, wait a few minutes (up to the zone's negative TTL), then check again.";

/** The Reach line (and its fix, when the address doesn't answer as this server). `check` is absent for the LAN. */
export function reachLines(route: Route, origin: string, port: number, prefix: string, check?: ReachCheck): string[] {
  const lines = reachProblemLines(route, origin, port, prefix, check);
  return check && !check.ok && check.kind === "unreachable" && check.reason === "no such name yet" ? [...lines, NO_NAME_HINT] : lines;
}

function reachProblemLines(route: Route, origin: string, port: number, prefix: string, check?: ReachCheck): string[] {
  if (!check) return [`Reach    ${origin}   ${NOTE[route]}`.trimEnd()];
  if (check.ok) return [`Reach    ${origin}   ✓ answers as this server (${clock(check.at)})${NOTE[route] ? ` · ${NOTE[route]}` : ""}`];
  if (check.kind === "other-server") return [`Reach    ✗ ${origin} answers as a different server.`, `           Check your tunnel or proxy points at this machine's port ${port}.`];
  if (route === "domain") return [`Reach    … ${origin} doesn't answer yet (${check.reason ?? "no answer"}).`, "           Check the domain's DNS points at this machine and ports 80 and 443 are open; the certificate follows."];
  return [`Reach    ✗ ${origin} doesn't reach this server (${check.reason ?? "no answer"}).`, `           Point your tunnel or proxy at http://127.0.0.1:${port} (on another machine: add --lan and use this machine's address), then run: ${prefix} account status`];
}

/** `serve` with no way in: nothing to pair from elsewhere yet, so no code; the ways in, as commands that paste. */
export function noRouteLines(port: number, prefix: string): string[] {
  return [
    `Listening on 127.0.0.1:${port}, reachable from this machine only.`,
    "",
    "Pick a way in and run again:",
    `  ${prefix} serve --public-url https://…     you already have HTTPS in front (cloudflared, Caddy)`,
    `  ${prefix} serve --domain maus.example.com  we get the certificate (ports 80, 443)`,
    `  ${prefix} serve --tailscale                your tailnet (needs Tailscale)`,
    `  ${prefix} serve --lan                      this network only, not encrypted`,
    `  ${prefix} serve --tunnel                   a free MausBot web address; sign in first: ${prefix} login`,
    `Sign in from a browser on this machine with the link from: ${prefix} pair`,
  ];
}

/** Where a browser on the same machine opens a code's link: the configured loopback address (Docker's published port),
 * or this server's own port. */
export function localLinkBase(publicUrl: string | null, port: number, env: NodeJS.ProcessEnv = process.env): { base: string; place: "machine" | "docker" } {
  const docker = Boolean(env.OMB_CLI_PREFIX?.includes("docker"));
  if (publicUrl && isLoopbackHost(new URL(publicUrl).hostname)) return { base: publicUrl, place: docker ? "docker" : "machine" };
  return { base: `http://127.0.0.1:${port}`, place: "machine" };
}
