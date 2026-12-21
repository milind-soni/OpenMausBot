import { createHash } from "node:crypto";

const EPHEMERAL_KEY = /(?:token|secret|password|key|authorization|session|nonce|cookie)/i;
const EPHEMERAL_ENV = new Set([
  "OMB_HARNESS_URL",
  "OMB_CONNECTOR_UPSTREAM_URL",
  "OMB_CONNECTOR_UPSTREAM_HEADERS",
  "OMB_CONTROL_URL",
]);
const REDACTED = "[ephemeral]";

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function stableEnv(value: JsonRecord, seen: WeakSet<object>): JsonRecord {
  if (seen.has(value)) throw new TypeError("Room session configuration cannot be fingerprinted.");
  seen.add(value);
  try {
    const out: JsonRecord = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      out[key] = EPHEMERAL_KEY.test(key) || EPHEMERAL_ENV.has(key) ? REDACTED : stable(item, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function stableHeaders(value: JsonRecord, seen: WeakSet<object>): JsonRecord {
  if (seen.has(value)) throw new TypeError("Room session configuration cannot be fingerprinted.");
  seen.add(value);
  try {
    const out: JsonRecord = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      out[key] = EPHEMERAL_KEY.test(key) ? REDACTED : stable(item, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function stable(value: unknown, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("Room session configuration cannot be fingerprinted.");
    seen.add(value);
    const out = value.map((item) => stable(item, seen));
    seen.delete(value);
    return out;
  }
  if (!isRecord(value)) return value;
  if (seen.has(value)) throw new TypeError("Room session configuration cannot be fingerprinted.");
  seen.add(value);
  const out: JsonRecord = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (key === "generation" && typeof item === "string") continue;
    if (key === "hooks" && isRecord(item) && Object.keys(item).every((field) => field === "url" || field === "token")) {
      out[key] = true;
      continue;
    }
    if (key === "env" && isRecord(item)) {
      out[key] = stableEnv(item, seen);
      continue;
    }
    if (key === "headers" && isRecord(item)) {
      out[key] = stableHeaders(item, seen);
      continue;
    }
    if (EPHEMERAL_KEY.test(key) && (item === null || typeof item !== "object")) {
      out[key] = REDACTED;
      continue;
    }
    out[key] = stable(item, seen);
  }
  seen.delete(value);
  return out;
}

export function roomConfigFingerprint(config: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(stable(config, new WeakSet()))).digest("hex");
}
