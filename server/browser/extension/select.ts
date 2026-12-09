// Which of the person's Chromes a turn uses: the one on the computer that sent the turn, then the one whose MausBot sent
// it, then the only one connected. Two at the same rank are never guessed between.
import { routeRank, type DeviceRoutePreference } from "../../device-links.ts";

export const NOT_CONNECTED = "MausBot isn't connected to this place in the person's Chrome right now. Ask them in chat to open MausBot in Chrome and sign in to this place, then try again.";
export const WHICH_CHROME = "The person has MausBot open in more than one Chrome. Ask them in chat to open MausBot in the Chrome you want to use, then try again.";

export type ChromePick<L> = { link: L } | { ambiguous: true } | { none: true };

export function pickChrome<L extends { computerId: string | null; sessionId: string }>(links: readonly L[], prefer: DeviceRoutePreference | null): ChromePick<L> {
  if (!links.length) return { none: true };
  const ranked = links.map((link) => ({ link, rank: routeRank({ computerId: link.computerId, session: link.sessionId }, prefer) }));
  const best = Math.max(...ranked.map((entry) => entry.rank));
  const top = ranked.filter((entry) => entry.rank === best);
  const own = top.length > 1 && prefer?.session ? top.filter((entry) => entry.link.sessionId === prefer.session) : top;
  return own.length === 1 ? { link: own[0]!.link } : { ambiguous: true };
}
