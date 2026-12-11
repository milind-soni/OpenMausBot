// How other devices reach a server `openmausbot serve` started, and the lines that say so. A route is chosen by a flag
// (or the saved setup); the link always uses the first one in ROUTE_ORDER.
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

import { allowedServerOrigin, isLoopbackHost, isPrivateHost } from "../electron/server-address.mjs";
import { isPublicDomainAddress } from "./custom-domain.ts";
import { reachableAddresses, type ReachableAddresses } from "./lan-address.ts";

export type Route = "public-url" | "domain" | "tunnel" | "tailscale" | "lan";

const DESCRIPTOR = "/.well-known/openmausbot/environment";
// IP-literal DNS-over-HTTPS endpoints bypass the local resolver when it holds a stale NXDOMAIN.
const DOH_ENDPOINTS = ["https://1.1.1.1/dns-query", "https://8.8.8.8/resolve"] as const;
const MAX_DOH_ADDRESSES = 4;
const MAX_DESCRIPTOR_BYTES = 16 * 1024;
const FALLBACK_BUDGET_MS = 6_000;
const DOH_QUERY_TIMEOUT_MS = 2_000;
const PROBE_TIMEOUT_MS = 2_500;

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

export type ReachCheck = { ok: true; at: number; viaPublicDns?: true } | { ok: false; kind: "other-server" | "unreachable"; reason?: string };
export type DohProbeResult = { kind: "response"; status: number; body: unknown } | { kind: "error"; code?: string };
export interface ProbeAddressOptions { timeoutMs?: number; ca?: string; signal?: AbortSignal; }
export interface ReachCheckOptions {
  resolveDoh?: (hostname: string, signal?: AbortSignal) => Promise<string[]>;
  probeAddress?: (origin: URL, address: string, options?: ProbeAddressOptions) => Promise<DohProbeResult>;
  fallbackBudgetMs?: number;
}

/** Security invariant: DNS-over-HTTPS fallback never connects to loopback, private, link-local, or reserved IPs. */
export function isPublicIp(raw: string): boolean {
  return isPublicDomainAddress(raw.trim().replace(/^\[|\]$/g, ""));
}

function isPublicHostname(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return Boolean(host) && isIP(host) === 0 && !isPrivateHost(host) && !/(?:^|\.)internal$/.test(host);
}

function canUseDohFallback(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password && isPublicHostname(url.hostname);
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(Math.max(1, timeoutMs));
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

async function queryDohRecord(endpoint: string, name: string, type: "A" | "AAAA", fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) return [];
  const expectedType = type === "A" ? 1 : 28, expectedFamily = type === "A" ? 4 : 6;
  const response = await fetchImpl(`${endpoint}?name=${encodeURIComponent(name)}&type=${type}`, {
    headers: { accept: "application/dns-json" }, signal: combineSignals(DOH_QUERY_TIMEOUT_MS, signal), redirect: "error", cache: "no-store",
  });
  if (!response.ok) return [];
  const payload = await response.json().catch(() => null) as { Status?: unknown; Answer?: Array<{ type?: unknown; data?: unknown }> } | null;
  if (!payload || payload.Status !== 0 || !Array.isArray(payload.Answer)) return [];
  const ips: string[] = [];
  for (const answer of payload.Answer) {
    if (answer?.type !== expectedType || typeof answer.data !== "string") continue;
    const candidate = answer.data.trim();
    if (isIP(candidate) === expectedFamily && isPublicIp(candidate)) ips.push(candidate);
  }
  return ips;
}

/** Resolves a public hostname's A and AAAA records over DNS-over-HTTPS, returning deduplicated public IPs (IPv4 first). */
export async function resolvePublicDns(hostname: string, fetchImpl: typeof fetch = fetch, endpoints: readonly string[] = DOH_ENDPOINTS, signal?: AbortSignal): Promise<string[]> {
  if (!isPublicHostname(hostname) || signal?.aborted) return [];
  const name = hostname.trim().replace(/\.$/, "");
  for (const endpoint of endpoints) {
    if (signal?.aborted) return [];
    const [v4, v6] = await Promise.allSettled([queryDohRecord(endpoint, name, "A", fetchImpl, signal), queryDohRecord(endpoint, name, "AAAA", fetchImpl, signal)]);
    const unique = [...new Set([...(v4.status === "fulfilled" ? v4.value : []), ...(v6.status === "fulfilled" ? v6.value : [])])].slice(0, MAX_DOH_ADDRESSES);
    if (unique.length > 0) return unique;
  }
  return [];
}

function probeErrorCode(error: NodeJS.ErrnoException, signal: AbortSignal): string | undefined {
  return signal.aborted || error.name === "AbortError" || error.name === "TimeoutError" || error.code === "ABORT_ERR" ? "ETIMEDOUT" : error.code;
}

/** Fetches the public descriptor by connecting directly to `address` while keeping TLS SNI, certificate hostname verification, and Host bound to `origin`. */
export function probeOriginAtAddress(origin: URL, address: string, options?: ProbeAddressOptions): Promise<DohProbeResult> {
  const host = address.trim().replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family === 0) return Promise.resolve({ kind: "error", code: "EINVAL" });
  if (options?.signal?.aborted) return Promise.resolve({ kind: "error", code: "ETIMEDOUT" });
  const port = origin.port ? Number(origin.port) : 443;
  const path = `${origin.pathname.replace(/\/+$/, "")}${DESCRIPTOR}`;
  // RFC 6066 §3 forbids a trailing dot in TLS SNI host_name values.
  const servername = origin.hostname.replace(/\.$/, "");
  const signal = combineSignals(options?.timeoutMs ?? PROBE_TIMEOUT_MS, options?.signal);
  return new Promise((resolve) => {
    let settled = false;
    let activeRes: { destroy(): void } | null = null;
    const onAbort = () => { activeRes?.destroy(); req.destroy(); finish({ kind: "error", code: "ETIMEDOUT" }); };
    const finish = (result: DohProbeResult) => { if (settled) return; settled = true; signal.removeEventListener("abort", onAbort); resolve(result); };
    const req = httpsRequest({
      host, family, port, path, method: "GET", agent: false, servername, signal, rejectUnauthorized: true,
      headers: { host: origin.host, accept: "application/json", "cache-control": "no-store", connection: "close" },
      ...(options?.ca ? { ca: options.ca } : {}),
    }, (res) => {
      activeRes = res;
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) { res.destroy(); finish({ kind: "error", code: "redirected" }); return; }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > MAX_DESCRIPTOR_BYTES) { res.destroy(); finish({ kind: "error", code: "response too large" }); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        let body: unknown = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = null; }
        finish({ kind: "response", status, body });
      });
      res.on("error", (error: NodeJS.ErrnoException) => finish({ kind: "error", code: probeErrorCode(error, signal) }));
    });
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error: NodeJS.ErrnoException) => finish({ kind: "error", code: probeErrorCode(error, signal) }));
    req.end();
  });
}

function errorCode(error: unknown): string | undefined {
  const err = error as { cause?: { code?: string }; code?: string } | null;
  return err?.cause?.code ?? err?.code;
}

function reasonFromCode(code: string | undefined): string {
  return code === "ECONNREFUSED" ? "connection refused" : code === "ENOTFOUND" ? "no such name yet" : code ?? "no answer";
}

function evaluateDescriptor(localId: string, status: number, body: unknown, at: number, viaPublicDns?: true): ReachCheck {
  const remote = body && typeof body === "object" ? body as { environmentId?: unknown } : null;
  if (remote?.environmentId === localId) return viaPublicDns ? { ok: true, at, viaPublicDns } : { ok: true, at };
  return remote?.environmentId ? { ok: false, kind: "other-server" } : { ok: false, kind: "unreachable", reason: `HTTP ${status}` };
}

/** Whether `origin` answers with this server's own descriptor; never sends a code or a credential. */
export async function checkReach(port: number, origin: string, fetchImpl: typeof fetch = fetch, now = Date.now, options?: ReachCheckOptions): Promise<ReachCheck> {
  let localId: string;
  try {
    const local = await (await fetchImpl(`http://127.0.0.1:${port}${DESCRIPTOR}`, { signal: AbortSignal.timeout(3_000) })).json() as { environmentId?: unknown };
    if (typeof local.environmentId !== "string") return { ok: false, kind: "unreachable", reason: "this server didn't answer" };
    localId = local.environmentId;
  } catch (error) {
    return { ok: false, kind: "unreachable", reason: reasonFromCode(errorCode(error)) };
  }
  try {
    const response = await fetchImpl(`${origin}${DESCRIPTOR}`, { signal: AbortSignal.timeout(5_000), redirect: "error", cache: "no-store" });
    return evaluateDescriptor(localId, response.status, await response.json().catch(() => null), now());
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOTFOUND") return { ok: false, kind: "unreachable", reason: reasonFromCode(code) };
    let parsed: URL;
    try { parsed = new URL(origin); } catch { return { ok: false, kind: "unreachable", reason: "no such name yet" }; }
    if (!canUseDohFallback(parsed)) return { ok: false, kind: "unreachable", reason: "no such name yet" };
    const budgetMs = Math.max(1, options?.fallbackBudgetMs ?? FALLBACK_BUDGET_MS);
    const deadline = Date.now() + budgetMs;
    const fallbackSignal = AbortSignal.timeout(budgetMs);
    const resolveDoh = options?.resolveDoh ?? ((host, signal) => resolvePublicDns(host, fetchImpl, DOH_ENDPOINTS, signal));
    const probeAddress = options?.probeAddress ?? probeOriginAtAddress;
    const addresses = (await resolveDoh(parsed.hostname, fallbackSignal).catch(() => [])).filter(isPublicIp).slice(0, MAX_DOH_ADDRESSES);
    if (addresses.length === 0) return { ok: false, kind: "unreachable", reason: "no such name yet" };
    let lastCode: string | undefined;
    let lastResponseFailure: ReachCheck | undefined;
    for (const address of addresses) {
      const remainingMs = deadline - Date.now();
      if (fallbackSignal.aborted || remainingMs <= 0) { lastCode ??= "ETIMEDOUT"; break; }
      const probed = await probeAddress(parsed, address, { timeoutMs: Math.min(PROBE_TIMEOUT_MS, remainingMs), signal: fallbackSignal });
      if (probed.kind === "response") {
        const result = evaluateDescriptor(localId, probed.status, probed.body, now(), true);
        if (result.ok || result.kind === "other-server") return result;
        lastResponseFailure = result;
      } else {
        lastCode = probed.code;
      }
      if (fallbackSignal.aborted || Date.now() >= deadline) { lastCode ??= "ETIMEDOUT"; break; }
    }
    return lastResponseFailure ?? { ok: false, kind: "unreachable", reason: reasonFromCode(lastCode) };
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
  if (check.ok) {
    const details = [NOTE[route], check.viaPublicDns ? "via public DNS; local DNS cache still catching up" : ""].filter(Boolean).join(" · ");
    return [`Reach    ${origin}   ✓ answers as this server (${clock(check.at)})${details ? ` · ${details}` : ""}`];
  }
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
