import { createHash } from "node:crypto";

export const DISCOVERY_DIAGNOSTICS_ENV = "OMB_DISCOVERY_DIAGNOSTICS";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "undefined").digest("hex");
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");
export const argumentType = (value: unknown): string => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

/** Only fingerprints, types, counts and fixed statuses may leave this boundary; no arbitrary string is emitted. */
export function discoveryDiagnostic(input: {
  callId: unknown; action: unknown; arguments: unknown; catalog: unknown;
  status: "success" | "tool-error" | "failure"; result?: unknown; elapsedMs: number;
}, env: Record<string, string | undefined>, sink: (line: string) => void): void {
  if (env[DISCOVERY_DIAGNOSTICS_ENV] !== "1") return;
  try {
    sink(JSON.stringify({ event: "discovery-call", callIdHash: digest(input.callId), actionHash: digest(input.action),
      argumentType: argumentType(input.arguments), catalogHash: digest(input.catalog), catalogBytes: bytes(input.catalog),
      status: ["success", "tool-error", "failure"].includes(input.status) ? input.status : "failure",
      resultBytes: bytes(input.result), elapsedMs: Number.isFinite(input.elapsedMs) ? Math.max(0, Math.round(input.elapsedMs)) : 0 }));
  } catch { /* Diagnostics must never change dispatch, including when a sink fails. */ }
}
