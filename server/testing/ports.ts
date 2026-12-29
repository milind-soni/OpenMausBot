// Ports for suites that boot real servers: probe first, so two suites at once never lose an unchecked bind.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mcpOAuthRedirectUri } from "../mcp-oauth.ts";
import { forWorker } from "./worker-port.ts";

const isFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

/** Ports handed out lately by any suite on this computer, a file each. A probe frees its port at once, so two servers
 * booting at the same time (two fixtures under Promise.all, two agents running tests) could each be handed the same free
 * port, and one suite then talk to the other's server. A port handed out is held while its server boots. */
const HELD = join(tmpdir(), "omb-test-ports");
const HELD_MS = 60_000;

function hold(port: number): boolean {
  const file = join(HELD, String(port));
  try {
    mkdirSync(HELD, { recursive: true });
    const since = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (since !== undefined && Date.now() - since >= HELD_MS) letGo(port);
    writeFileSync(file, "", { flag: "wx" });
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "EEXIST";
  }
}

function letGo(port: number): void {
  try { rmSync(join(HELD, String(port)), { force: true }); } catch { /* it runs out by itself */ }
}

/** A base of this worker where every `base + offset` is free (the harness also opens a webhook receiver one above
 * itself). A probe, not a reservation: the ports are released before they are returned. A range too narrow to share is
 * one a suite keeps to itself. */
export async function freePortBlock(offsets: number[], from = 19_600, span = 3_000): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const picked = from + Math.floor(Math.random() * span);
    const base = span < 64 ? picked : forWorker(picked);
    const ports = offsets.map((offset) => base + offset);
    const mine = ports.filter(hold);
    // In a range where every port is held, one that is free will do.
    if ((mine.length === ports.length || attempt >= 20) && (await Promise.all(ports.map(isFree))).every(Boolean)) return base;
    mine.forEach(letGo);
  }
  throw new Error(`no free port block for offsets ${offsets.join(",")} in ${from}..${from + span}`);
}

/** The lowest port the OS hands out itself: Linux's ip_local_port_range, else IANA's dynamic range (macOS, Windows). */
function ephemeralFloor(): number {
  try {
    return Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]) || 49_152;
  } catch {
    return 49_152;
  }
}

/** A pre-registered sign-in app returns to one loopback port derived from the URL (mcpOAuthRedirectUri).
 * On Linux the top of 20000-39999 is the ephemeral range, held by client connections and TIME_WAIT, so
 * a query moves the derived port below it. */
export async function withFreeSignInPort(url: string): Promise<string> {
  const floor = ephemeralFloor();
  for (let attempt = 0; attempt < 200; attempt++) {
    const candidate = new URL(url);
    candidate.searchParams.set("app", String(attempt));
    const port = Number(new URL(mcpOAuthRedirectUri(candidate.toString())).port);
    if (port < floor && await isFree(port)) return candidate.toString();
  }
  throw new Error(`no free sign-in redirect port below ${floor} for ${url}`);
}
