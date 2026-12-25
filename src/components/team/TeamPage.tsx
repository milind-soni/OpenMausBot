import { useEffect, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";

import { openExternalLink, teamAdminPage } from "@/lib/app-links";
import { isEveryBotPaused, isPausedHere, setEveryBotPaused } from "@/lib/bot-pause";
import { t } from "@/lib/i18n";
import { useReady } from "@/lib/once-ready";
import { useTeamPagePart } from "@/lib/team-page";
import { openTeamSheet } from "@/lib/team-sheets";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { ownerOf, retryTeamPeople, useTeamPeople, useTeamPeopleStatus, type TeamPeople } from "@/state/team-people";
import { useTeamInviteLink } from "../InvitePeople";
import { PersonFace } from "../TeamOwner";
import { BotFace } from "./BotFace";
import { ListPage, LoadingRows } from "./ListPage";
import { HEADER_BUTTON } from "./look";
import { Sheet } from "./Sheet";
import { bySpending, money, ownedBy, reachOf, sharedWith, spentBy, teamBots, twinAddress, type DepartmentMembers, type UsageByPerson } from "./team-page-data";
import { TeamHistory } from "./TeamHistory";
import { FailedLine, failureOf, Folded, PageGroup, PageRow, showPart, type Failure } from "./TeamPageRow";
import { TeamPersonSheet } from "./TeamPersonSheet";
import { EveryBotRow, MemberRules } from "./TeamRulesGroup";
import { TeamSpending } from "./TeamSpending";
import { useTeamUsage } from "./use-team-usage";

/** How long the page waits for the amounts: they decide who comes first and how many rows stand under Spending. */
const USAGE_WAIT_MS = 2_000;

export function TeamPage() {
  const team = useTeamPeople(), missing = useTeamPeopleStatus() === "failed";
  const invite = useTeamInviteLink();
  return (
    <ListPage data-team-page="" title={t("teamHome.title")} end={invite ? <button type="button" className={HEADER_BUTTON} onClick={() => void openExternalLink(invite)}>{t("sidebar.invitePeople")}</button> : undefined}>
      {team?.admin && <Groups team={team} />}
      {!team && missing && <FailedLine failure={{ text: t("share.loadFailed"), again: retryTeamPeople }} />}
    </ListPage>
  );
}

function Groups({ team }: { team: TeamPeople }) {
  const bots = teamBots(useStoreSelector((state) => state.bots)), members = useStoreSelector((state) => state.departmentMeta.members);
  const place = useStoreSelector((state) => state.config?.team);
  const usage = useTeamUsage();
  const page = useRef<HTMLDivElement>(null);
  const [part, arrived] = useTeamPagePart();
  const known = usage.usage !== null || usage.failed, whole = useReady(known, USAGE_WAIT_MS);
  useEffect(() => {
    if (!part || !known) return;
    const asked = page.current?.querySelector<HTMLElement>(`[data-team-part="${part}"]`);
    if (asked) showPart(asked);
    arrived();
  }, [part, known, arrived]);
  const website = teamAdminPage(place);
  if (!whole) return <PageGroup label={t("teamHome.people")}><LoadingRows label={t("teamHome.people")} count={Math.min(team.people.length, 8)} /></PageGroup>;
  return (
    <div ref={page} className="flex flex-col gap-8">
      <People team={team} bots={bots} members={members} usage={usage.usage} />
      <TeamSpending {...usage} />
      <PageGroup>
        {bots.length > 0 && <PauseAll />}
        <TeamHistory people={team.people} />
        <MemberRules />
        {bots.length > 0 && <EveryBotRow />}
        {website && <PageRow name={t("teamHome.website")} line={t("teamHome.website.line")} data-team-website="" onPress={() => void openExternalLink(website)}
          end={<ArrowUpRight size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary" />} />}
      </PageGroup>
      {bots.length > 0 && <Bots team={team} bots={bots} members={members} />}
    </div>
  );
}

const ROLE = { owner: "sidebar.menu.role.owner", admin: "sidebar.menu.role.admin" } as const;
const botCount = (count: number) => (count === 0 ? t("teamHome.person.noBots") : count === 1 ? t("botAccess.overview.botCount.one") : t("botAccess.overview.botCount.other", { count }));

function People({ team, bots, members, usage }: { team: TeamPeople; bots: readonly Bot[]; members: DepartmentMembers; usage: UsageByPerson | null }) {
  const [orderedBy] = useState(usage);
  const [shown, setShown] = useState<string | null>(null);
  const person = team.people.find((one) => one.email === shown);
  const yours = ownedBy(useStoreSelector((state) => state.bots), team.me?.email ?? "").length > 0 && team.people.length > 1;
  const spent = team.people.some((one) => spentBy(usage, one.email) !== null);
  return (
    <PageGroup label={t("teamHome.people")} end={spent ? t("teamHome.spending.month") : undefined} data-team-part="people">
      <Folded all={bySpending(team.people, orderedBy)}>
        {(one) => {
          const usd = spentBy(usage, one.email);
          const what = one.role in ROLE ? t(ROLE[one.role as keyof typeof ROLE]) : botCount(bots.filter((bot) => reachOf(bot, one.email, members).level !== "none").length);
          const you = one.email === team.me?.email;
          return <PageRow key={one.email} data-team-person={one.email} face={<PersonFace person={one} size={36} />} name={you ? t("botAccess.you", { name: one.name }) : one.name}
            line={[what, twinAddress(one, team.people)].filter(Boolean).join(" · ")} end={usd === null ? undefined : money(usd)} onPress={you && !yours ? undefined : () => setShown(one.email)} />;
        }}
      </Folded>
      {person && <TeamPersonSheet key={person.email} person={person} team={team} onClose={() => setShown(null)} />}
    </PageGroup>
  );
}

function Bots({ team, bots, members }: { team: TeamPeople; bots: readonly Bot[]; members: DepartmentMembers }) {
  const config = useStoreSelector((state) => state.config);
  const madeBy = (bot: Bot) => {
    const owner = ownerOf(bot, team);
    return owner ? [owner.name, twinAddress(owner, team.people)].filter(Boolean).join(" · ") : t("teamHome.bots.noOwner");
  };
  return (
    <PageGroup label={t("teamHome.bots")} data-team-part="bots">
      <Folded all={bots}>
        {(bot) => <PageRow key={bot.id} data-team-bot={bot.id} face={<BotFace bot={bot} />} name={bot.name} title={bot.name}
          line={madeBy(bot)} end={isPausedHere(config, "bot", bot.id) ? t("pause.badge") : sharedWith(bot, members)} onPress={() => openTeamSheet({ kind: "share", botId: bot.id })} />}
      </Folded>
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
