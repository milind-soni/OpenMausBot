import { onceReady } from "@/lib/once-ready";
import { useDirectChatsLoader } from "./direct-chats";
import { useTeamPeopleKnown } from "./team-people";

/** How long the team's list waits for the people and the talks with them, which are read after its bots: a row that comes
 * in later pushes down the one somebody is about to press. */
export const LIST_WAIT_MS = 600;
const useOnce = onceReady();

/** Keeps the person's talks with colleagues read while `on`, and says whether the list can be drawn whole. */
export function useTeamListReady(on: boolean, teamId: string): boolean {
  const read = useDirectChatsLoader(on), known = useTeamPeopleKnown();
  return useOnce(on ? teamId : "", read && known, LIST_WAIT_MS);
}
