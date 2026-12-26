import { useContext } from "react";

import { PageViewerContext } from "@/lib/cloud-sign-in";
import { onceReady } from "@/lib/once-ready";
import { useTeamWelcomeRecord } from "@/lib/team-welcome";
import { useInboxReady, useInboxSupport } from "@/state/inbox";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople, useTeamPeopleStatus } from "@/state/team-people";
import { useTeamSide } from "@/state/team-side";
import { useTeamWork } from "../team/work-store";

/** How long MausBot's chat waits for all it opens with, once its messages are there, before it shows what there is. */
export const HOME_WAIT_MS = 1_000;
const NO_CHAT_WAIT_MS = 4_000;

const useOnce = onceReady();

/** Whether the inbox, what bots need and the board have each answered or failed once: only then is it known what waits. */
export function useWaitingKnown(): boolean {
  const people = useTeamPeople(), peopleFailed = useTeamPeopleStatus() === "failed";
  const inbox = useInboxReady(), noInbox = useInboxSupport() === "no", work = useTeamWork();
  return Boolean(people || peopleFailed) && (inbox || noInbox) && (work.you !== null || work.failed === true);
}

/** Whether MausBot's first words and everything that waits on the person can be drawn, together: all of it is known, or
 * it took too long. True from then on. */
export function useHomeReady(): boolean {
  const teamId = useStoreSelector((state) => state.config?.team?.id ?? "");
  const viewer = useContext(PageViewerContext), { team: chats } = useTeamSide(), record = useTeamWelcomeRecord(teamId || null), waiting = useWaitingKnown();
  const opened = useStoreSelector((state) => state.bots.some((bot) => bot.defaultBot?.person && bot.messages.length > 0));
  const known = Boolean(teamId && viewer && chats?.opened) && record !== undefined && waiting;
  return useOnce(teamId, known, opened ? HOME_WAIT_MS : NO_CHAT_WAIT_MS);
}
