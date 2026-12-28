export const APP_WATCH = ["off", "on"] as const;

/** Whether bots watch the apps the person gave them, and follow up on what they started. */
export function appWatchOn(features: { appWatch?: (typeof APP_WATCH)[number] } | undefined): boolean {
  return features?.appWatch === "on";
}
