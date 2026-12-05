import type { SkillsLibrarySkillWire } from "./wire.ts";

export type SkillCurationState = "active" | "stale" | "archived";

/** A library skill's use: a count, the last time and bot, and where it is in the curator's lifecycle (stale after 14
 * unused days, archived after 30). Pinned skills are never marked stale or archived. */
export interface SkillUsageWire {
  uses: number;
  /** Epoch milliseconds. */
  lastUsedAt?: number;
  lastBotId?: string;
  state: SkillCurationState;
  pinned: boolean;
}

/** A `GET /api/skills-library` row; `usage` is absent until the skill is first used or a curator pass sees it. */
export interface SkillsLibrarySkillUsageWire extends SkillsLibrarySkillWire {
  usage?: SkillUsageWire;
}

/** `GET /api/skills-library-curator`. */
export interface SkillCuratorStatusWire {
  lastPassAt?: number;
  /** The last pass changed something and has not been rolled back. */
  canRollBack: boolean;
  archived: Array<SkillUsageWire & { name: string; description: string; archivedAt: number }>;
}
