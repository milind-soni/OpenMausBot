// The most images bots make on a MausBot Cloud in one day, so a bot left looping cannot run up the bill MausBot pays
// there. A person's own computer or self-hosted server has no daily cap (server/routes/image-tools.ts). Counted on disk, so a restart never resets it; the day is local (a Cloud runs in its owner's zone: server/time-zone.ts)
// and starts again at midnight. Avatars a person makes in Settings are not counted: they are a person's own clicks.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

export const IMAGE_DAILY_CAP = 100;
export const IMAGE_DAY_FILE = "image-generation-day.json";

function localDay(at: Date): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

export interface ImageDailyCap {
  readonly cap: number;
  /** Holds one of today's images while it is made; false once today's are all made or held. */
  reserve(): boolean;
  /** Ends a hold: an image the provider made counts, one it did not make frees its place. */
  settle(made: boolean): void;
  /** Today's images are all made or held. */
  full(): boolean;
}

export function createImageDailyCap(dataDir: string, options: { cap?: number; now?: () => Date } = {}): ImageDailyCap {
  const cap = options.cap ?? IMAGE_DAILY_CAP;
  const now = options.now ?? (() => new Date());
  const file = join(dataDir, IMAGE_DAY_FILE);
  let held = 0;
  let countedDay = "";
  let count = 0;
  const madeToday = (): number => {
    const today = localDay(now());
    if (countedDay !== today) { countedDay = today; count = 0; }
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { day?: unknown; count?: unknown } | null;
      const savedCount = saved?.count;
      if (saved?.day === today && typeof savedCount === "number" && Number.isInteger(savedCount) && savedCount > count) count = savedCount;
    } catch {}
    return count;
  };
  return {
    cap,
    full: () => madeToday() + held >= cap,
    reserve() {
      if (madeToday() + held >= cap) return false;
      held += 1;
      return true;
    },
    settle(made) {
      held = Math.max(0, held - 1);
      if (!made) return;
      count = madeToday() + 1;
      try {
        writeFileAtomic(file, `${JSON.stringify({ day: countedDay, count })}\n`, { mode: 0o600 });
      } catch (error) {
        console.warn(`image generation: could not count today's image in ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
