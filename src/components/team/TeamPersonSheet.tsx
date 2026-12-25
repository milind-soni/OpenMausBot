import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Plus } from "lucide-react";

import { atLeast, type BotAccessLevel, type GrantedLevel } from "../../../shared/bot-access";
import { openExternalLink, teamAdminPage } from "@/lib/app-links";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api, type Bot } from "@/state/store";
import { openTeamSheet } from "@/lib/team-sheets";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { ownerChanged, type TeamPeople, type TeamPerson } from "@/state/team-people";
import { changeAccess } from "../bot-access/access";
import { choiceItem, FixedLevel, LEVEL, LevelMenu, SHEET_ROW } from "../bot-access/ShareControls";
import { useBotSharing } from "../bot-access/use-bot-sharing";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { PersonFace } from "../TeamOwner";
import { RoundCheck } from "./BotChoices";
import { BotFace } from "./BotFace";
import { PAGE_SIDE, ROW_LINE, ROW_NAME } from "./look";
import { Sheet } from "./Sheet";
import { inOrder, ownedBy, reachOf, teamBots, twinAddress, type DepartmentMembers, type Reach } from "./team-page-data";
import { FailedLine, failureOf, MoreRow, type Failure } from "./TeamPageRow";

const FIRST = 5;
const ACTION = `${SHEET_ROW} w-full rounded-xl pe-[9px] text-[15px] leading-5 text-ink outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:outline-focus`;

const placeOf = ({ owner, level, inherited }: Reach) => (owner ? 0 : level === "none" || level !== inherited ? 1 : 2);

/** Their own bots, then those given to them by name, then the ones others have too. A row keeps its place while the sheet
 * is open, whatever is changed in it. */
function useBotsOf(person: TeamPerson, bots: readonly Bot[], members: DepartmentMembers) {
  const every = bots.map((bot) => ({ bot, reach: reachOf(bot, person.email, members) }));
  const [places] = useState(() => new Map(every.map(({ bot, reach }) => [bot.id, placeOf(reach)])));
  const place = ({ id }: Bot) => places.get(id) ?? 1;
  const those = (used: boolean) => every.filter(({ reach }) => (reach.level !== "none") === used).map(({ bot }) => bot);
  const has = those(true).sort((a, b) => place(a) - place(b));
  return { has, theirs: has.filter((bot) => place(bot) < 2).length, addable: those(false) };
}

export function TeamPersonSheet({ person, team, onClose }: { person: TeamPerson; team: TeamPeople; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const place = useStoreSelector((state) => state.config?.team);
  const allBots = useStoreSelector((state) => state.bots), members = useStoreSelector((state) => state.departmentMeta.members);
  const [handing, setHanding] = useState(false);
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const admin = person.role !== "member", you = person.email === team.me?.email;
  const { has, theirs, addable } = useBotsOf(person, admin ? [] : teamBots(allBots), members);
  const owned = ownedBy(allBots, person.email);
  const room = Math.max(FIRST, theirs), shown = open || has.length <= room + 1 ? has : has.slice(0, room);

  // What had the focus may have left with its row.
  useEffect(() => { if (document.activeElement === document.body) body.current?.closest<HTMLElement>('[role="dialog"]')?.focus(); });

  if (handing) return <HandOver person={person} bots={owned} team={team} onBack={() => setHanding(false)} onClose={onClose} />;

  const add = (bot: Bot) => {
    setFailure(null);
    void changeAccess(bot.id, { people: { [person.email]: "chat" } }).then((saved) => dispatch({ type: "botPatched", bot: saved }), (cause) => setFailure(failureOf(cause, t("share.failed"), () => add(bot))));
  };
  const website = teamAdminPage(place), owner = team.me?.role === "owner";
  const remove = website && !you && (owner || !admin) ? `${website}/people` : null;
  return (
    <Sheet title={person.name} onClose={onClose} data={{ "data-team-person-sheet": person.email }}>
      <div ref={body} className="flex flex-col">
        <p className="-mt-4 mb-5 truncate text-center text-[14px] leading-5 text-ink-tertiary">{person.email}</p>
        {admin && <p className="px-[9px] text-[15px] leading-[22px] text-ink-secondary">{t("teamHome.person.admin")}</p>}
        {!admin && (
          <ul aria-label={t("teamHome.bots")} className="flex flex-col">
            {shown.map((bot) => <PersonBot key={bot.id} bot={bot} person={person} members={members} teamName={place?.name ?? ""} onEveryone={() => { onClose(); openTeamSheet({ kind: "share", botId: bot.id }); }} />)}
          </ul>
        )}
        {has.length > shown.length && <MoreRow count={has.length - shown.length} onPress={() => setOpen(true)} />}
        {!admin && !has.length && <p className="px-[9px] pb-2 text-[14px] leading-5 text-ink-tertiary">{t("teamHome.person.noBots")}</p>}
        {addable.length > 0 && (
          <SidebarPopoverMenu ariaLabel={t("teamHome.person.add")} align="end" triggerClassName={cn(ACTION, "aria-expanded:bg-ink/[0.045]")}
            items={addable.map((bot) => ({ key: bot.id, label: bot.name, onSelect: () => add(bot) }))}
            renderTrigger={() => <><span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-full bg-ink/[0.06] text-ink-secondary"><Plus size={16} /></span>{t("teamHome.person.add")}</>} />
        )}
        <FailedLine failure={failure} className="mt-2" />
        {(!you || owned.length > 0) && <div className="mt-5 flex flex-col">
          {!you && team.directMessages && <Action name={t("teamHome.person.message")} data-team-person-message="" onPress={() => { onClose(); dispatch({ type: "showDirect", peer: person.email }); }} />}
          {owned.length > 0 && team.people.length > 1 && <Action name={you ? t("teamHome.person.handOverYours") : t(owned.length === 1 ? "teamHome.person.handOverOne" : "teamHome.person.handOver", { count: owned.length })} data-team-person-hand="" onPress={() => setHanding(true)} />}
          {remove && <Action name={t(owner ? "teamHome.person.role" : "teamHome.person.remove", { team: place?.name ?? "" })} data-team-person-website="" onPress={() => void openExternalLink(remove)}
            end={<ArrowUpRight size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary" />} />}
        </div>}
      </div>
    </Sheet>
  );
}

function Action({ name, end, onPress, ...data }: { name: string; end?: ReactNode; onPress: () => void } & Record<`data-${string}`, string>) {
  return <button type="button" {...data} onClick={onPress} className={cn(ACTION, "h-11")}><span className="min-w-0 flex-1 truncate">{name}</span>{end}</button>;
}

function PersonBot({ bot, person, members, teamName, onEveryone }: { bot: Bot; person: TeamPerson; members: DepartmentMembers; teamName: string; onEveryone: () => void }) {
  const { access, failure, setPerson } = useBotSharing(bot, true);
  const reach = reachOf({ ...bot, access }, person.email, members);
  if (reach.level === "none" && !failure) return null;
  const inherits = !reach.owner && reach.level !== "none" && reach.level === reach.inherited;
  return (
    <li data-team-person-bot={bot.id} className="flex flex-col">
      <div className={SHEET_ROW}>
        <BotFace bot={bot} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span dir="auto" title={bot.name} className={ROW_NAME}>{bot.name}</span>
          {inherits && (reach.department ? <span dir="auto" className={ROW_LINE}>{reach.department}</span>
            : <button type="button" data-team-from-everyone="" onClick={onEveryone} className="relative flex max-w-full self-start rounded outline-none before:absolute before:-inset-x-2 before:-bottom-2 before:top-0 focus-visible:outline-2 focus-visible:outline-focus"><span className={cn(ROW_LINE, "hover:text-ink")}>{t("teamSettings.everyone", { team: teamName })}</span></button>)}
        </span>
        <Level bot={bot} reach={reach} choose={(level) => setPerson(person.email, level)} />
      </div>
      <FailedLine failure={failure} className="pb-2" />
    </li>
  );
}

/** What they have by name can change; what everyone or a department gives them can only be added to. */
function Level({ bot, reach: { level, inherited, owner }, choose }: { bot: Bot; reach: Reach; choose: (level: GrantedLevel | null) => void }) {
  if (owner || inherited === "edit") return <FixedLevel>{t(owner ? "lookedAfter.owner" : LEVEL.edit)}</FixedLevel>;
  const offered: BotAccessLevel[] = (["view", "chat", "edit"] as const).filter((one) => atLeast(one, inherited) && (one !== "view" || level === "view" || inherited === "view"));
  const items: SidebarMenuItem[] = [
    ...offered.map((one) => choiceItem(one, t(LEVEL[one]), one === level, () => { if (one !== level) choose(one === inherited ? null : one as GrantedLevel); })),
    ...(inherited === "none" ? [choiceItem("remove", t("share.remove"), false, () => choose(null), { checked: undefined, separatorBefore: true })] : []),
  ];
  return <LevelMenu of={bot.name} shown={t(LEVEL[level])} items={items} />;
}

function HandOver({ person, bots, team, onBack, onClose }: { person: TeamPerson; bots: Bot[]; team: TeamPeople; onBack: () => void; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  const [to, setTo] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const give = () => {
    if (!to || saving) return;
    setSaving(true);
    setFailure(null);
    void api<{ bots: Bot[] }>("/api/team/reports-to", { method: "PUT", body: JSON.stringify({ botIds: bots.map((bot) => bot.id), email: to }) }).then((answer) => {
      for (const bot of answer.bots) dispatch({ type: "botPatched", bot });
      ownerChanged();
      onClose();
    }, (cause) => { setSaving(false); setFailure(failureOf(cause, t("share.failed"), give)); });
  };
  return (
    <Sheet title={person.email === team.me?.email ? t("teamHome.person.handOverYours") : t("teamHome.handOver.title", { name: person.name })} onClose={onBack} action={{ label: t("teamHome.handOver.action"), onPress: give, disabled: !to || saving || !bots.length }} data={{ "data-team-hand-over": person.email }}>
      <p dir="auto" className={cn("mb-4 px-[9px] text-[14px] leading-5 text-ink-tertiary", PAGE_SIDE)}>{bots.map((bot) => bot.name).join(", ")}</p>
      <div role="radiogroup" aria-label={t("teamHome.handOver.to")} className="settings-scroll flex max-h-[min(360px,48vh)] flex-col overflow-y-auto overscroll-contain">
        {inOrder(team.people).filter((one) => one.email !== person.email).map((one) => {
          const address = twinAddress(one, team.people);
          return (
            <label key={one.email} data-team-heir={one.email} className={cn(SHEET_ROW, "relative w-full cursor-pointer rounded-xl pe-[9px] hover:bg-ink/[0.045] has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-focus")}>
              <input type="radio" name="team-heir" value={one.email} checked={to === one.email} onChange={() => { setFailure(null); setTo(one.email); }} className="sr-only scroll-my-6" />
              <PersonFace person={one} size={36} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span dir="auto" title={one.name} className={ROW_NAME}>{one.name}</span>
                {address && <span className={ROW_LINE}>{address}</span>}
              </span>
              <RoundCheck checked={to === one.email} />
            </label>
          );
        })}
      </div>
      <FailedLine failure={failure} className="mt-3" />
    </Sheet>
  );
}
