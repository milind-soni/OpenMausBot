import { useContext, useState } from "react";

import { openExternalLink } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { PageViewerContext } from "@/lib/cloud-sign-in";
import { t } from "@/lib/i18n";
import { workedEarlier } from "@/lib/onboarding";
import { invitedToTeam, useTeamWelcomeRecord } from "@/lib/team-welcome";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople, useTeamPeopleStatus } from "@/state/team-people";
import { useTeamSide } from "@/state/team-side";
import { nameFromEmail } from "../../../shared/bot-owner";
import { greetingName } from "../../../shared/greeting-name";
import { joinedCorners, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX } from "../chat-bubble";
import { engineReady } from "../EngineLibrary";
import { useHomeReady } from "../inbox/home-ready";
import { useTeamInviteLink } from "../InvitePeople";
import { firstChatLines, readyBots } from "./first-chat";
import { teamList } from "./list";
import { HEADER_BUTTON } from "./look";

/** A person's own MausBot's first words on their team, drawn from who they are and what they can use there. `answered`: they
 * wrote after it, so what it offers goes. */
export function TeamIntro({ botId, messageId, answered }: { botId: string; messageId: string; answered: boolean }) {
  const state = useStoreSelector((s) => ({
    bots: s.bots, members: s.departmentMeta.members, team: s.config?.team, name: s.config?.profile?.name,
    noAi: s.instances.length > 0 && !s.instances.some((instance) => engineReady(instance) || instance.snapshot.busy || (workedEarlier(instance) && instance.snapshot.authenticated !== false)),
  }), sameFields);
  const dispatch = useStoreDispatch();
  const viewer = useContext(PageViewerContext);
  const people = useTeamPeople(), peopleStatus = useTeamPeopleStatus();
  const { team: chats } = useTeamSide();
  const record = useTeamWelcomeRecord(state.team?.id ?? null);
  const invite = useTeamInviteLink();
  const [asked, setAsked] = useState(false);
  const bot = state.bots.find((candidate) => candidate.id === botId);
  const ready = useHomeReady();
  if (!ready) return <div data-team-intro="" aria-busy="true" className="min-h-24" />;
  if (!viewer || !chats?.opened || record === undefined || (!people && peopleStatus !== "failed") || !bot || !state.team) return null;

  const me = chats.person ?? null;
  const { rows } = teamList({ bots: state.bots, groups: [], directs: [], team: chats, viewer: me, admin: !chats.member, members: state.members, selectedId: null, everyone: false }, true);
  const named = (email: string) => greetingName(people?.people.find((person) => person.email === email)?.name) || nameFromEmail(email);
  const owner = people?.people.find((person) => person.role === "owner");
  const invitedHere = people?.me ? people.me.role !== "owner" : Boolean(chats.member) || invitedToTeam(viewer);
  const lines = firstChatLines({
    bot: bot.name, team: state.team.name, person: greetingName(state.name), invited: invitedHere,
    inviter: record?.invitedBy && record.invitedBy !== me ? named(record.invitedBy) : "",
    ready: readyBots(rows), ...(state.noAi ? { aiWaitsFor: owner ? named(owner.email) : "" } : {}),
  });
  const alone = (people?.people.length ?? 0) === 1;
  const offers = answered || invitedHere || state.noAi ? [] : [
    ...(rows.some((row) => row.kind === "bot" && !row.bot.defaultBot) ? [] : [{ key: "bot", label: t("teamHome.makeBot"), open: () => dispatch({ type: "newBot" as const }) }]),
    ...(invite && alone && !asked ? [{ key: "people", label: t("sidebar.invitePeople"), open: () => { setAsked(true); void openExternalLink(invite); } }] : []),
  ];
  return (
    <div data-team-intro={messageId} className="flex w-full flex-col items-start gap-1">
      {lines.map((line, index) => (
        <p key={index} dir="auto" data-helper-line={index}
          className={cn("w-fit [overflow-wrap:anywhere] [text-wrap:pretty]", SIMPLE_BUBBLE_MAX, SIMPLE_BOT_BUBBLE, joinedCorners("start", { above: index > 0, below: index < lines.length - 1 }))}>{line}</p>
      ))}
      {offers.length > 0 && (
        <div data-team-offers="" className="mt-2 flex flex-wrap gap-2">
          {offers.map((offer) => <button key={offer.key} type="button" data-team-offer={offer.key} onClick={offer.open} className={HEADER_BUTTON}>{offer.label}</button>)}
        </div>
      )}
    </div>
  );
}
