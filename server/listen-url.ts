// The loopback origin this process is listening on, written so local clients (MCP, CLI) can find a
// desktop fallback port without probing and sending a bearer token to whoever answers.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { dataHome, defaultDataDir } from "./data-dir.ts";

export const LISTEN_URL_FILE = "listen-url.json";
const LISTEN_URL_LOCK = "listen-url.lock";

export type ListenUrlRecord = {
  url: string;
  pid: number;
  /** Server-held secret mirrored into the file so MCP can challenge /api/health before attaching a bearer. */
  proof: string;
};

let activeProof: string | undefined;
let publishEpoch = 0;
let publishInFlight: Promise<void> | null = null;

/** Where token-only MCP looks when OMB_DATA_DIR is unset (ignores a named environment's OMB_DATA_DIR). */
export function listenDiscoveryDir(): string {
  return join(dataHome(), ".openmausbot");
}

export function listenUrlPath(dataDir: string = defaultDataDir()): string {
  return join(dataDir, LISTEN_URL_FILE);
}

/** Same directory only when both exist and share device+inode. Fail toward "different" so the discovery mirror is kept. */
function sameDataDir(a: string, b: string): boolean {
  try {
    const left = statSync(a);
    const right = statSync(b);
    return left.isDirectory() && right.isDirectory() && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function readListenRecord(dataDir: string): ListenUrlRecord | null {
  let raw: string;
  try { raw = readFileSync(listenUrlPath(dataDir), "utf8"); } catch { return null; }
  let record: unknown;
  try { record = JSON.parse(raw); } catch { return null; }
  if (!record || typeof record !== "object") return null;
  const url = (record as { url?: unknown }).url;
  const pid = (record as { pid?: unknown }).pid;
  const proof = (record as { proof?: unknown }).proof;
  if (typeof url !== "string" || !url.trim()) return null;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof proof !== "string" || !/^[0-9a-f]{32,128}$/i.test(proof)) return null;
  return { url: url.trim(), pid, proof };
}

const DUMMY_PROOF = "0".repeat(64);

/** sha256(proof || nonce) for the unauthenticated health challenge. */
export function listenChallengeDigest(proof: string, nonce: string): string {
  return createHash("sha256").update(proof).update("\0").update(nonce).digest("hex");
}

/** Always 64 hex chars (dummy proof when unpublished/invalid) so callers can timingSafeEqual. */
export function listenChallengeResponse(nonce: string): string {
  const usable = typeof nonce === "string" && nonce.length >= 8 && nonce.length <= 128 && /^[0-9a-fA-F]+$/.test(nonce);
  return listenChallengeDigest(activeProof ?? DUMMY_PROOF, usable ? nonce : DUMMY_PROOF);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withExclusiveListenLock<T>(dataDir: string, fn: () => T): T {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, LISTEN_URL_LOCK);
  let fd: number | undefined;
  const deadline = Date.now() + 1_000;
  while (fd === undefined) {
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try { unlinkSync(path); } catch { /* already gone */ }
  }
}

export function writeListenUrl(
  url: string,
  dataDir: string = defaultDataDir(),
  pid: number = process.pid,
  proof: string = randomBytes(32).toString("hex"),
): string {
  mkdirSync(dataDir, { recursive: true });
  const record: ListenUrlRecord = { url, pid, proof };
  writeFileAtomic(listenUrlPath(dataDir), `${JSON.stringify(record)}\n`, { mode: 0o600, durable: false });
  return proof;
}

/** True only while the recorded pid is alive and its URL still answers as OpenMausBot (PID reuse alone is not enough). */
async function listenRecordHeld(record: ListenUrlRecord): Promise<boolean> {
  if (!pidAlive(record.pid)) return false;
  try {
    const origin = new URL(record.url).origin;
    const response = await fetch(`${origin}/api/health`, {
      signal: AbortSignal.timeout(500),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return false;
    const health = await response.json() as { app?: unknown };
    return health?.app === "openmausbot";
  } catch {
    return false;
  }
}

function sameListenRecord(a: ListenUrlRecord | null, b: ListenUrlRecord | null): boolean {
  return Boolean(a && b && a.pid === b.pid && a.url === b.url && a.proof === b.proof);
}

/** Write only when no other live OpenMausBot owns the record. Returns false when a held foreign owner kept it. */
async function claimListenUrl(url: string, dataDir: string, pid: number, proof: string, epoch: number): Promise<boolean> {
  if (epoch !== publishEpoch) return false;
  const existing = readListenRecord(dataDir);
  if (existing && existing.pid !== pid) {
    if (await listenRecordHeld(existing)) return false;
  }
  if (epoch !== publishEpoch) return false;
  const probed = existing;
  return withExclusiveListenLock(dataDir, () => {
    if (epoch !== publishEpoch) return false;
    const current = readListenRecord(dataDir);
    if (current && current.pid !== pid) {
      if (!sameListenRecord(current, probed)) return false;
    }
    writeListenUrl(url, dataDir, pid, proof);
    return true;
  });
}

/** Remove the record only while this pid still owns it (re-check inode so a replacement mid-cleanup is left alone). */
function clearOwnedListenUrl(dataDir: string, pid: number): void {
  const path = listenUrlPath(dataDir);
  let before;
  try { before = statSync(path); } catch { return; }
  const record = readListenRecord(dataDir);
  if (!record || record.pid !== pid) return;
  let after;
  try { after = statSync(path); } catch { return; }
  if (before.dev !== after.dev || before.ino !== after.ino) return;
  try { unlinkSync(path); } catch { /* already gone */ }
}

/** Also publish under the account data folder so token-only MCP finds a named-environment server. */
export async function publishListenUrl(url: string, dataDir: string = defaultDataDir(), pid: number = process.pid): Promise<void> {
  const epoch = ++publishEpoch;
  const proof = randomBytes(32).toString("hex");
  const run = (async () => {
    const discovery = listenDiscoveryDir();
    if (sameDataDir(dataDir, discovery)) {
      if (!await claimListenUrl(url, discovery, pid, proof, epoch)) {
        if (epoch === publishEpoch) {
          console.warn("openmausbot: listen-url discovery record is held by another live instance; token-only MCP may not find this server");
        }
        return;
      }
      if (epoch === publishEpoch) activeProof = proof;
      return;
    }
    if (epoch !== publishEpoch) return;
    writeListenUrl(url, dataDir, pid, proof);
    if (!await claimListenUrl(url, discovery, pid, proof, epoch)) {
      if (epoch === publishEpoch) {
        console.warn("openmausbot: listen-url discovery record is held by another live instance; token-only MCP may not find this server");
      }
      return;
    }
    if (epoch === publishEpoch) activeProof = proof;
  })();
  publishInFlight = run;
  try {
    await run;
  } finally {
    if (publishInFlight === run) publishInFlight = null;
  }
}

export function clearListenUrl(dataDir: string = defaultDataDir()): void {
  try { unlinkSync(listenUrlPath(dataDir)); } catch { /* already gone */ }
}

export async function unpublishListenUrl(dataDir: string = defaultDataDir(), pid: number = process.pid): Promise<void> {
  publishEpoch += 1;
  const pending = publishInFlight;
  if (pending) await pending.catch(() => undefined);
  activeProof = undefined;
  clearOwnedListenUrl(dataDir, pid);
  const discovery = listenDiscoveryDir();
  if (!sameDataDir(dataDir, discovery)) clearOwnedListenUrl(discovery, pid);
}

/** Full live listen record, or null when missing/stale/unreadable. */
export function readListenUrlRecord(
  dataDir: string = defaultDataDir(),
  alive: (pid: number) => boolean = pidAlive,
): ListenUrlRecord | null {
  const record = readListenRecord(dataDir);
  if (!record || !alive(record.pid)) return null;
  return record;
}

/** The URL recorded by a live OpenMausBot on this machine, or null when missing/stale/unreadable. */
export function readListenUrl(dataDir: string = defaultDataDir(), alive: (pid: number) => boolean = pidAlive): string | null {
  return readListenUrlRecord(dataDir, alive)?.url ?? null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
