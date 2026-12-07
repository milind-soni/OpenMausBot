import type { SkillsLibrarySkillWire } from "./wire.ts";

/** A library skill's use: a count, and the last time and bot. */
export interface SkillUsageWire {
  uses: number;
  /** Epoch milliseconds. */
  lastUsedAt?: number;
  lastBotId?: string;
}

/** A `GET /api/skills-library` row; `usage` is absent until the skill is first used. */
export interface SkillsLibrarySkillUsageWire extends SkillsLibrarySkillWire {
  usage?: SkillUsageWire;
}
