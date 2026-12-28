// announcements/prompts.json: the project's switch for the app's upgrade prompts (server/announcements/prompts.ts reads it,
// scripts/check-announcements.mjs holds every edit to it). A name in `off` stops that prompt wherever the file is read.
export const PROMPTS_FILE = "announcements/prompts.json";
export const PROMPTS_URL = `https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/${PROMPTS_FILE}`;

/** `upgrade-cards`: the card in a chat at a limit moment. `cloud-popup`: the MausBot Cloud popup that comes back, and its
 * upgrade form for someone with a plan. */
export const PROMPT_NAMES = ["upgrade-cards", "cloud-popup"] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];
export type PromptsFlag = { updatedAt: string; off: PromptName[] };

/** The file as published, or why it is refused. Unknown names and keys are ignored, so a later shape still reads. */
export function parsePromptsFlag(value: unknown): { ok: true; value: PromptsFlag; skipped: string[] } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "not an object" };
  const raw = value as Record<string, unknown>;
  if (typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))) return { ok: false, error: "updatedAt is not a date" };
  if (!Array.isArray(raw.off)) return { ok: false, error: "off is not a list" };
  const skipped: string[] = [];
  const off = raw.off.filter((entry): entry is PromptName => {
    const ok = (PROMPT_NAMES as readonly unknown[]).includes(entry);
    if (!ok) skipped.push(`off entry ${JSON.stringify(entry)}`);
    return ok;
  });
  return { ok: true, value: { updatedAt: raw.updatedAt, off: [...new Set(off)] }, skipped };
}
