import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { requestSource, requestSourceHopCount } from "./request-auth.ts";

export type EntraSourceDiagnostic = {
  sourceFingerprint: string;
  sourceHops: number;
};

/** The non-secret random key is process-local and never persisted; fingerprints expire operationally with the process. */
export function createEntraSourceDiagnostic(key: Buffer = randomBytes(32)): (req: IncomingMessage) => EntraSourceDiagnostic {
  return req => ({
    sourceFingerprint: createHmac("sha256", key).update(requestSource(req), "utf8").digest("base64url").slice(0, 12),
    sourceHops: requestSourceHopCount(req),
  });
}
