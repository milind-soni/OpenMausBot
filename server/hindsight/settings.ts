import { z } from "zod";
import type { JsonObject } from "../schema.ts";

const settings = z.object({ enabled: z.boolean().optional(), key: z.string().trim().optional(), url: z.string().optional() });
export const hindsightSettings = settings.optional();
export const storedHindsight = settings.extend({ serverEnabled: z.boolean().optional() }).transform(({ serverEnabled, ...value }) =>
  value.url?.trim() && serverEnabled !== undefined ? { ...value, enabled: serverEnabled } : value,
).optional();

// Older servers ignore url and would use a self-hosted key at the Cloud endpoint if enabled survived a downgrade.
export function storeHindsight(value: JsonObject): JsonObject {
  const enabled = value.enabled ?? value.serverEnabled;
  delete value.enabled;
  delete value.serverEnabled;
  if (typeof enabled === "boolean") value[typeof value.url === "string" && value.url.trim() ? "serverEnabled" : "enabled"] = enabled;
  return value;
}
