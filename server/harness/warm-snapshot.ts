import { createHash, createHmac, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { WARM_CURSOR, WARM_DIGEST, WARM_HEADER, WARM_ID, WARM_MAX_BYTES, WARM_PREFIX } from "../../shared/warm-snapshot.ts";

const seed = randomBytes(32);
const offers = new WeakMap<ServerResponse, { validator: string; scope: string }>();

export function offerWarmSnapshot(res: ServerResponse, validator: unknown, scope: string) {
  if (typeof validator === "string" && (validator === "v1" || WARM_ID.test(validator))) offers.set(res, { validator, scope });
}

// Only the final, permission-filtered JSON can authorize reuse. A stream cursor alone says nothing about visibility.
export function confirmWarmSnapshot(res: ServerResponse, data: string, headers: Record<string, string>): boolean {
  const offer = offers.get(res);
  if (!offer || data.length > WARM_MAX_BYTES || Buffer.byteLength(data) > WARM_MAX_BYTES) return false;
  const prefix = WARM_PREFIX.exec(data);
  if (!prefix) return false;
  const digest = createHash("sha256").update(data.slice(prefix[0].length)).digest("hex");
  const key = createHmac("sha256", seed).update(offer.scope).update(digest).digest("hex");
  headers[WARM_HEADER] = key;
  if (offer.validator !== createHash("sha256").update(key).digest("hex")) return false;
  headers[WARM_CURSOR] = prefix[1]!;
  headers[WARM_DIGEST] = digest;
  res.writeHead(204, headers);
  res.end();
  return true;
}
