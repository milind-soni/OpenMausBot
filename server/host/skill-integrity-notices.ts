// A skill that was switched on but whose files changed after review is off. The person hears it once per bot and skill,
// not on every listing; the record drops a skill as soon as it is intact again, so a later change is reported again.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { buildNoticeNotification, type Notification } from "../notify.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { SkillListing } from "../skills.ts";
import type { Store } from "../store.ts";

const FILE = "blocked-skill-notices.json";
const MAX_BOTS = 500;
const NAMES_IN_NOTICE = 3;

const stateSchema = z.object({ version: z.literal(1), bots: z.record(z.string(), z.array(z.string())) });
type State = z.infer<typeof stateSchema>;

export interface SkillIntegrityNoticeBot {
  id: string;
  name: string;
  threadId: string;
  notifications?: boolean;
}

export type BlockedSkill = Pick<SkillListing, "name" | "sha256" | "source" | "blocked">;

export interface SkillIntegrityNoticeDeps {
  dataDir: string;
  store: Pick<Store, "appendMessage">;
  notify(notification: Notification): void;
  /** The bots that still exist, so a deleted one's record goes instead of pushing out a live one at the cap. */
  botExists?(id: string): boolean;
  log?(line: string): void;
}

const keyOf = (skill: BlockedSkill): string => JSON.stringify([skill.name, skill.sha256, skill.source]);

function readState(path: string): State["bots"] {
  try {
    const parsed = stateSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data.bots : {};
  } catch {
    return {};
  }
}

export function createSkillIntegrityNotices(deps: SkillIntegrityNoticeDeps) {
  const path = join(deps.dataDir, "skill-state", FILE);
  const state = readState(path);

  const save = () => {
    if (deps.botExists) for (const bot of Object.keys(state)) if (!deps.botExists(bot)) delete state[bot];
    const bots = Object.keys(state);
    if (bots.length > MAX_BOTS) for (const bot of bots.slice(0, bots.length - MAX_BOTS)) delete state[bot];
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileAtomic(path, `${JSON.stringify({ version: 1, bots: state }, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      deps.log?.(`blocked skill notices: could not save ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return {
    /** `skills`: the bot's whole listing, so one that became intact again stops counting as already noticed. */
    notice(bot: SkillIntegrityNoticeBot, skills: readonly BlockedSkill[]): void {
      const blocked = skills.filter((skill) => skill.blocked === true);
      const current = [...new Set(blocked.map(keyOf))].sort();
      const currentSet = new Set(current);
      const previous = state[bot.id] ?? [];
      const kept = previous.filter((key) => currentSet.has(key));
      const persist = (next: string[]) => {
        if (next.length === previous.length && next.every((key, index) => key === previous[index])) return;
        if (next.length) state[bot.id] = next;
        else delete state[bot.id];
        save();
      };
      const known = new Set(previous);
      const names = [...new Set(blocked.filter((skill) => !known.has(keyOf(skill))).map((skill) => skill.name))].sort();
      if (!names.length) {
        persist(kept);
        return;
      }
      const shown = names.slice(0, NAMES_IN_NOTICE);
      const language = conversationLanguage(bot.threadId);
      const namesText = names.length > shown.length
        ? `${shown.join(", ")} ${serverLine(language, "server.skillBlocked.more", { count: names.length - shown.length })}`
        : shown.join(", ");
      const line = serverLine(language, names.length === 1 ? "server.skillBlocked.one" : "server.skillBlocked.many", {
        name: names[0]!, names: namesText, count: names.length,
      });
      let delivered = false;
      try {
        deps.store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: `notice: ${line}`, ok: true } });
        delivered = true;
      } catch {
      }
      if (!delivered) {
        persist(kept);
        return;
      }
      persist(current);
      if (bot.notifications !== false) {
        try {
          deps.notify(buildNoticeNotification(bot, bot.threadId, line));
        } catch {
        }
      }
    },
  };
}
