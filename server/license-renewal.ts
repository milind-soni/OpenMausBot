// Core's side of automatic licence renewal: where it runs, what the layer (enterprise/server/renewal.ts) is handed, and when
// a licence's own shorter grace applies. A renewed licence is saved in license.last-good; license.key is never written.
import { createHash } from "node:crypto";
import { z } from "zod";

import { LAST_GOOD_FILE, readLicenseFile, RENEWAL_FILE, writeLicenseFile } from "./license-source.ts";

const DAY_MS = 24 * 60 * 60_000;
/** A clock this far ahead of the issuer's makes "after the expiry" unreliable: the long grace is kept. */
export const RENEWAL_CLOCK_AHEAD_MS = DAY_MS;
/** What the layer's startLicenseRenewal takes and gives (enterprise/server/renewal.ts). */
export type StartRenewal = (options: {
  licence(): string | null;
  accept(key: string, presented: string): Promise<boolean>;
  loadState(): Promise<string | null>;
  saveState(text: string): Promise<void>;
  log(line: string): void;
}) => { status(): unknown; stop(): void };

/** The layer's status, validated because it is external code; anything else reads as "never heard back". */
export const renewalStatusSchema = z.object({
  lastAttemptAt: z.number().nullable(),
  lastResult: z.enum(["renewed", "current", "refused", "unreachable"]).nullable(),
  lastAnsweredAt: z.number().nullable(),
  failingSince: z.number().nullable(),
  detail: z.string().max(300).nullable(),
  /** How far this server's clock was ahead of the issuer's at the last answer (ms); absent or null when unknown. */
  answeredFor: z.string().nullable().optional(),
  clockAheadMs: z.number().nullable().optional(),
});
type RenewalStatus = z.infer<typeof renewalStatusSchema>;

let activeKey: (() => string | null) | null = null;
let running: ReturnType<StartRenewal> | null = null;
let off = false;

/** OMB_LICENSE_REFRESH=off (or 0, false): no automatic renewal on this server. */
export function renewalTurnedOff(env: NodeJS.ProcessEnv): boolean {
  return ["off", "0", "false"].includes((env.OMB_LICENSE_REFRESH ?? "").trim().toLowerCase());
}

export function startRenewal(options: { start: StartRenewal; dataDir: string; env: NodeJS.ProcessEnv; licence(): string | null; refresh(renewal?: { key: string; presented: string }): Promise<unknown>; held(): string | null;
  log?(line: string): void }): void {
  stopRenewal();
  if (renewalTurnedOff(options.env)) {
    off = true;
    return;
  }
  const { dataDir } = options;
  activeKey = options.licence;
  running = options.start({
    licence: options.licence,
    accept: async (key, presented) => {
      if (activeKey !== options.licence || options.held() !== presented) return false;
      await options.refresh({ key, presented });
      const persisted = await readLicenseFile(dataDir, LAST_GOOD_FILE);
      return options.held() === key && persisted.state === "present" && persisted.key === key;
    },
    loadState: async () => { const read = await readLicenseFile(dataDir, RENEWAL_FILE); return read.state === "present" ? read.key : null; },
    saveState: (text) => writeLicenseFile(dataDir, text, RENEWAL_FILE),
    log: options.log ?? ((line) => console.warn(line)),
  });
}

export function stopRenewal(): void {
  try { running?.stop(); } catch { /* the layer's to log */ }
  activeKey = null;
  running = null;
  off = false;
}

function status(): RenewalStatus | null {
  if (!running) return null;
  try {
    const parsed = renewalStatusSchema.safeParse(running.status());
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

/**
 * Whether a licence expiring at `expiresAt` may use its own shorter `graceDays`: only where automatic renewal runs and the
 * issuer has answered (renewed, nothing newer, or refused) at or after that expiry, so the server knows there is no renewal
 * for it. Anywhere else (renewal off or not running here, not heard back since the expiry: an outage on either side, a server
 * that was switched off, the first moments after a restart) the grace stays 14 days, so a renewal that could not arrive does
 * not end it early. A non-payer gains at most one request interval (4 hours) after the expiry. Also
 * kept long: an answer time ahead of this clock, or this clock more than RENEWAL_CLOCK_AHEAD_MS ahead of the issuer's.
 */
export function graceDaysAllowed(expiresAt: number | null, now: number = Date.now()): boolean {
  const known = status();
  if (!known || expiresAt === null || known.lastAnsweredAt === null) return false;
  // An answer time in the future (this clock was set back since) or a clock well ahead of the issuer's: keep the long grace.
  const key = activeKey?.();
  if (!key || known.answeredFor !== createHash("sha256").update("renewal:").update(key).digest("hex")) return false;
  if (known.lastAnsweredAt > now || known.clockAheadMs == null || known.clockAheadMs > RENEWAL_CLOCK_AHEAD_MS) return false;
  return known.lastAnsweredAt >= expiresAt;
}

/** For /api/license while the licence in force carries `refresh`: when renewal last asked, and what came of it. */
export function licenseRenewalState(): { refreshedAt: string | null; refreshResult: "renewed" | "current" | "refused" | "unreachable" | "off" | null; refreshDetail: string | null } {
  const known = status();
  if (off || !known) return { refreshedAt: null, refreshResult: "off", refreshDetail: null };
  return { refreshedAt: known.lastAttemptAt === null ? null : new Date(known.lastAttemptAt).toISOString(), refreshResult: known.lastResult, refreshDetail: known.detail };
}
