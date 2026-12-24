// A Cloud home only its owner ever used has nobody to confine: every routine and conversation runs at its bot's own
// level, what a webhook starts included. Any trace of a second person makes it shared, for good.
import { createHash } from "node:crypto";

import type { CloudOwnership } from "./cloud-owner.ts";

/** The writer of a routine a bot made or changed in work an outside event drove. Never a person. */
export const CLOUD_OUTSIDE_KEY = `p_${createHash("sha256").update("cloud-outside").digest("base64url").slice(0, 22)}`;
/** The starter of a conversation nobody's session opened. Never a person. */
export const CLOUD_NOBODY_KEY = `p_${createHash("sha256").update("cloud-nobody").digest("base64url").slice(0, 22)}`;

export interface SharingEvidence {
  ownership: Pick<CloudOwnership, "adopted" | "proven" | "revoked" | "sharedSince" | "unreadable">;
  /** The owner's key, a current admin device's, or a marker that names no person (nobody, outside). */
  ownersOrNone(key: string): boolean;
  /** Who opened a conversation or wrote a routine, as recorded. */
  recorded: Iterable<string>;
  /** Who wrote a line or answered a card, from a search of every conversation. */
  seen?: Iterable<string>;
}

/** Fails toward shared: a record nobody can read, or any key that is neither the owner's nor proven theirs. */
export function cloudShared(evidence: SharingEvidence): boolean {
  const { adopted, proven, revoked, sharedSince, unreadable } = evidence.ownership;
  if (unreadable || sharedSince !== undefined || revoked.size > 0) return true;
  const someoneElse = (key: string) => !evidence.ownersOrNone(key) && !proven.has(key);
  return [...adopted].some(someoneElse) || [...evidence.recorded].some(someoneElse) || [...(evidence.seen ?? [])].some(someoneElse);
}
