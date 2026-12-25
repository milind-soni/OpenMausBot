import { useEffect, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";

import { openExternalLink, teamAdminPage } from "@/lib/app-links";
import { isEveryBotPaused, isPausedHere, setEveryBotPaused } from "@/lib/bot-pause";
import { t } from "@/lib/i18n";
import { useTeamPagePart } from "@/lib/team-page";
import { openTeamSheet } from "@/lib/team-sheets";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { ownerOf, retryTeamPeople, useTeamPeople, useTeamPeopleStatus, type TeamPeople } from "@/state/team-people";
import { useTeamInviteLink } from "../InvitePeople";
import { PersonFace } from "../TeamOwner";
import { BotFace } from "./BotFace";
import { HEADER_BUTTON, PAGE_COLUMN } from "./look";
import { Sheet } from "./Sheet";
import { inOrder, money, ownedBy, reachOf, sharedWith, spentBy, teamBots, type DepartmentMembers } from "./team-page-data";
import { TeamHeader } from "./TeamHeader";
import { TeamHistory } from "./TeamHistory";
import { FailedLine, failureOf, Folded, PageGroup, PageRow, type Failure } from "./TeamPageRow";
import { TeamPersonSheet } from "./TeamPersonSheet";
import { EveryBotRow, MemberRules } from "./TeamRulesGroup";
import { TeamSpending } from "./TeamSpending";
import { useTeamUsage, type TeamUsage } from "./use-team-usage";

export function TeamPage() {
  const team = useTeamPeople(), missing = useTeamPeopleStatus() === "failed";
  const invite = useTeamInviteLink();
  return (
    <main data-team-page="" aria-label={t("teamHome.title")} className="flex min-w-0 flex-1 flex-col bg-app text-ink">
      <TeamHeader end={invite ? <button type="button" className={HEADER_BUTTON} onClick={() => void openExternalLink(invite)}>{t("sidebar.invitePeople")}</button> : undefined}>
        <h1 className="truncate text-[15px] leading-5">{t("teamHome.title")}</h1>
      </TeamHeader>
      {team?.admin && <Groups team={team} />}
      {!team && missing && <div className={PAGE_COLUMN}><FailedLine failure={{ text: t("share.loadFailed"), again: retryTeamPeople }} className="pt-4" /></div>}
    </main>
  );
}

function Groups({ team }: { team: TeamPeople }) {
  const bots = teamBots(useStoreSelector((state) => state.bots)), members = useStoreSelector((state) => state.departmentMeta.members);
  const place = useStoreSelector((state) => state.config?.team);
  const usage = useTeamUsage();
  const page = useRef<HTMLDivElement>(null);
  const [part, arrived] = useTeamPagePart();
  const ready = usage.usage !== null || usage.failed;
  useEffect(() => {
    if (!part || !ready) return;
    page.current?.querySelector(`[data-team-part="${part}"]`)?.scrollIntoView({ block: "start" });
    arrived();
  }, [part, ready, arrived]);
  const website = teamAdminPage(place);
  return (
    <div ref={page} className="settings-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <div className={`${PAGE_COLUMN} flex flex-col gap-8 pb-16 pt-4`}>
        <People team={team} bots={bots} members={members} usage={usage} />
        <TeamSpending {...usage} />
        {bots.length > 0 && <Bots team={team} bots={bots} members={members} />}
        <PageGroup>
          <MemberRules />
          {website && <PageRow name={t("teamHome.website")} line={t("teamHome.website.line")} data-team-website="" onPress={() => void openExternalLink(website)}
            end={<ArrowUpRight size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary" />} />}
          <TeamHistory people={team.people} />
        </PageGroup>
      </div>
    </div>
  );
}

const ROLE = { owner: "sidebar.menu.role.owner", admin: "sidebar.menu.role.admin" } as const;
const botCount = (count: number) => (count === 0 ? t("teamHome.person.noBots") : count === 1 ? t("botAccess.overview.botCount.one") : t("botAccess.overview.botCount.other", { count }));

function People({ team, bots, members, usage: { usage } }: { team: TeamPeople; bots: readonly Bot[]; members: DepartmentMembers; usage: TeamUsage }) {
  const [shown, setShown] = useState<string | null>(null);
  const person = team.people.find((one) => one.email === shown);
  const yours = ownedBy(useStoreSelector((state) => state.bots), team.me?.email ?? "").length > 0 && team.people.length > 1;
  const names = team.people.map((one) => one.name);
  const spent = team.people.some((one) => spentBy(usage, one.email) !== null);
  return (
    <PageGroup label={t("teamHome.people")} end={spent ? t("teamHome.spending.month") : undefined} data-team-part="people">
      <Folded all={inOrder(team.people)}>
        {(one) => {
          const usd = spentBy(usage, one.email);
          const what = one.role in ROLE ? t(ROLE[one.role as keyof typeof ROLE]) : botCount(bots.filter((bot) => reachOf(bot, one.email, members).level !== "none").length);
          const you = one.email === team.me?.email;
          return <PageRow key={one.email} data-team-person={one.email} face={<PersonFace person={one} size={36} />} name={you ? t("botAccess.you", { name: one.name }) : one.name}
            line={names.indexOf(one.name) !== names.lastIndexOf(one.name) ? `${what} · ${one.email}` : what} end={usd === null ? undefined : money(usd)} onPress={you && !yours ? undefined : () => setShown(one.email)} />;
        }}
      </Folded>
      {person && <TeamPersonSheet key={person.email} person={person} team={team} onClose={() => setShown(null)} />}
    </PageGroup>
  );
}

function Bots({ team, bots, members }: { team: TeamPeople; bots: readonly Bot[]; members: DepartmentMembers }) {
  const config = useStoreSelector((state) => state.config);
  return (
    <PageGroup label={t("teamHome.bots")} data-team-part="bots">
      <Folded all={bots}>
        {(bot) => <PageRow key={bot.id} data-team-bot={bot.id} face={<BotFace bot={bot} />} name={bot.name} title={bot.name}
          line={ownerOf(bot, team)?.name ?? t("teamHome.bots.noOwner")} end={isPausedHere(config, "bot", bot.id) ? t("pause.badge") : sharedWith(bot, members)} onPress={() => openTeamSheet({ kind: "share", botId: bot.id })} />}
      </Folded>
      <EveryBotRow />
      <PauseAll />
    </PageGroup>
  );
}

function PauseAll() {
  const paused = useStoreSelector((state) => isEveryBotPaused(state.config));
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const set = (next: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    void setEveryBotPaused(next).then(() => setAsking(false), (cause) => setFailure(failureOf(cause, t("share.failed"), () => set(next)))).finally(() => setBusy(false));
  };
  return (
    <>
      <PageRow name={t(paused ? "teamHome.pause.on" : "teamHome.pause")} data-team-pause={String(paused)} end={paused ? <span className="shrink-0 text-[15px] leading-5 text-ink">{t("teamHome.pause.resume")}</span> : undefined}
        onPress={() => (paused ? set(false) : setAsking(true))} />
      {!asking && <FailedLine failure={failure} />}
      {asking && (
        <Sheet title={t("teamHome.pause.title")} onClose={() => setAsking(false)} action={{ label: t("teamHome.pause.action"), onPress: () => set(true), disabled: busy }} data={{ "data-team-pause-sheet": "" }}>
          <p className="text-center text-[15px] leading-[22px] text-ink-secondary">{t("teamHome.pause.body")}</p>
          <FailedLine failure={failure} className="mt-3 text-center" />
        </Sheet>
      )}
    </>
  );
}
