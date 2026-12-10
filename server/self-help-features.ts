import { type AppConfig, skillReviewEnabled } from "./config.ts";
import { skillsLibraryEnabled } from "./skill-library.ts";

/** One line a feature says about itself in app_settings about, only while it is on here, so a bot learns what this
 * install offers when it asks and no turn pays for it otherwise. Kept in id order. */
export interface SelfHelpFeature {
  id: string;
  on(cfg: AppConfig): boolean;
  line: string;
}

export const SELF_HELP_FEATURES: readonly SelfHelpFeature[] = [
  { id: "skillReview", on: skillReviewEnabled, line: "Skill review: after a long conversation the bot's engine updates its learned skills (docs/feature-flags.md)." },
  { id: "skillsLibrary", on: skillsLibraryEnabled, line: "Skills library: one shared store bots are assigned skills from, in each bot's settings under Skills." },
];

export function selfHelpFeatureLines(cfg: AppConfig, features: readonly SelfHelpFeature[] = SELF_HELP_FEATURES): string[] {
  return features.filter((feature) => feature.on(cfg)).map((feature) => feature.line);
}
