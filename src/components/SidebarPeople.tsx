import { useState } from "react";
import { DirectMessages } from "./DirectMessages";
import { openTeamHome } from "@/lib/team-home";
import { PanelsTopLeft, UserPlus } from "lucide-react";
import { botOwner } from "../../shared/bot-owner";
import { openAsksOf } from "@/lib/bot-unread";
import { cn } from "@/lib/cn";
import { leadComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { openBot, openThread, type AppState, type Bot } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { openInbox } from "@/state/inbox";
import { retryTeamPeople, useTeamPeople, useTeamPeopleStatus, type TeamPerson, type TeamPeople } from "@/state/team-people";
import { PersonFace } from "./TeamOwner";
import { HereDot } from "./TeamPresence";
import { useTeamInviteLink } from "./InvitePeople";

/** The bot that is this person's inbox: their own Chief, else their own MausBot. */
export function inboxBotOf(bots: readonly Bot[], email: string | undefined): Bot | undefined {
  if (!email) return undefined;
  const own = (bot: Bot) => !bot.hidden && botOwner(bot) === email;
  return bots.find((bot) => bot.chiefOfStaff && own(bot)) ?? bots.find((bot) => Boolean(bot.defaultBot?.person) && own(bot));
}

/** The composer on screen: the open room's or bot's conversation. */
function openComposer(state: Pick<AppState, "activeView" | "selectedId" | "groups" | "bots">): string | null {
  if (state.activeView !== "chat") return null;
  const group = state.groups.find((one) => one.id === state.selectedId);
  if (group) return `group:${group.id}:${group.threadId}`;
  const bot = state.bots.find((one) => one.id === state.selectedId);
  return bot ? `bot:${bot.id}:${bot.threadId}` : null;
}

const focusComposer = () => requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')?.focus());

/** You first, then whoever is here now, then everyone else, each by name. */
export function peopleInOrder(people: readonly TeamPerson[]): TeamPerson[] {
  return [...people].sort((a, b) => Number(Boolean(b.you)) - Number(Boolean(a.you)) || Number(b.here === true) - Number(a.here === true) || a.name.localeCompare(b.name));
}

/** A teammate's row label: what pressing it does, and that they are here now when they are. */
const teammateLabel = (person: TeamPerson, presence: boolean) =>
  t(presence && person.here ? "sidebar.people.mentionHere" : "sidebar.people.mention", { name: person.name });

/** While the people load, or when they could not: a quiet line in their place, with a way to try again. */
function PeopleStatusLine({ compact }: { compact: boolean }) {
  const status = useTeamPeopleStatus();
  if (compact || status === "ready") return null;
  return (
    <section aria-label={t("sidebar.people.title")} data-sidebar-people={status} className="px-2 pb-1">
      <div className="px-2 pb-0.5 pt-1 text-[12px] font-medium leading-4 text-ink-tertiary">{t("sidebar.people.title")}</div>
      {status === "loading" ? <div role="status" className="px-2 py-1 text-[13px] text-ink-tertiary">{t("sidebar.people.loading")}</div> : (
        <div role="alert" className="flex items-center gap-2 px-2 py-1 text-[13px] text-ink-secondary">
          <span className="min-w-0 flex-1 truncate">{t("sidebar.people.failed")}</span>
          <button type="button" onClick={retryTeamPeople} data-people-retry className="shrink-0 rounded-md px-1.5 text-[12px] font-medium text-accent hover:bg-raised/60">{t("sidebar.people.retry")}</button>
        </div>
      )}
    </section>
  );
}

/** `onOpened`: a row was chosen (the phone's full-screen list closes then). */
export function SidebarPeople(props: { compact: boolean; onOpened?: () => void; teamSide?: boolean }) {
  const team = useTeamPeople();
  const id = useStoreSelector(state => state.config?.team?.id);
  if (!team) return id && props.teamSide !== false ? <PeopleStatusLine compact={props.compact} /> : null;
  return <>
    {props.teamSide && <button type="button" onClick={() => { openTeamHome(); props.onOpened?.(); }} aria-label={t("home.title")} title={t("home.title")}
      className={cn("mb-1 flex items-center gap-2.5 rounded-xl px-3 py-2 text-[14px] hover:bg-raised max-md:min-h-11", props.compact ? "mx-auto justify-center" : "mx-2 w-[calc(100%-1rem)]")}>
      <PanelsTopLeft size={17} />{!props.compact && <span>{t("home.title")}</span>}
    </button>}
    <People key={JSON.stringify([id, team.me?.email])} {...props} team={team} />
  </>;
}

function People({ team, compact, onOpened, teamSide = true }: { team: TeamPeople; compact: boolean; onOpened?: () => void; teamSide?: boolean }) {
  const [direct, setDirect] = useState<string | null>(null);
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const meEmail = team.me?.email;
  const inbox = useStoreSelector(state => inboxBotOf(state.bots, meEmail));
  const invite = useTeamInviteLink();
  const alone = team.people.length < 2;
  if (alone && !invite) return null;
  const presence = team.presence === true;
  const people = peopleInOrder(team.people);
  const inboxThread = inbox?.tasks?.find((task) => task.inbox)?.threadId;
  const waiting = inbox ? openAsksOf(inbox) : 0;
  const open = (person: TeamPerson) => {
    if (team.directMessages && !person.you) return setDirect(person.email);
    openPerson(person);
    onOpened?.();
  };
  const openPerson = (person: TeamPerson) => {
    if (person.you) {
      if (inbox) openBot(store.dispatch, inbox, showThreads);
      if (inboxThread) openInbox();
      return;
    }
    const tag = `@${person.name} `;
    const current = store.state();
    const draft = openComposer(current);
    if (draft) leadComposerDraft(draft, tag);
    else if (inbox && inboxThread) {
      leadComposerDraft(`bot:${inbox.id}:${inboxThread}`, tag);
      openThread(store.dispatch, { botId: inbox.id, threadId: inboxThread }, current, showThreads);
    } else if (inbox) openBot(store.dispatch, inbox, showThreads);
    focusComposer();
  };
  const face = compact ? 22 : 26;
  const messages = team.directMessages && !alone && <DirectMessages people={people} compact={compact} teamSide={teamSide}
    selection={direct} select={setDirect} mention={person => { openPerson(person); onOpened?.(); }} />;
  return <>
    {teamSide && (
    <section aria-label={t("sidebar.people.title")} data-sidebar-people className={cn(compact ? "px-1" : "px-2 pb-1.5 pt-0.5")}>
      <ul className={cn("flex items-center gap-1", compact ? "flex-col" : "flex-wrap")}>
        {people.map((person) => {
          const label = !person.you ? teammateLabel(person, presence)
            : waiting ? t("sidebar.people.yourInboxWaiting", { count: waiting }) : t("sidebar.people.yourInbox");
          const here = presence && !person.you && person.here === true;
          return (
            <li key={person.email}>
              <button type="button" onClick={() => open(person)} aria-label={label} title={label} data-person={person.email}
                className="relative flex rounded-full p-1 hover:bg-raised/60">
                <span className="relative inline-flex shrink-0" data-person-here={here || undefined}>
                  <PersonFace person={person} size={face} />
                  {here && <HereDot size={face} />}
                </span>
                {person.you && waiting > 0 && (
                  <span aria-hidden="true" data-inbox-waiting={waiting}
                    className="absolute -right-0.5 -top-0.5 rounded-full bg-warning px-1 text-[10px] font-semibold tabular-nums text-panel">{waiting}</span>
                )}
              </button>
            </li>
          );
        })}
        {invite && (
          <li>
            <a href={invite} target="_blank" rel="noreferrer" aria-label={t("sidebar.invitePeople")} title={alone && !compact ? undefined : t("sidebar.invitePeople")} data-people-invite
              className={cn("flex items-center gap-2 rounded-full p-1 text-ink-secondary hover:bg-raised/60 hover:text-ink", alone && !compact && "pe-3")}>
              <span className="flex shrink-0 items-center justify-center rounded-full border border-dashed border-hairline" style={{ width: face, height: face }}>
                <UserPlus aria-hidden="true" size={compact ? 13 : 14} className="shrink-0" />
              </span>
              {alone && !compact && <span aria-hidden="true" className="text-[13px] leading-[18px]">{t("sidebar.invitePeople")}</span>}
            </a>
          </li>
        )}
      </ul>
    </section>)}
    {messages}
  </>;
}
