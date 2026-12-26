// S256 PKCE (RFC 7636) for a code bound to a challenge: only the holder of the verifier redeems it.
import { createHash, timingSafeEqual } from "node:crypto";

/** A base64url SHA-256 challenge: 43 characters. */
export const isPkceChallenge = (value: string): boolean => /^[A-Za-z0-9_-]{43}$/.test(value);
export const pkceChallengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

/** Equal text, compared in constant time for equal lengths. */
export function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
