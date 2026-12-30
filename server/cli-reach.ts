// How other devices reach a server `openmausbot serve` started, and the lines that say so. A route is chosen by a flag
// (or the saved setup); the link always uses the first one in ROUTE_ORDER.
import { allowedServerOrigin, isLoopbackHost } from "../electron/server-address.mjs";
import type { CommandWriter } from "./cli-invocation.ts";
import { readBoundedJson } from "./drivers/openai-chat-fetch.ts";
import { reachableAddresses, type ReachableAddresses } from "./lan-address.ts";

export type Route = "public-url" | "domain" | "tunnel" | "tailscale" | "lan";

const DESCRIPTOR = "/.well-known/openmausbot/environment";
const MAX_DESCRIPTOR_BYTES = 64 * 1024;

/** A descriptor is a few hundred bytes: a failed answer, one that announces more, or one that is no JSON reads as null. */
async function descriptorOf(response: Response): Promise<{ environmentId?: unknown } | null> {
  if (!response.ok || Number(response.headers.get("content-length")) > MAX_DESCRIPTOR_BYTES) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  return await readBoundedJson(response, MAX_DESCRIPTOR_BYTES).catch(() => null) as { environmentId?: unknown } | null;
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
    const local = await descriptorOf(await fetchImpl(`http://127.0.0.1:${port}${DESCRIPTOR}`, { signal: AbortSignal.timeout(3_000) }));
    if (typeof local?.environmentId !== "string") return { ok: false, kind: "unreachable", reason: "this server didn't answer" };
    const response = await fetchImpl(`${origin}${DESCRIPTOR}`, { signal: AbortSignal.timeout(5_000), redirect: "error", cache: "no-store" });
    const remote = await descriptorOf(response);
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
export function reachLines(route: Route, origin: string, port: number, command: CommandWriter, check?: ReachCheck): string[] {
  const lines = reachProblemLines(route, origin, port, command, check);
  return check && !check.ok && check.kind === "unreachable" && check.reason === "no such name yet" ? [...lines, NO_NAME_HINT] : lines;
}

function reachProblemLines(route: Route, origin: string, port: number, command: CommandWriter, check?: ReachCheck): string[] {
  if (!check) return [`Reach    ${origin}   ${NOTE[route]}`.trimEnd()];
  if (check.ok) return [`Reach    ${origin}   ✓ answers as this server (${clock(check.at)})${NOTE[route] ? ` · ${NOTE[route]}` : ""}`];
  if (check.kind === "other-server") return [`Reach    ✗ ${origin} answers as a different server.`, `           Check your tunnel or proxy points at this machine's port ${port}.`];
  if (route === "domain") return [`Reach    … ${origin} doesn't answer yet (${check.reason ?? "no answer"}).`, "           Check the domain's DNS points at this machine and ports 80 and 443 are open; the certificate follows."];
  return [`Reach    ✗ ${origin} doesn't reach this server (${check.reason ?? "no answer"}).`, `           Point your tunnel or proxy at http://127.0.0.1:${port} (on another machine: add --lan and use this machine's address), then run: ${command("account status")}`];
}

/** `serve` with no way in: nothing to pair from elsewhere yet, so no code; the ways in, as commands that paste. */
export function noRouteLines(port: number, command: CommandWriter, takesPairCommand: boolean): string[] {
  const ways: Array<[command: string, note: string]> = [
    [command("serve --public-url https://…"), "you already have HTTPS in front (cloudflared, Caddy)"],
    [command("serve --domain maus.example.com"), "we get the certificate (ports 80, 443)"],
    [command("serve --tailscale"), "your tailnet (needs Tailscale)"],
    [command("serve --lan"), "this network only, not encrypted"],
    [command("serve --tunnel"), `a free MausBot web address; sign in first: ${command("account login")}`],
  ];
  const widest = Math.max(...ways.map(([way]) => way.length));
  return [
    `Listening on 127.0.0.1:${port}, reachable from this machine only.`,
    "",
    "Pick a way in and run again:",
    ...ways.map(([way, note]) => `  ${way.padEnd(widest)}  ${note}`),
    ...(takesPairCommand ? ["", "Only for a browser on this machine? Leave this running, and in a second terminal make its sign-in link:", `  ${command("pair")}`] : []),
  ];
}

/** Where a browser on the same machine opens a code's link: the configured loopback address (Docker's published port),
 * or this server's own port. */
export function localLinkBase(publicUrl: string | null, port: number, env: NodeJS.ProcessEnv = process.env): { base: string; place: "machine" | "docker" } {
  const docker = Boolean(env.OMB_CLI_PREFIX?.includes("docker"));
  if (publicUrl && isLoopbackHost(new URL(publicUrl).hostname)) return { base: publicUrl, place: docker ? "docker" : "machine" };
  return { base: `http://127.0.0.1:${port}`, place: "machine" };
}
