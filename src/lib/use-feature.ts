import { automationCanvasEnabled, promotionsEnabled, skillBurgerEnabled, skillsLibraryEnabled, suggestedRepliesEnabled, teamLayoutEnabled, threadTabsEnabled } from "@/lib/feature-flags";
import type { ConfigStatus } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";

/** Switches on Settings → Features, kept in the place's config.json (`features.<name>`), so its server reads them too. */
export type Feature = "skillBurger" | "threadTabs" | "teamLayout" | "suggestedReplies" | "automationCanvas" | "skillsLibrary" | "promotions";

const FEATURES: Record<Feature, (config: ConfigStatus | null | undefined) => boolean> = {
  skillBurger: skillBurgerEnabled,
  threadTabs: threadTabsEnabled,
  teamLayout: teamLayoutEnabled,
  suggestedReplies: suggestedRepliesEnabled,
  automationCanvas: automationCanvasEnabled,
  skillsLibrary: skillsLibraryEnabled,
  promotions: promotionsEnabled,
};

/** Whether this place's server has the switch: an older one says nothing of a switch it lacks. */
export const featureKnown = (config: ConfigStatus | null | undefined, name: Feature): boolean => typeof config?.features?.[name] === "boolean";

/** Whether a switch on Settings → Features is on. */
export function useFeature(name: Feature): boolean {
  return useStoreSelector((state) => FEATURES[name](state.config));
}
