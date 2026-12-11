import { ROUTINE_PUSH_LINE_MAX } from "../shared/routines.ts";

/** The person's own words for a routine's phone alert, as one clipped line; undefined when nothing in it can be read. */
export function routinePushLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(line)) return undefined;
  return [...line].slice(0, ROUTINE_PUSH_LINE_MAX).join("").trimEnd();
}
