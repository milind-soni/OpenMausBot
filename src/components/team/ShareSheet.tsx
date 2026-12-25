import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { atLeast, type BotAccessLevel, type GrantedLevel } from "../../../shared/bot-access";
import { cn } from "@/lib/cn";
import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { useTeamRule } from "@/lib/team-rules";
import { TOUCH_SCREEN, useMediaQuery } from "@/lib/use-media-query";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { mayChangeOwner, ownerOf, retryTeamPeople, useTeamPeople, useTeamPeopleStatus, type TeamPeople, type TeamPerson } from "@/state/team-people";
import { addableDepartments, addablePeople, bestMatches, canShare, departmentSize, levelWhenAdded, listedEntries, mayMoveDepartment, nameOf, personOf } from "../bot-access/access";
import { AccessAsks } from "../bot-access/AccessAsks";
import { AddPeopleField, peopleCount, type Suggestion } from "../bot-access/AddPeopleField";
import { useTeamName } from "../bot-access/ShareBotButton";
import { choiceItem, EntryFace, PeopleFace, SHEET_ROW } from "../bot-access/ShareControls";
import { useBotSharing, type SharingFailure } from "../bot-access/use-bot-sharing";
import { useTeamInviteLink } from "../InvitePeople";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { ROW_LINE, ROW_NAME } from "./look";
import { Sheet } from "./Sheet";

const LEVEL = { none: "share.level.none", view: "share.level.view", chat: "share.level.chat", edit: "share.level.edit" } as const;
const EVERYONE = ["none", "view", "chat", "edit"] as const satisfies readonly BotAccessLevel[];

/** Who may use a bot, and who may change it. Every choice is saved as it is made. */
export function ShareSheet({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const team = useTeamPeople();
  const shares = canShare(bot) && !bot.defaultBot?.person;
  useEffect(() => { if (!shares) onClose(); }, [shares, onClose]);
  if (!shares) return null;
  return team ? <Sharing bot={bot} team={team} onClose={onClose} />
    : <Sheet title={t("botAccess.title", { bot: bot.name })} onClose={onClose} data={{ "data-share-sheet": bot.id }}><PeopleMissing /></Sheet>;
}

function PeopleMissing() {
  const failed = useTeamPeopleStatus() === "failed";
  return <div className="flex min-h-40 items-center justify-center">{failed && <Failed failure={{ text: t("share.loadFailed"), again: retryTeamPeople }} />}</div>;
}

function Failed({ failure }: { failure: SharingFailure }) {
  return (
    <p role="alert" className="text-[14px] leading-5 text-ink-secondary">
      {failure.text}{failure.again && <> <button type="button" onClick={failure.again} className="text-ink underline underline-offset-2">{t("common.tryAgain")}</button></>}
    </p>
  );
}

function Sharing({ bot, team, onClose }: { bot: Bot; team: TeamPeople; onClose: () => void }) {
  const teamName = useTeamName() ?? "", invite = useTeamInviteLink();
  const members = useStoreSelector((state) => state.departmentMeta.members);
  const opens = useTeamRule("shareWithEveryone");
  const { access, owner, department, failure, setPerson, setEveryone, setDepartment, setOwner } = useBotSharing(bot, team.admin);
  const [added, setAdded] = useState<readonly string[]>([]);
  const [kept, setKept] = useState<readonly string[]>([]);
  const [heir, setHeir] = useState<TeamPerson | null>(null);
  const field = useRef<HTMLInputElement>(null), list = useRef<HTMLUListElement>(null), body = useRef<HTMLDivElement>(null);
  const touch = useMediaQuery(TOUCH_SCREEN);
  const entries = useMemo(() => listedEntries(access, owner, team, added, kept), [access, owner, team, added, kept]);
  const looksAfter = ownerOf({ createdBy: owner ?? undefined }, team);
  const newLevel = levelWhenAdded(access.everyone);
  const shownDepartment = department && !atLeast(access.everyone, "chat") ? department : null;

  // Sheet takes the focus as it opens, and a removed row takes it away: both times it goes to the field.
  useEffect(() => { if (!touch) field.current?.focus(); }, [touch]);
  useEffect(() => {
    if (document.activeElement === document.body) (touch || heir ? null : field.current ?? null)?.focus();
    if (document.activeElement === document.body) body.current?.closest<HTMLElement>('[role="dialog"]')?.focus();
  }, [entries.length, shownDepartment, heir, touch]);

  if (heir) {
    return (
      <Sheet title={t("share.makeOwnerTitle", { name: heir.name })} onClose={() => setHeir(null)} data={{ "data-share-sheet": bot.id }}
        action={{ label: t("share.makeOwner"), onPress: () => { setOwner(heir.email); setHeir(null); } }}>
        <div ref={body} className="text-center text-[15px] leading-[22px] text-ink-secondary">{t("lookedAfter.makeBody", { name: heir.name, bot: bot.name })}</div>
      </Sheet>
    );
  }

  const addable = opens ? addableDepartments(members, team) : [];
  const suggest = (query: string): Suggestion[] => bestMatches<Suggestion>([
    ...addablePeople(team, access, owner, "").map((person) => ({ kind: "person" as const, key: person.email, person })),
    ...(department || atLeast(access.everyone, "chat") || bot.defaultBot ? [] : addable.map((one) => ({ kind: "department" as const, key: `department:${one.name}`, ...one }))),
  ], query, (one) => (one.kind === "person" ? one.person : { name: one.name, email: null }));
  const say = (query: string) => {
    if (!query.trim()) return { text: t("share.alreadyEveryone", { team: teamName }), invite: true };
    const known = bestMatches(team.people, query, (person) => person)[0];
    if (known) return { text: t("share.already", { name: known.name }), invite: false };
    const other = department && bestMatches(addable, query, ({ name }) => ({ name, email: null })).find((one) => one.name !== department);
    if (other) return { text: t("share.oneGroup", { current: department, name: other.name }), invite: false };
    return { text: t("share.notHere", { team: teamName }), invite: true };
  };
  const add = (one: Suggestion) => {
    list.current?.scrollTo?.({ top: 0 });
    if (one.kind === "department") return setDepartment(one.name, true);
    if (!newLevel) return;
    setAdded((before) => [...before, one.person.email]);
    setPerson(one.person.email, newLevel);
  };
  const setLevel = (entry: string, level: GrantedLevel) => { setKept((before) => [...before, entry]); setPerson(entry, level); };
  const handsOver = mayChangeOwner(bot, team);

  const levels = <L extends BotAccessLevel>(now: BotAccessLevel, offered: readonly L[], choose: (level: L) => void): SidebarMenuItem[] =>
    offered.map((level) => choiceItem(level, t(LEVEL[level]), level === now, () => { if (level !== now) choose(level); }));
  const personItems = (entry: string, level: GrantedLevel, person: TeamPerson | null): SidebarMenuItem[] => {
    const admin = person !== null && person.role !== "member";
    return [
      ...(admin ? [] : levels(level, level === "view" ? ["view", "chat", "edit"] as const : ["chat", "edit"] as const, (next) => setLevel(entry, next))),
      ...(handsOver && person ? [choiceItem("owner", t("share.makeOwner"), false, () => setHeir(person), { checked: undefined, separatorBefore: !admin })] : []),
      choiceItem("remove", t("share.remove"), false, () => setPerson(entry, null), { checked: undefined, separatorBefore: !admin && !(handsOver && person) }),
    ];
  };
  const twins = (person: TeamPerson | null) => person !== null && team.people.some((other) => other.email !== person.email && other.name === person.name);

  return (
    <Sheet title={t("botAccess.title", { bot: bot.name })} onClose={onClose} data={{ "data-share-sheet": bot.id }}>
      <div ref={body} className="flex flex-col">
        {newLevel && <div className="mb-4"><AddPeopleField ref={field} suggest={suggest} say={say} onAdd={add} onInvite={invite ? () => void openExternalLink(invite) : undefined} /></div>}
        <AccessAsks botId={bot.id} access={access} />
        <ul ref={list} aria-label={t("botAccess.people")} className="settings-scroll flex max-h-[min(360px,48vh)] flex-col overflow-y-auto overscroll-contain">
          {(opens || access.everyone !== "none") && <AccessRow name={t("teamSettings.everyone", { team: teamName })} face={<PeopleFace />} data-share-row="everyone"
            end={<LevelMenu of={t("teamSettings.everyone", { team: teamName })} shown={t(LEVEL[access.everyone])}
              items={levels(access.everyone, EVERYONE.filter((level) => (level !== "view" || access.everyone === "view") && (opens || atLeast(access.everyone, level))), setEveryone)} />} />}
          {looksAfter && <AccessRow name={looksAfter.name} you={looksAfter.email === team.me?.email} line={twins(looksAfter) ? looksAfter.email : undefined}
            face={<EntryFace person={looksAfter} size={36} />} data-share-row={looksAfter.email} end={<Fixed>{t("lookedAfter.owner")}</Fixed>} />}
          {shownDepartment && <AccessRow name={shownDepartment} line={peopleCount(departmentSize(members, shownDepartment, team))} face={<PeopleFace />} data-share-row={`department:${shownDepartment}`}
            end={mayMoveDepartment(members, shownDepartment, team)
              ? <LevelMenu of={shownDepartment} shown={t("share.level.chat")} items={[choiceItem("remove", t("share.remove"), false, () => setDepartment(shownDepartment, false), { checked: undefined })]} />
              : <Fixed>{t("share.level.chat")}</Fixed>} />}
          {entries.map((entry) => {
            const person = personOf(entry, team), level = access.people[entry]!;
            return <AccessRow key={entry} name={nameOf(entry, team)} you={entry === team.me?.email} line={twins(person) ? entry : undefined}
              face={<EntryFace person={person} size={36} />} data-share-row={entry}
              end={<LevelMenu of={nameOf(entry, team)} shown={person && person.role !== "member" ? t("share.admin") : t(LEVEL[level])} items={personItems(entry, level, person)} />} />;
          })}
        </ul>
        {failure && <div className="mt-3 px-[9px]"><Failed failure={failure} /></div>}
        <p className="mt-4 text-pretty px-[9px] text-[14px] leading-5 text-ink-tertiary">{t("share.private")}</p>
      </div>
    </Sheet>
  );
}

function AccessRow({ face, name, line, you = false, end, ...data }: { face: ReactNode; name: string; line?: string; you?: boolean; end: ReactNode; "data-share-row": string }) {
  return (
    <li {...data} className={SHEET_ROW}>
      {face}
      <span className="flex min-w-0 flex-1 flex-col">
        <span dir="auto" className={ROW_NAME} title={name}>{you ? t("botAccess.you", { name }) : name}</span>
        {line && <span className={ROW_LINE}>{line}</span>}
      </span>
      {end}
    </li>
  );
}

const END = "h-8 shrink-0 items-center gap-1 rounded-full ps-3 text-[15px] leading-5 text-ink-secondary touch:h-10";

/** A level that cannot be changed here, its last letter in line with the ones that can. */
const Fixed = ({ children }: { children: ReactNode }) => <span className={cn("flex pe-[27px]", END)}>{children}</span>;

function LevelMenu({ of, shown, items }: { of: string; shown: string; items: SidebarMenuItem[] }) {
  return (
    <SidebarPopoverMenu items={items} ariaLabel={t("botAccess.personMenu", { name: of })} triggerLabel={`${of}, ${shown}`} align="end" width={200}
      triggerClassName={cn("flex pe-[9px] hover:bg-ink/[0.06] hover:text-ink aria-expanded:bg-ink/[0.06] aria-expanded:text-ink", END)}
      renderTrigger={() => <>{shown}<ChevronDown size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" /></>} />
  );
}
