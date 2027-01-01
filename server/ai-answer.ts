import { jsonPayload } from "./memory-capture.ts";

export const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The answer's object. `jsonPayload` stops at the first code fence, and a prepared text may hold one, so the whole is tried first. */
export function answerObject(raw: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  } catch {
    value = jsonPayload(raw);
  }
  return isRecord(value) ? value : null;
}

/** Trimmed text of at most `max` characters; too long is no text, so nothing ever ends mid-sentence. */
export function within(raw: unknown, max: number): string | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max ? text : null;
}

/** `Date.parse` rolls February 30 over into March, so the time must read back as it was written. */
export function isRealTime(due: string): boolean {
  const at = Date.parse(due.includes("T") ? `${due}Z` : due);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(due);
}
