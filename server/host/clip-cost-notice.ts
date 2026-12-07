// The line a person reads once, before a bot's first paid clip on one of their keys: clips cost money on that key, up
// to the day's cap. Once per person and provider, kept on disk so a restart never repeats it. Images and voiceovers
// get no such line.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { serverLine } from "../server-lines.ts";
import type { Store } from "../store.ts";
import { usdText } from "../video-generation.ts";

export const CLIP_NOTICE_FILE = "video-clip-notices.json";

export interface ClipCostNoticeDeps {
  dataDir: string;
  store: Pick<Store, "appendMessage">;
  /** The language of the person the thread is for. */
  language: (threadId: string) => string | undefined;
  /** Who the thread's work is for; one person on a computer of their own. */
  person: (threadId: string) => string | undefined;
}

export function createClipCostNotice(deps: ClipCostNoticeDeps) {
  const file = join(deps.dataDir, CLIP_NOTICE_FILE);
  let told: Set<string> | null = null;
  const load = (): Set<string> => {
    if (told) return told;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { told?: unknown };
      told = new Set(Array.isArray(saved.told) ? saved.told.filter((one): one is string => typeof one === "string") : []);
    } catch {
      told = new Set();
    }
    return told;
  };
  return {
    /** Writes the line in `threadId` unless this person was told about `provider` before. */
    tell(threadId: string, provider: string, capUsd: number): void {
      const seen = load(), key = `${deps.person(threadId) ?? ""}\n${provider}`;
      if (seen.has(key)) return;
      seen.add(key);
      try {
        writeFileAtomic(file, `${JSON.stringify({ told: [...seen] })}\n`, { mode: 0o600 });
      } catch (error) {
        console.warn(`video generation: could not remember the clip cost line in ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const line = serverLine(deps.language(threadId), "server.video.firstClipCost", { provider, cap: usdText(capUsd) });
      deps.store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `notice: ${line}`, ok: true } });
    },
  };
}
