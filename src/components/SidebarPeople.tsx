// On a Team Cloud: the team's people as a row of faces above the bots, you first, with a dot on whoever is here now when
// the server says so. People are who you share with and who you mention, never a chat of their own: your own face opens
// your inbox, a teammate's puts @their name in the composer on screen. For the team's admins, one more opens the team's
// People page, where invitations are sent, named in full while they are alone on the team.
import { UserPlus } from "lucide-react";
import { botOwner } from "../../shared/bot-owner";
import { openAsksOf } from "@/lib/bot-unread";
import { cn } from "@/lib/cn";
import { leadComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { openBot, openThread, type AppState, type Bot } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { openInbox } from "@/state/inbox";
import { retryTeamPeople, useTeamPeople, useTeamPeopleStatus, type TeamPerson } from "@/state/team-people";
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
export function SidebarPeople({ compact, onOpened }: { compact: boolean; onOpened?: () => void }) {
  const team = useTeamPeople();
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const meEmail = team?.me?.email;
  const { teamConfig, inbox } = useStoreSelector((state) => ({ teamConfig: state.config?.team, inbox: inboxBotOf(state.bots, meEmail) }), sameFields);
  const invite = useTeamInviteLink();
  if (!team) return teamConfig ? <PeopleStatusLine compact={compact} /> : null;
  const alone = team.people.length < 2;
  if (alone && !invite) return null;
  const presence = team.presence === true;
  const people = peopleInOrder(team.people);
  const inboxThread = inbox?.tasks?.find((task) => task.inbox)?.threadId;
  const waiting = inbox ? openAsksOf(inbox) : 0;
  const open = (person: TeamPerson) => {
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
  return (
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
    </section>
  );
}
