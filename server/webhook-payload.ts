// What a webhook reads of a delivery's payload: its text for the run and its preview, the task it may name, and the
// fields a filter asks for, named by dotted path.
import { z } from "zod";

import type { JsonValue } from "./schema.ts";

const MAX_EVENT_CHARS = 48_000;
const taskPayloadSchema = z.object({ task: z.string().optional(), message: z.string().optional() });
const PAYLOAD_FILTER_MAX_FIELDS = 10;
export const payloadFilterSchema = z.record(z.string().max(200), z.string().max(200))
  .refine((filter) => Object.keys(filter).length <= PAYLOAD_FILTER_MAX_FIELDS, `A payload filter takes at most ${PAYLOAD_FILTER_MAX_FIELDS} fields`);

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

/** Trimmed fields with a value; none left means no filter. */
export function cleanPayloadFilter(filter: Record<string, string> | null | undefined): Record<string, string> | undefined {
  if (!filter) return undefined;
  const entries = Object.entries(filter)
    .map(([field, value]) => [field.trim().slice(0, 200), String(value).trim().slice(0, 200)] as const)
    .filter(([field, value]) => field && value);
  if (entries.length > PAYLOAD_FILTER_MAX_FIELDS) fail(400, `A payload filter takes at most ${PAYLOAD_FILTER_MAX_FIELDS} fields`);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Every value at a dotted path; a list along the way is searched item by item unless the step is its index. */
function valuesAt(node: unknown, path: readonly string[]): unknown[] {
  if (!path.length) return Array.isArray(node) ? node : [node];
  const [step, ...rest] = path;
  if (Array.isArray(node)) {
    return /^\d+$/.test(step) ? valuesAt(node[Number(step)], rest) : node.flatMap((item) => valuesAt(item, path));
  }
  if (node && typeof node === "object" && Object.prototype.hasOwnProperty.call(node, step)) {
    return valuesAt((node as Record<string, unknown>)[step], rest);
  }
  return [];
}

/** The first filter field the payload does not match, or null when every field matches (or there is no filter). */
export function unmatchedPayloadField(filter: Record<string, string> | undefined, payload: unknown): string | null {
  for (const [field, expected] of Object.entries(filter ?? {})) {
    const want = expected.trim().toLowerCase();
    const found = valuesAt(payload, field.split(".")).some((value) =>
      (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null)
        && String(value).trim().toLowerCase() === want);
    if (!found) return field;
  }
  return null;
}

export function serializePayload(payload: JsonValue): string {
  let text: string;
  const plainText = z.string().safeParse(payload);
  if (plainText.success) text = plainText.data;
  else {
    try {
      text = JSON.stringify(payload, null, 2) ?? String(payload);
    } catch {
      text = String(payload);
    }
  }
  if (text.length <= MAX_EVENT_CHARS) return text;
  return `${text.slice(0, MAX_EVENT_CHARS)}\n\n[Payload truncated by OpenMausBot]`;
}

export function previewPayload(payload: JsonValue): string {
  return serializePayload(payload).replace(/\s+/g, " ").trim().slice(0, 2_000);
}

export function taskFromPayload(payload: JsonValue): string {
  const parsed = taskPayloadSchema.safeParse(payload);
  if (!parsed.success) return "";
  const task = parsed.data.task ?? parsed.data.message ?? "";
  return task.trim().slice(0, 20_000);
}
