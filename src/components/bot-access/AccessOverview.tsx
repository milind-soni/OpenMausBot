import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronLeft, Search, UserPlus } from "lucide-react";

import { GRANTED_LEVELS, higherLevel, levelRank, sharedLevel, type BotAccessChange, type BotAccessLevel, type GrantedLevel } from "../../../shared/bot-access";
import type { DepartmentMetaSnapshot } from "../../../shared/departments";
import { QuietMenu, choiceItem } from "./ShareControls";
import { botOwner } from "../../../shared/bot-owner";
import { openExternalLink } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { type Bot } from "@/state/store";
import { ownerOf, useTeamPeople, type TeamPeople, type TeamPerson } from "@/state/team-people";
import { BotAvatar } from "../Avatar";
import { useTeamInviteLink } from "../InvitePeople";
import { PersonFace } from "../TeamOwner";
import { accessOfBot, changeAccess, undoAccess, withPerson, type AccessChange } from "./access";
import { UndoToast, useTeamName } from "./ShareBotButton";
import { ShareBotDialog } from "./ShareBotDialog";
import { PeopleStack } from "./PeopleStack";
import { useStoreSelector } from "@/state/store-select";

type Change = AccessChange & { botId: string };
type Listing = "bot" | "person";

const ROW = "flex w-full min-w-0 items-center gap-3 px-3 py-2 text-start";
const LIST = "flex flex-col divide-y divide-hairline/30 overflow-hidden rounded-xl border border-hairline/40 bg-card";

/** The team's bots a person shares: each person's own MausBot is theirs alone and stays out. */
export const sharedBots = (bots: readonly Bot[]): Bot[] =>
  bots.filter((bot) => !bot.hidden && !bot.defaultBot?.person).sort((a, b) => a.name.localeCompare(b.name));

type Members = DepartmentMetaSnapshot["members"];

function departmentGrant(bot: Bot, email: string, members: Members): BotAccessLevel {
  if (!bot.section || bot.defaultBot) return "none";
  const roster = members?.[bot.section.trim()] ?? [];
  const matches = roster.filter(entry => entry.email?.trim().toLowerCase() === email);
  return matches.some(entry => entry.lead) ? "edit" : matches.length ? "chat" : "none";
}

const hasAccess = (bot: Bot, email: string, members: Members) =>
  botOwner(bot) === email || sharedLevel(accessOfBot(bot), email) !== "none" || departmentGrant(bot, email, members) !== "none";

const ownerLine = (bot: Bot, team: TeamPeople): string => {
  const owner = ownerOf(bot, team);
  return owner ? t("lookedAfter.line", { name: owner.name }) : t("lookedAfter.nobody");
};

const includes = (wanted: string, ...parts: Array<string | undefined>): boolean => parts.some((part) => part?.toLowerCase().includes(wanted));

export function AccessOverview() {
  const membersByDepartment = useStoreSelector(s => s.departmentMeta?.members);
  const allBots = useStoreSelector((s) => s.bots);
  const team = useTeamPeople();
  const teamName = useTeamName();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [listing, setListing] = useState<Listing>("bot");
  const [query, setQuery] = useState("");
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [personEmail, setPersonEmail] = useState<string | null>(null);
  const cameFrom = useRef<string | null>(null);
  const [change, setChange] = useState<Change | null>(null);
  const [error, setError] = useState("");
  const settled = useCallback(() => setChange(null), []);
  useEffect(() => {
    if (personEmail || !cameFrom.current) return;
    [...(rootRef.current?.querySelectorAll<HTMLElement>("[data-access-person]") ?? [])].find((row) => row.dataset.accessPerson === cameFrom.current)?.focus();
    cameFrom.current = null;
  }, [personEmail]);
  if (!team || !teamName) return null;
  const members = team.people.filter((person) => person.role === "member").sort((a, b) => a.name.localeCompare(b.name));
  const bots = sharedBots(allBots);
  const sharing = sharingId ? bots.find((bot) => bot.id === sharingId) : undefined;
  const changed = change ? allBots.find((bot) => bot.id === change.botId) : undefined;
  const person = personEmail ? members.find((member) => member.email === personEmail) : undefined;
  const wanted = query.trim().toLowerCase();

  const apply = async (bot: Bot, set: BotAccessChange, text: string) => {
    setError("");
    const before = accessOfBot(bot);
    try {
      await changeAccess(bot.id, set);
      setChange({ botId: bot.id, change: set, before, text });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <div ref={rootRef} className="flex min-w-0 flex-col gap-3" data-access-overview>
      {person ? (
        <PersonBots person={person} bots={bots.filter((bot) => hasAccess(bot, person.email, membersByDepartment))} team={team} teamName={teamName} apply={apply}
          onBack={() => { cameFrom.current = person.email; setPersonEmail(null); }} />
      ) : <>
        <p className="ps-4 text-[13px] leading-relaxed text-ink-secondary">{t("botAccess.overview.introUse", { team: teamName })} {t("botAccess.overview.ownBot")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[180px] flex-1">
            <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
            <input type="search" value={query} data-access-search aria-label={t(listing === "bot" ? "botAccess.overview.searchBots" : "botAccess.overview.searchPeople")}
              placeholder={t(listing === "bot" ? "botAccess.overview.searchBots" : "botAccess.overview.searchPeople")}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape" && query) { event.preventDefault(); setQuery(""); } }}
              className="w-full rounded-lg border border-hairline/50 bg-transparent py-1.5 pe-2.5 ps-8 text-[13px] text-ink placeholder:text-ink-secondary focus:border-focus focus:outline-none" />
          </div>
          <div role="group" aria-label={t("botAccess.overview.listBy")} className="flex shrink-0 rounded-full bg-raised/70 p-0.5">
            {(["bot", "person"] as const).map((entry) => (
              <button key={entry} type="button" aria-pressed={listing === entry} data-access-listing={entry} onClick={() => { setListing(entry); setQuery(""); }}
                className={cn("rounded-full px-3 py-1 text-[13px] leading-[18px]", listing === entry ? "bg-menu font-medium text-ink shadow-sm" : "text-ink-secondary hover:text-ink")}>
                {t(entry === "bot" ? "botAccess.overview.byBot" : "botAccess.overview.byPerson")}
              </button>
            ))}
          </div>
        </div>
        {listing === "bot"
          ? <BotList bots={bots.filter((bot) => !wanted || includes(wanted, bot.name, ownerOf(bot, team)?.name, botOwner(bot) ?? undefined))} anyBots={bots.length > 0} team={team} onOpen={setSharingId} />
          : <PeopleList people={members.filter((member) => !wanted || includes(wanted, member.name, member.email))} anyPeople={members.length > 0} bots={bots} onOpen={setPersonEmail} />}
        <p className="ps-4 text-[12px] text-ink-secondary">{t("botAccess.admins")}</p>
      </>}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      {sharing && <ShareBotDialog bot={sharing} teamName={teamName} onClose={() => setSharingId(null)}
        onChanged={(next) => setChange({ botId: sharing.id, ...next })} />}
      {change && changed && <UndoToast key={JSON.stringify(change)} text={change.text} onUndo={() => undoAccess(changed, change)} onDone={settled} />}
    </div>
  );
}

function BotList({ bots, anyBots, team, onOpen }: { bots: Bot[]; anyBots: boolean; team: TeamPeople; onOpen: (id: string) => void }) {
  if (!anyBots) return <p className="text-[13px] text-ink-secondary">{t("botAccess.overview.noBots")}</p>;
  if (!bots.length) return <p className="text-[13px] text-ink-secondary">{t("botAccess.overview.noBotMatch")}</p>;
  return (
    <ul className={LIST}>
      {bots.map((bot) => {
        const access = accessOfBot(bot);
        const owner = botOwner(bot);
        return (
          <li key={bot.id} className="min-w-0">
            <button type="button" aria-haspopup="dialog" data-access-row={bot.id} onClick={() => onOpen(bot.id)} className={cn(ROW, "hover:bg-ink/[0.06] focus-visible:bg-ink/[0.06] focus-visible:outline-none")}>
              <BotAvatar bot={bot} size={32} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] leading-[18px] text-ink">{bot.name}</span>
                <span className="block truncate text-[12px] leading-4 text-ink-secondary">{ownerLine(bot, team)}</span>
              </span>
              <span className="min-w-0 max-w-[40%] truncate text-[13px] text-ink-secondary" data-access-summary>{access.everyone === "none" ? t("botAccess.onlyAdded") : t("botAccess.overview.everyoneUses")}</span>
              <PeopleStack entries={Object.keys(access.people).filter((entry) => entry !== owner)} team={team} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** A team of admins alone: who could be here, and the way to bring them in. */
function NoPeople() {
  const invite = useTeamInviteLink();
  return (
    <div data-access-no-people="" className="flex flex-col items-start gap-3">
      <p className="text-[13px] text-ink-secondary">{t("botAccess.overview.noPeople")}</p>
      {invite && (
        <button type="button" data-access-invite="" onClick={() => void openExternalLink(invite)} className="ui-button gap-1.5">
          <UserPlus size={16} aria-hidden="true" />{t("sidebar.invitePeople")}<ArrowUpRight size={12} aria-hidden="true" className="text-ink-tertiary" />
        </button>
      )}
    </div>
  );
}

function PeopleList({ people, anyPeople, bots, onOpen }: { people: TeamPerson[]; anyPeople: boolean; bots: Bot[]; onOpen: (email: string) => void }) {
  const members = useStoreSelector(s => s.departmentMeta?.members);
  if (!anyPeople) return <NoPeople />;
  if (!people.length) return <p className="text-[13px] text-ink-secondary">{t("botAccess.noMatch")}</p>;
  return (
    <ul className={LIST}>
      {people.map((person) => {
        const count = bots.filter((bot) => hasAccess(bot, person.email, members)).length;
        return (
          <li key={person.email} className="min-w-0">
            <button type="button" data-access-person={person.email} onClick={() => onOpen(person.email)} className={cn(ROW, "hover:bg-ink/[0.06] focus-visible:bg-ink/[0.06] focus-visible:outline-none")}>
              <PersonFace person={person} size={32} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] leading-[18px] text-ink">{person.name}</span>
                <span className="block truncate text-[12px] leading-4 text-ink-secondary">{person.email}</span>
              </span>
              <span className="shrink-0 text-[13px] text-ink-secondary">{count === 1 ? t("botAccess.overview.botCount.one") : t("botAccess.overview.botCount.other", { count })}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function PersonBots({ person, bots, team, teamName, apply, onBack }: {
  person: TeamPerson; bots: Bot[]; team: TeamPeople; teamName: string;
  apply: (bot: Bot, change: BotAccessChange, text: string) => Promise<void>; onBack: () => void;
}) {
  return (
    <>
      <div>
        <button type="button" autoFocus data-access-back onClick={onBack} className="-ms-2 flex items-center gap-1 rounded-md px-2 py-1 text-[13px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink">
          <ChevronLeft size={14} aria-hidden="true" className="rtl:-scale-x-100" />{t("botAccess.overview.allPeople")}
        </button>
      </div>
      <div className="flex min-w-0 items-center gap-3 px-3">
        <PersonFace person={person} size={32} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-medium leading-[18px] text-ink">{person.name}</span>
          <span className="block truncate text-[12px] leading-4 text-ink-secondary">{person.email}</span>
        </span>
      </div>
      {bots.length === 0 ? <p className="px-3 text-[13px] text-ink-secondary">{t("botAccess.overview.noBotsForPerson", { name: person.name })}</p> : (
        <ul className={LIST}>
          {bots.map((bot) => <PersonBotRow key={bot.id} bot={bot} person={person} team={team} teamName={teamName} apply={apply} />)}
        </ul>
      )}
    </>
  );
}

function PersonBotRow({ bot, person, team, teamName, apply }: {
  bot: Bot; person: TeamPerson; team: TeamPeople; teamName: string; apply: (bot: Bot, change: BotAccessChange, text: string) => Promise<void>;
}) {
  const access = accessOfBot(bot);
  const owns = botOwner(bot) === person.email;
  const own = access.people[person.email];
  const members = useStoreSelector(s => s.departmentMeta?.members);
  const department = departmentGrant(bot, person.email, members);
  const cleared = withPerson(access, person.email, null);
  const inherited = higherLevel(sharedLevel(cleared, person.email), department);
  const level = higherLevel(inherited, own ?? "none");
  const label = (value: GrantedLevel) => t(value === "edit" ? "botAccess.editShare" : value === "chat" ? "botAccess.chat" : "botAccess.view");
  const [busy, setBusy] = useState(false);
  const grant = async (value: GrantedLevel | null) => {
    if (busy || value === own || !team.admin || bot.yourAccess !== "edit" || owns) return;
    setBusy(true);
    try {
      await apply(bot, { people: { [person.email]: value } },
        t(!value && inherited === "none" ? "botAccess.overview.toastRemoved" : "botAccess.updated", { bot: bot.name, name: person.name }));
    } finally { setBusy(false); }
  };
  const choices = GRANTED_LEVELS.filter(value => levelRank(value) > levelRank(inherited))
    .map(value => choiceItem(value, label(value), value === level, () => void grant(value), { disabled: busy }));
  if (inherited !== "none" && (own || choices.length)) {
    choices.unshift(choiceItem("default", t("botAccess.useDefault", { level: label(inherited) }),
      !own, () => void grant(null), { disabled: busy || !own }));
  } else if (own) {
    choices.push(choiceItem("remove", t("botAccess.remove"), false, () => void grant(null), { disabled: busy, separatorBefore: true }));
  }
  return (
    <li className={ROW} data-access-person-bot={bot.id}>
      <BotAvatar bot={bot} size={32} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] leading-[18px] text-ink">{bot.name}</span>
        <span className="block truncate text-[12px] leading-4 text-ink-secondary">{!owns && department !== "none" && department === level ? bot.section : !owns && level === access.everyone ? t("botAccess.everyoneUse", { team: teamName }) : ownerLine(bot, team)}</span>
      </span>
      <span className="min-w-0 shrink-0 text-[13px] text-ink-secondary">
        {owns ? <span className="px-2">{t("lookedAfter.owner")}</span> : level === "none" ? null :
          choices.length && team.admin && bot.yourAccess === "edit" ?
            <QuietMenu label={t("botAccess.grantFor", { name: person.name, bot: bot.name })} shown={label(level)} items={choices} /> :
            <span className="px-2">{label(level)}</span>}
      </span>
    </li>
  );
}
