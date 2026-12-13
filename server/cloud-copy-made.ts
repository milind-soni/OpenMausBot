// What My Cloud made a bot with when a copy asked it to (POST /api/bots with `copied`): each part's hash, as Send to My
// Cloud compares them (server/cloud-send.ts botParts, cloud-send-kinds.ts moveBotParts). A copy reads it back with the bot
// (`made` in GET /api/cloud-send?item=bot:<id>), so a copy cut before it read the bot back, or before it filled it, still
// knows what nobody changed here since: those fields it completes, anything changed here it leaves. Kept in
// <data folder>/cloud-copy-made.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MOVE_BOT_PARTS } from "../electron/cloud-send-parts.mjs";
import { writeFileAtomic } from "./atomic.ts";
import { botParts, partHash } from "./cloud-send.ts";
import type { BotRecord } from "./store.ts";

const FILE = "cloud-copy-made.json";
/** At most this many bots are remembered; the oldest go first. */
const MAX_BOTS = 5_000;

type Made = Record<string, { parts: Record<string, string>; at: number }>;

function read(dataDir: string): Made {
  try {
    const value = JSON.parse(readFileSync(join(dataDir, FILE), "utf8")) as { bots?: unknown };
    return value.bots && typeof value.bots === "object" && !Array.isArray(value.bots) ? value.bots as Made : {};
  } catch { return {}; }
}

/** Every part of the bot as a copy compares it, picture aside (a bot is made without one). */
export function madeParts(bot: BotRecord): Record<string, string> {
  const fields = bot as unknown as Record<string, unknown>;
  return { ...botParts(bot, () => null), ...Object.fromEntries(Object.entries(MOVE_BOT_PARTS).map(([part, names]) => [part,
    partHash(names.length === 1 ? fields[names[0]!] : Object.fromEntries(names.map((name) => [name, fields[name]])))])) };
}

export function recordMade(dataDir: string, bot: BotRecord, now = Date.now()): void {
  const bots = { ...read(dataDir), [bot.id]: { parts: madeParts(bot), at: now } };
  const kept = Object.entries(bots).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_BOTS);
  writeFileAtomic(join(dataDir, FILE), `${JSON.stringify({ v: 1, bots: Object.fromEntries(kept) })}\n`);
}

/** What this place made the bot with for a copy; null for a bot no copy asked it to make. */
export function madeOf(dataDir: string, id: string): Record<string, string> | null {
  const entry = read(dataDir)[id];
  return entry && entry.parts && typeof entry.parts === "object" ? entry.parts : null;
}
