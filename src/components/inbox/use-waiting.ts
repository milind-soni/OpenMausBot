import { useMemo } from "react";

import { useInboxView } from "@/state/inbox";
import { sameItems, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { useTeamWork } from "../team/work-store";
import { waitingOn, type Waiting } from "./waiting";

export function useWaiting(): Waiting[] {
  const view = useInboxView(), needsYou = useTeamPeople()?.needsYou, work = useTeamWork();
  const resting = useStoreSelector((state) => [...state.groups, ...state.bots]
    .flatMap((place) => (place.tasks ?? []).filter((task) => task.activity === "waiting-on-you").map((task) => task.threadId)), sameItems);
  const held = useStoreSelector((state) => state.config?.heldBots);
  // The chat hears an answer the moment it is saved; the list is read again only when the server says it changed.
  const answered = useStoreSelector((state) => (view?.threadId ? state.bots.find((bot) => bot.threadId === view.threadId)?.messages ?? [] : [])
    .filter((message) => message.card?.answered || message.card?.dismissed).map((message) => message.id), sameItems);
  return useMemo(() => waitingOn({ view, needsYou, work: work.byThread.values(), you: work.you, resting: new Set(resting), held: new Set(held) }).filter((one) => !answered.includes(one.id)), [view, needsYou, work, resting, held, answered]);
}

export function useWaitingNames() {
  const bots = useStoreSelector((state) => state.bots), instances = useStoreSelector((state) => state.instances);
  return useMemo(() => ({
    bot: (id: string) => bots.find((bot) => bot.id === id)?.name,
    engine: (id: string) => instances.find((one) => one.instanceId === id)?.displayName,
  }), [bots, instances]);
}
