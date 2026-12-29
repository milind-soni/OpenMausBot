// What a session registry remembers after a session is gone: why each ended (by token digest, never a token), and which
// copies of MausBot were removed here. Security: a removal sticks. Redeeming a code never lifts it; only a fresh sign-in
// this place itself trusts does (SessionRegistry.openPairing with `restore`, or an account sign-in), so a copy removed
// here doesn't come back through a renewal nobody clicked.
import { createHash } from "node:crypto";
import { z } from "zod";
import { INSTALLATION_PATTERN, SESSION_END_REASONS, type SessionEndReason } from "../shared/session-end.ts";

/** How long, and how many, ended sessions are remembered by digest, so their credential's 401 can say why. */
export const ENDED_KEEP_MS = 30 * 24 * 3_600_000;
export const ENDED_MAX = 10_000;
/** At most this many removals are kept; the oldest goes first. */
export const REMOVALS_MAX = 10_000;
/** People an everyone-removal no longer applies to; past this many, the oldest goes and is blocked again. */
const EXCEPT_MAX = 100;

export const endedSchema = z.object({ tokenHash: z.string().length(64), reason: z.enum(SESSION_END_REASONS), at: z.number() });
/** `email`: the one person the removal is for (a Team Cloud member); absent removes that copy for everyone here, except the
 * people in `except`, who each signed it in again since. */
export const removedSchema = z.object({
  installation: z.string().regex(INSTALLATION_PATTERN), email: z.string().min(3).max(254).optional(), at: z.number(),
  except: z.array(z.string().min(3).max(254)).max(EXCEPT_MAX).optional(),
});

/** An address as a Team Cloud member's claim reads it (cloud-team.ts parseMemberClaim). */
export const personEmail = (email: string | undefined): string | undefined => (email ? email.trim().toLowerCase() : undefined);

/** Why each ended session ended, by its token's digest. */
export class EndedSessions {
  private readonly ended = new Map<string, { reason: SessionEndReason; at: number }>();
  private readonly now: () => number;
  constructor(now: () => number) { this.now = now; }

  load(rows: ReadonlyArray<z.infer<typeof endedSchema>>): void {
    for (const { tokenHash, reason, at } of rows) this.ended.set(tokenHash, { reason, at });
  }

  record(tokenHash: string, reason: SessionEndReason): void {
    this.ended.delete(tokenHash);
    this.ended.set(tokenHash, { reason, at: this.now() });
  }

  reason(tokenHash: string): SessionEndReason | null {
    const ended = this.ended.get(tokenHash);
    return ended && this.now() - ended.at < ENDED_KEEP_MS ? ended.reason : null;
  }

  /** The rows to save, old ones dropped first. */
  rows(): Array<z.infer<typeof endedSchema>> {
    const oldest = this.now() - ENDED_KEEP_MS;
    for (const [hash, { at }] of this.ended) if (at <= oldest) this.ended.delete(hash);
    for (const hash of [...this.ended.keys()].slice(0, Math.max(0, this.ended.size - ENDED_MAX))) this.ended.delete(hash);
    return [...this.ended].map(([tokenHash, end]) => ({ tokenHash, ...end }));
  }
}

/** Copies of MausBot removed here, each for everyone or for one person. */
export class InstallationRemovals {
  private removals: Array<z.infer<typeof removedSchema>> = [];
  private readonly now: () => number;
  constructor(now: () => number) { this.now = now; }

  load(rows: ReadonlyArray<z.infer<typeof removedSchema>>): void { this.removals = rows.map((row) => ({ ...row })); }

  rows(): Array<z.infer<typeof removedSchema>> { return this.removals.map((row) => ({ ...row })); }

  /** Removes `installation` for `email`'s sessions only, or for everyone here when `email` is absent. */
  remove(installation: string, email?: string): void {
    const person = personEmail(email);
    this.removals = this.removals.filter((row) => !(row.installation === installation && row.email === person));
    this.removals.push({ installation, ...(person ? { email: person } : {}), at: this.now() });
    this.removals = this.removals.slice(-REMOVALS_MAX);
  }

  /** Whether `email`'s use of `installation` is removed: by a removal for everyone, or for that person. */
  removed(installation: string, email?: string): boolean {
    const person = personEmail(email);
    return this.removals.some((row) => row.installation === installation && (row.email === undefined ? !(person && row.except?.includes(person)) : row.email === person));
  }

  /** A code for `email`'s use of `installation`: "removed" while that is removed, unless `restore` (a fresh sign-in this place
   * trusts: the Admin's signed pairing, this place's own Connect page or the desktop's card), which lifts it ("lifted"). */
  admit(installation: string, email: string | undefined, restore: boolean): "ok" | "lifted" | "removed" {
    if (!this.removed(installation, email)) return "ok";
    if (!restore) return "removed";
    this.lift(installation, email);
    return "lifted";
  }

  /** A fresh sign-in this place trusts. By `email`: that person's own removal ends, and a removal for everyone no longer
   * applies to them (it still does to everyone else). By the place's one person or its owner (no address): the removal for
   * everyone ends. Another person's own removal stays either way. True when something changed. */
  lift(installation: string, email?: string): boolean {
    const person = personEmail(email);
    let changed = false;
    this.removals = this.removals.flatMap((row) => {
      if (row.installation !== installation) return [row];
      if (row.email !== undefined) return row.email === person ? ((changed = true), []) : [row];
      if (!person) return ((changed = true), []);
      if (row.except?.includes(person)) return [row];
      changed = true;
      return [{ ...row, except: [...(row.except ?? []), person].slice(-EXCEPT_MAX) }];
    });
    return changed;
  }
}

/** What a session listing shows for a copy of MausBot: an opaque key that groups one person's sessions of one copy, never
 * the installation ID itself, so a teammate who may read the list can't learn another member's copy. */
export function installationGroup(installation: string, email: string | undefined): string {
  return `mbg_${createHash("sha256").update(`mausbot-group:${installation}:${personEmail(email) ?? ""}`).digest("base64url").slice(0, 22)}`;
}
