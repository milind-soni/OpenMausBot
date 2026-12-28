import { useEffect, useRef } from "react";
import { Lock, Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { hiddenFromSidebar } from "@/lib/default-bot";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { openBot, type AppState, type Bot, type Group } from "@/state/store";
import { listedSide, setTeamSide, showTeamSide, sideOfThread, teamSide, teamSideView, useTeamSide, type TeamSide } from "@/state/team-side";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { markTeamPrivateChatsLineSaid } from "./TeamPrivateChatsLine";

const SIDES = [{ side: "me", label: "teamSide.me", Icon: Lock }, { side: "team", label: "teamSide.team", Icon: Users }] as const;
const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

let openedAtStart: number | null = null;
/** A conversation the app opened as it started, before it knew this is a team's Cloud, is not one the person asked for. */
function noteStart(state: Pick<AppState, "revealThread">, team: unknown): void {
  if (!team && state.revealThread) openedAtStart = state.revealThread.nonce;
}

/** What the sidebar lists on the side its switch shows; off a team, everything as ever. */
export function useTeamSideLists(state: Pick<AppState, "bots" | "groups" | "config" | "revealThread">) {
  const { team, side } = useTeamSide();
  noteStart(state, team);
  const onTeam = state.config?.team ? team : null;
  const last = useRef<{ inputs: readonly unknown[]; view: ReturnType<typeof teamSideView<Bot, Group>> & { side: TeamSide } } | null>(null);
  const inputs = [state.bots, state.groups, onTeam, side] as const;
  if (!last.current || inputs.some((input, index) => input !== last.current!.inputs[index])) last.current = { inputs, view: { ...teamSideView(state.bots, state.groups, onTeam, side), side } };
  return last.current.view;
}

/** The side the conversation a bot has on screen is listed on, on a team's Cloud; null anywhere else. */
export function useConversationSide(bot: Bot): TeamSide | null {
  const onTeam = useStoreSelector((state) => Boolean(state.config?.team));
  const { team } = useTeamSide();
  return onTeam && team ? listedSide(bot, bot.threadId) : null;
}

/** The private chats' own sentence says what the switch's tooltip says, so the switch being seen counts as it said. */
function MarkPrivateLineSaid({ teamId }: { teamId: string }) {
  useEffect(() => markTeamPrivateChatsLineSaid(teamId), [teamId]);
  return null;
}

/**
 * At the top of a team's sidebar: "Just me", the person's private chats with each bot, and "Team", what everyone shares.
 * The sidebar lists the chosen side. `compact`: the sidebar as a rail of icons. `listOnly`: the sidebar covers the
 * conversation (a phone's bot list), so choosing a side changes the list and opens nothing.
 */
export function TeamSideSwitch({ compact, listOnly = false }: { compact: boolean; listOnly?: boolean }) {
  const slice = useStoreSelector(
    (state) => ({ bots: state.bots, groups: state.groups, config: state.config, revealThread: state.revealThread }),
    sameFields,
  );
  const store = useStoreRef();
  const dispatch = useStoreDispatch();
  const showThreads = useShowThreads();
  const { team, side } = useTeamSide();
  const view = useTeamSideLists(slice);
  if (!team || !view.switchable) return null;
  const choose = (next: TeamSide) => {
    if (next === side) return;
    setTeamSide(next, team);
    const state = store.state();
    if (listOnly || (state.activeView !== "chat" && state.activeView !== "direct" && state.activeView !== "team-bots")) return;
    const there = teamSideView(state.bots, state.groups, team, next);
    if (state.activeView === "chat" && there.groups.some((group) => group.id === state.selectedId)) return;
    const target = there.bots.find((bot) => bot.id === state.selectedId) ?? there.bots.find((bot) => !hiddenFromSidebar(bot, team.person));
    const bot = target && state.bots.find((candidate) => candidate.id === target.id);
    if (bot) openBot(dispatch, bot, showThreads);
    else if (there.groups[0]) dispatch({ type: "select", id: there.groups[0].id });
  };
  return (
    <div data-team-side={side} className={compact ? "mb-1 flex justify-center" : "px-3 pb-1.5"}>
      <div role="radiogroup" aria-label={t("teamSide.label")} title={compact ? undefined : t("teamSide.hint")}
        className={compact ? "flex flex-col gap-1" : "flex rounded-full bg-ink/[0.06] p-0.5 ring-[0.5px] ring-inset ring-ink/[0.07]"}>
        {SIDES.map(({ side: option, label, Icon }) => {
          const on = option === side;
          const unread = !on && view.unread[option];
          return (
            <button key={option} type="button" role="radio" aria-checked={on} data-team-side-option={option} onClick={() => choose(option)}
              aria-label={compact ? t(label) : undefined} title={compact ? t(label) : undefined}
              className={cn("relative flex items-center justify-center gap-1.5 whitespace-nowrap font-medium transition-colors", FOCUS,
                compact ? cn("size-[46px] shrink-0 rounded-xl hover:bg-raised hover:text-ink active:bg-raised", on ? "bg-raised text-ink" : "text-ink-secondary")
                  : cn("h-8 min-w-0 flex-1 rounded-full px-3 text-[13px]", on ? "bg-composer text-ink shadow-[0_1px_2px_rgb(0_0_0/0.12)] ring-[0.5px] ring-ink/10" : "text-ink-secondary hover:text-ink"))}>
              {compact ? <Icon size={20} aria-hidden="true" /> : t(label)}
              {unread && <span role="img" data-team-side-unread={option} aria-label={t("task.unread")}
                className={cn("size-1.5 rounded-full bg-accent", compact && "absolute right-2 top-2 size-2")} />}
            </button>
          );
        })}
      </div>
      <MarkPrivateLineSaid teamId={team.teamId} />
    </div>
  );
}

let known = new Set<string>();
let lastChat: string | null = null;
let followed: string | null = null;
/** Tests only. */
export function forgetShownConversations(): void {
  known = new Set();
  lastChat = null;
  followed = null;
  openedAtStart = null;
}

/**
 * Mounted with every conversation's message box on a team's Cloud: the sidebar's switch follows the conversation on
 * screen, read from the conversation itself as the server sent it. Who can read it is said once, by the chat's title.
 *
 * The switch follows a conversation the person asked for (another bot or group chat, a conversation this page opened by
 * name, one they just made), and that is kept as their choice. A conversation of the other side that came on screen
 * unasked (the first one a page shows, one the app opened as it started, or the bot's own pick changing under them) is
 * never kept: the page goes back to the side they chose, to their own conversation with this bot when it is listed there.
 * One that changes sides while it is on screen, as when the person shares it, stays there and the switch shows its side.
 */
export function FollowConversationSide({ bot, group }: { bot?: Bot; group?: Group }) {
  const { teamName, revealThread, covered } = useStoreSelector(
    (state) => ({ teamName: state.config?.team?.name, revealThread: state.revealThread, covered: Boolean(state.skillsFinder) }),
    sameFields,
  );
  const store = useStoreRef();
  const latest = useRef(store);
  latest.current = store;
  const dispatch = useStoreDispatch();
  const showThreads = useShowThreads();
  const { team } = useTeamSide();
  noteStart({ revealThread }, team);
  const readers: TeamSide | null = !team || !teamName ? null : group ? "team" : bot ? sideOfThread(bot, bot.threadId) : null;
  const side: TeamSide | null = readers && bot && !group ? listedSide(bot, bot.threadId) : readers;
  const shown = group?.threadId ?? bot?.threadId;
  const person = team?.person;
  const followedHere = useRef<string | null>(null);
  useEffect(() => {
    const chat = group?.id ?? bot?.id, now = JSON.stringify([team?.teamId, person, shown, side, bot?.switchingTo]);
    // Under the Skills window the conversation is not on screen: what changed there is followed once the window is closed.
    if (covered || followedHere.current === now) return;
    followedHere.current = now;
    if (!team || team.oneList || !person || !side || !shown || !chat) return;
    const state = latest.current.state();
    const justMade = known.size > 0 && !known.has(shown);
    known = new Set([...state.bots.flatMap((each) => (each.tasks ?? []).map((task) => task.threadId)), ...state.groups.map((each) => each.threadId)]);
    if (state.activeView !== "chat" || state.selectedId !== chat) return;
    const movedHere = lastChat !== null && lastChat !== chat;
    lastChat = chat;
    if (bot?.switchingTo) return;
    const showing = teamSide(team), stays = followed === shown;
    followed = shown;
    if (showing === side) return;
    const askedFor = state.revealThread?.threadId === shown && state.revealThread.nonce !== openedAtStart;
    if (group || movedHere || askedFor || (justMade && side === "me")) { setTeamSide(side, team); return; }
    if (stays) { showTeamSide(side, team); return; }
    followed = null;
    const lists = teamSideView(state.bots, state.groups, team, showing);
    const there = lists.switchable ? lists.bots : [];
    const target = there.find((candidate) => candidate.id === chat) ?? there.find((candidate) => !hiddenFromSidebar(candidate, person));
    const landing = target && state.bots.find((candidate) => candidate.id === target.id);
    if (landing) openBot(dispatch, landing, showThreads);
    else showTeamSide(side, team);
  }, [covered, team?.teamId, person, shown, side, bot?.switchingTo]);
  return null;
}
