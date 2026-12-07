// The most dollars bots spend on clips on this installation in one day, so a bot left looping cannot run up the video
// key's bill. Kept on disk, so a restart never resets it; the day is local and starts again at midnight.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

export const VIDEO_DAY_FILE = "video-generation-day.json";

function localDay(at: Date): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

export interface VideoDailyCap {
  /** Holds a clip's expected cost against `capUsd` while it is made; false when today's spend and holds leave no room for it. */
  reserve(usd: number, capUsd: number): boolean;
  /** Ends a hold of `usd`, counting what the clip really cost: 0 for one the provider never started. */
  settle(usd: number, spentUsd: number): void;
  spentToday(): number;
}

export function createVideoDailyCap(dataDir: string, now: () => Date = () => new Date()): VideoDailyCap {
  const file = join(dataDir, VIDEO_DAY_FILE);
  let held = 0;
  let countedDay = "";
  let spent = 0;
  const spentToday = (): number => {
    const today = localDay(now());
    if (countedDay !== today) { countedDay = today; spent = 0; }
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { day?: unknown; usd?: unknown } | null;
      const savedUsd = saved?.usd;
      if (saved?.day === today && typeof savedUsd === "number" && Number.isFinite(savedUsd) && savedUsd > spent) spent = savedUsd;
    } catch {}
    return spent;
  };
  return {
    spentToday,
    reserve(usd, capUsd) {
      // A cent of slack keeps float sums from refusing a clip that exactly fits.
      if (spentToday() + held + usd > capUsd + 0.005) return false;
      held += usd;
      return true;
    },
    settle(usd, spentUsd) {
      held = Math.max(0, held - usd);
      if (!(spentUsd > 0)) return;
      spent = spentToday() + spentUsd;
      try {
        writeFileAtomic(file, `${JSON.stringify({ day: countedDay, usd: spent })}\n`, { mode: 0o600 });
      } catch (error) {
        console.warn(`video generation: could not count today's spend in ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
