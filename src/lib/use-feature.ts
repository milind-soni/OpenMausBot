import { botTwoPaneEnabled, promotionsEnabled, skillBurgerEnabled, skillsLibraryEnabled, suggestedRepliesEnabled, threadTabsEnabled } from "@/lib/feature-flags";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";

/** Switches on Settings → Features, kept in the place's config.json (`features.<name>`), so its server reads them too. */
export type Feature = "skillBurger" | "threadTabs" | "botTwoPane" | "suggestedReplies" | "skillsLibrary" | "promotions";

const FEATURES: Record<Feature, (config: ConfigStatus | null | undefined) => boolean> = {
  skillBurger: skillBurgerEnabled,
  threadTabs: threadTabsEnabled,
  botTwoPane: botTwoPaneEnabled,
  suggestedReplies: suggestedRepliesEnabled,
  skillsLibrary: skillsLibraryEnabled,
  promotions: promotionsEnabled,
};

/** Whether a switch on Settings → Features is on. */
export function useFeature(name: Feature): boolean {
  return useStoreSelector((state) => FEATURES[name](state.config));
}

/** Writes a switch on Settings → Features to this place's config.json and answers with the config it now has. */
export function saveFeature(name: Feature, on: boolean): Promise<ConfigStatus> {
  return api<ConfigStatus>("/api/config", { method: "PATCH", body: JSON.stringify({ features: { [name]: on } }) });
}
