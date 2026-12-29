// A bot's browser when it is the person's own Chrome through MausBot: a My Chrome (MausBot) profile, or for one turn the
// person sent from MausBot's side panel, the Chrome they sent it from.
import type { BrowserProfile } from "../browser/config.ts";
import type { ExtensionEngine } from "../browser/extension/engine.ts";

/** Not a configured profile: the person's Chrome through MausBot for one turn sent from its side panel. */
export const TURN_CHROME_PROFILE = "@mausbot-turn";
const CHROME_TURNS_KEPT = 2_000;

/** The person's own Chrome through MausBot, where this place lends it: a My Chrome (MausBot) profile's calls run there.
 * `connected`: some Chrome has MausBot linked to this place now. */
export interface MausBotBrowser {
  engine: Pick<ExtensionEngine, "agentRpc">;
  available(): boolean;
  connected(): boolean;
  /** The person sent this turn from MausBot's side panel, over a session whose Chrome is linked now. */
  fromChrome?(turn: { threadId: string; generation: string }): boolean;
}

/** `profiles()`: the configured browser profiles; `profileIdOf`: a bot's profile setting as a profile id. */
export function createMausBotProfiles(deps: { profiles(): readonly Pick<BrowserProfile, "id" | "browser">[] | undefined; profileIdOf(profile: string | undefined): string | undefined; mausbot?: MausBotBrowser }) {
  const sentFromChrome = new Map<string, boolean>();
  /** A My Chrome (MausBot) profile: its calls run in the person's own Chrome over MausBot's browser link. */
  function usesMausBot(profile: string | undefined): boolean {
    if (profile === TURN_CHROME_PROFILE) return true;
    const profileId = deps.profileIdOf(profile);
    return Boolean(profileId) && deps.profiles()?.some((candidate) => candidate.id === profileId && candidate.browser === "mausbot") === true;
  }
  /** A turn the person sent from MausBot's side panel runs in their own Chrome, whatever browser the bot has elsewhere;
   * decided once per turn, so a link that drops mid-turn never swaps the browser under the turn's later calls. */
  function turnBrowserProfile(profile: string | undefined, turn: { threadId: string; generation: string } | undefined): string | undefined {
    if (!turn || usesMausBot(profile)) return profile;
    const key = `${turn.threadId}\n${turn.generation}`;
    let inChrome = sentFromChrome.get(key);
    if (inChrome === undefined) {
      inChrome = deps.mausbot?.available() === true && deps.mausbot.fromChrome?.(turn) === true;
      sentFromChrome.set(key, inChrome);
      if (sentFromChrome.size > CHROME_TURNS_KEPT) sentFromChrome.delete(sentFromChrome.keys().next().value!);
    }
    return inChrome ? TURN_CHROME_PROFILE : profile;
  }
  return { usesMausBot, turnBrowserProfile };
}
