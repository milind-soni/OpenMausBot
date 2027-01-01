export const APP_WATCH = ["off", "on"] as const;

/** Whether bots watch the apps the person gave them, and follow up on what they started. */
export function appWatchOn(features: { appWatch?: (typeof APP_WATCH)[number] } | undefined): boolean {
  return features?.appWatch === "on";
}

/** One account in one bot's hands; `account` is its name for the person, its address where that could be read. */
export interface WatchRow { botId: string; app: string; appName: string; accountId: string; account: string }
/** What the settings list: each watch, and each account a bot that is there for its app could watch. `unchecked`: the
 *  connected accounts could not be read, so some may be missing. */
export interface WatchList { watches: (WatchRow & { id: string })[]; canWatch: WatchRow[]; unchecked?: boolean }
