import { useContext, useEffect, useSyncExternalStore } from "react";

import { PageViewerContext } from "@/lib/cloud-sign-in";
import { useTeamWelcomeRecord } from "@/lib/team-welcome";
import { useInboxReady, useInboxSupport } from "@/state/inbox";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople, useTeamPeopleStatus } from "@/state/team-people";
import { useTeamSide } from "@/state/team-side";
import { useTeamWork } from "../team/work-store";

/** How long MausBot's chat waits for all it opens with, once its messages are there, before it shows what there is. */
export const HOME_WAIT_MS = 1_000;
const NO_CHAT_WAIT_MS = 4_000;

let readyFor: string | null = null;
const listeners = new Set<() => void>();
const settle = (teamId: string) => {
  if (readyFor === teamId) return;
  readyFor = teamId;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Whether MausBot's first words and everything that waits on the person can be drawn, together: all of it is known, or
 * it took too long. True from then on. */
export function useHomeReady(): boolean {
  const teamId = useStoreSelector((state) => state.config?.team?.id ?? "");
  const viewer = useContext(PageViewerContext), { team: chats } = useTeamSide(), record = useTeamWelcomeRecord(teamId || null);
  const people = useTeamPeople(), peopleFailed = useTeamPeopleStatus() === "failed";
  const inbox = useInboxReady(), noInbox = useInboxSupport() === "no", work = useTeamWork();
  const opened = useStoreSelector((state) => state.bots.some((bot) => bot.defaultBot?.person && bot.messages.length > 0));
  const known = Boolean(teamId && viewer && chats?.opened) && record !== undefined
    && Boolean(people || peopleFailed) && (inbox || noInbox) && (work.you !== null || work.failed === true);
  useEffect(() => {
    if (!teamId) return;
    if (known) { settle(teamId); return; }
    const late = setTimeout(() => settle(teamId), opened ? HOME_WAIT_MS : NO_CHAT_WAIT_MS);
    return () => clearTimeout(late);
  }, [teamId, known, opened]);
  return useSyncExternalStore(subscribe, () => readyFor === teamId, () => false);
}
