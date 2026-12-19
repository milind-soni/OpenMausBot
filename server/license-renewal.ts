// Core's side of automatic licence renewal. The enterprise layer does the asking (enterprise/server/renewal.ts: when, what is
// sent, what is taken); core decides where it may run, writes what it takes to license.key exactly as a pasted file would be,
// and owns the grace rule below. Started only by server/enterprise.ts, only where licence files are read (never a desktop, a
// Cloud home or a hosted workspace) and only when the layer exists and has it: with the enterprise folder deleted nothing of
// this runs. OMB_LICENSE_REFRESH=off turns it off; licences are then installed by hand, as before.
import { z } from "zod";

import { LICENSE_FILE, readLicenseFile, RENEWAL_FILE, writeLicenseFile } from "./license-source.ts";

/** What the layer's startLicenseRenewal takes and gives (enterprise/server/renewal.ts). */
export type StartRenewal = (options: {
  licence(): string | null;
  accept(key: string): Promise<boolean>;
  loadState(): Promise<string | null>;
  saveState(text: string): Promise<void>;
  log(line: string): void;
}) => { status(): unknown; stop(): void };

/** The layer's status, validated because it is external code; anything else reads as "never heard back". */
const statusSchema = z.object({
  lastAttemptAt: z.number().nullable(),
  lastResult: z.enum(["renewed", "current", "refused", "unreachable"]).nullable(),
  lastAnsweredAt: z.number().nullable(),
  failingSince: z.number().nullable(),
  detail: z.string().max(300).nullable(),
});
type RenewalStatus = z.infer<typeof statusSchema>;

const DAY_MS = 24 * 60 * 60_000;
/** A licence's own shorter grace applies only if the issuer was heard from within this long before its expiry, or since. */
export const RENEWAL_CONFIRM_DAYS = 3;

let running: ReturnType<StartRenewal> | null = null;
let off = false;

/** OMB_LICENSE_REFRESH=off (or 0, false): no automatic renewal on this server. */
export function renewalTurnedOff(env: NodeJS.ProcessEnv): boolean {
  return ["off", "0", "false"].includes((env.OMB_LICENSE_REFRESH ?? "").trim().toLowerCase());
}

export function startRenewal(options: { start: StartRenewal; dataDir: string; env: NodeJS.ProcessEnv; licence(): string | null; refresh(): Promise<unknown>; held(): string | null;
  log?(line: string): void }): void {
  stopRenewal();
  if (renewalTurnedOff(options.env)) {
    off = true;
    return;
  }
  const { dataDir } = options;
  running = options.start({
    licence: options.licence,
    // As a pasted file: license.key, replaced in one step, then the same re-read and the same "issued later wins" rule.
    accept: async (key) => {
      await writeLicenseFile(dataDir, key, LICENSE_FILE);
      await options.refresh();
      return options.held() === key;
    },
    loadState: async () => { const read = await readLicenseFile(dataDir, RENEWAL_FILE); return read.state === "present" ? read.key : null; },
    saveState: (text) => writeLicenseFile(dataDir, text, RENEWAL_FILE),
    log: options.log ?? ((line) => console.warn(line)),
  });
}

export function stopRenewal(): void {
  try { running?.stop(); } catch { /* the layer's to log */ }
  running = null;
  off = false;
}

function status(): RenewalStatus | null {
  if (!running) return null;
  try {
    const parsed = statusSchema.safeParse(running.status());
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

/**
 * Whether a licence expiring at `expiresAt` may use its own shorter `graceDays`: only where automatic renewal runs, the issuer
 * answered (renewed, nothing newer, or refused) no earlier than RENEWAL_CONFIRM_DAYS before that expiry, and it has not been
 * unreachable since before the expiry. Anywhere else (renewal off or not running here, never heard back, an outage on
 * either side that began before the expiry) the grace stays 14 days, so a paying customer is never cut off early because a
 * renewal could not arrive.
 */
export function graceDaysAllowed(expiresAt: number | null): boolean {
  const known = status();
  if (!known || expiresAt === null || known.lastAnsweredAt === null) return false;
  if (known.lastAnsweredAt < expiresAt - RENEWAL_CONFIRM_DAYS * DAY_MS) return false;
  return known.failingSince === null || known.failingSince >= expiresAt;
}

/** For /api/license while the licence in force carries `refresh`: when renewal last asked, and what came of it. */
export function licenseRenewalState(): { refreshedAt: string | null; refreshResult: "renewed" | "current" | "refused" | "unreachable" | "off" | null; refreshDetail: string | null } {
  const known = status();
  if (off || !known) return { refreshedAt: null, refreshResult: "off", refreshDetail: null };
  return { refreshedAt: known.lastAttemptAt === null ? null : new Date(known.lastAttemptAt).toISOString(), refreshResult: known.lastResult, refreshDetail: known.detail };
}
