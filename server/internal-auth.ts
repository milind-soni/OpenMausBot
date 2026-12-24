import { timingSafeEqual } from "node:crypto";

// Reasons must never echo token material or thread identifiers: they reach any caller that guessed or stole a header.
export function internalAuthRefusalReason(
  header: string | string[] | undefined,
  capabilities: Iterable<[string, { orphanExpiresAt: number }]>,
  isActive: (capability: { orphanExpiresAt: number }) => boolean,
): string {
  const got = Buffer.from(Array.isArray(header) ? "" : (header ?? ""));
  for (const [token, capability] of capabilities) {
    const expected = Buffer.from(`Bearer ${token}`);
    if (got.length === expected.length && timingSafeEqual(got, expected)) {
      if (isActive(capability)) return "unauthorized";
      return capability.orphanExpiresAt <= Date.now()
        ? "internal capability expired"
        : "internal capability is no longer the active generation for its thread";
    }
  }
  return "no matching internal capability";
}
