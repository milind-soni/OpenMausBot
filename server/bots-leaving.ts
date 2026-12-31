// What this computer's own app is moving away: everything (to My Cloud, or to a server of the person's own), or some of
// its bots to My Cloud. Such a move copies a bot ahead, where it can already work, long before it holds the bot here, so
// from before its first copy another computer may not take the bot from here too: it would end up live in two places.
// Kept in `<dataDir>/bots-leaving.json`, as the copy it warns of outlives this server; the app clears what is over each
// time it looks (electron/one-home.mjs, electron/bot-move-main.mjs).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";

const FILE = "bots-leaving.json";
/** `who`: which of the app's moves says it; `to`: where to, by name. `bots` "all": every bot here. */
export const leavingSchema = z.object({ who: z.enum(["cloud", "server", "bots"]), to: z.string().trim().min(1).max(120), bots: z.union([z.literal("all"), z.array(z.string().regex(/^[\w-]{1,128}$/u)).max(500)]) });
export type Leaving = z.infer<typeof leavingSchema>;
const fileSchema = z.object({ v: z.literal(1), leaving: z.array(leavingSchema) });

export function botsLeaving(dataDir: string) {
  const path = join(dataDir, FILE);
  let kept: Leaving[] = [];
  try { kept = fileSchema.parse(JSON.parse(readFileSync(path, "utf8"))).leaving; } catch {}
  return {
    /** Where this computer's own app is moving the bot, or null. */
    to: (botId: string): string | null => kept.find((entry) => entry.bots === "all" || entry.bots.includes(botId))?.to ?? null,
    /** What one of the app's moves takes away from now on; no bots: nothing any more. */
    set(leaving: Leaving): void {
      const next = [...kept.filter((entry) => entry.who !== leaving.who), ...(leaving.bots.length ? [leaving] : [])];
      if (JSON.stringify(next) === JSON.stringify(kept)) return;
      writeFileAtomic(path, JSON.stringify({ v: 1, leaving: next }), { mode: 0o600 });
      kept = next;
    },
  };
}
export type BotsLeaving = ReturnType<typeof botsLeaving>;
