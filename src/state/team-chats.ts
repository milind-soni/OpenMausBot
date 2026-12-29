// On a team's Cloud a bot's main chat is the team's; a conversation a person opens with the bot is theirs alone (no other
// member and no admin sees it, `private: true` on the wire). Clicking a team bot in the sidebar opens that conversation,
// and makes it the first time through the server's own new-conversation route (POST /api/bots/<id>/tasks), which records
// the person who opened it. Group chats and every other place open as before.
//
// The server sends each person only their own private chats, an Admin's included. It also says which conversations they
// opened (`openedThreads` on /api/auth/session), and an Admin's own chat is still picked from those: a server from before
// private chats were theirs alone sent an Admin every member's.
import { useEffect } from "react";
import { ownChatIn, type OwnChatTask } from "../../shared/own-chat";
import { api } from "./api";
import type { Action, Bot } from "./store";
import { readSessionState } from "@/lib/session";

/** The team on screen, whether this person is a Member (no admin scope), the conversations the server says they opened
 * and the address they signed in with: null anywhere but a team's Cloud. `oneList`: the team's own layout, whose list has
 * no "Just me" and "Team" sides, so every bot opens on the person's own conversation. */
export type TeamChats = { teamId: string; member: boolean; opened?: readonly string[]; person?: string; oneList?: boolean };

type BotLike = { id: string; tasks?: OwnChatTask[]; yourAccess?: string };

let current: TeamChats | null = null;
const watchers = new Set<() => void>();
/** Hears every change of the team on screen, the person signed in and the conversations known to be theirs. */
export function onTeamChats(watcher: () => void): void {
  watchers.add(watcher);
}
export function setTeamChats(next: TeamChats | null) {
  current = next;
  for (const watcher of watchers) watcher();
}
export function teamChats(): TeamChats | null {
  return current;
}

/** A conversation this page just made: the person's own, which the session it read before does not list yet. */
export function rememberOwnChat(teamId: string, threadId: string) {
  if (current?.teamId === teamId && !current.opened?.includes(threadId)) setTeamChats({ ...current, opened: [...(current.opened ?? []), threadId] });
}

/** A conversation this person started on a team (the session's list, and one this page just made before its task arrives):
 * theirs alone, so it is never shown as the shared chat. */
export const ownChatStarted = (threadId: string | undefined) => Boolean(threadId && current?.opened?.includes(threadId));

/** The conversation clicking this team bot opens: the person's inbox when this bot is where it lives (the server marks it
 * for its person alone), else their newest own (for an Admin, of those the server says they opened); null when there is
 * none yet (one is made). Never the main chat, and for an Admin never a chat only marked private. */
export function ownChatOf(bot: BotLike, team: TeamChats): string | null {
  return ownChatIn(bot.tasks, team.member ? undefined : new Set(team.opened ?? []))?.threadId ?? null;
}

const making = new Set<string>();
/** On a team: opens the person's own conversation with `bot` through `open`, or makes it and opens it, once the session
 * has said which conversations are theirs: before that their own chat is not known from anyone's, and a second one would
 * be made. False anywhere else, and for a bot this person can only view and has no conversation of their own with, so the caller opens the bot
 * as it always has: its main chat. */
export function openOwnTeamChat(dispatch: (action: Action) => void, bot: BotLike, open: (threadId: string) => void): boolean {
  const team = current;
  if (!team) return false;
  if (team.opened === undefined) {
    const whenRead = () => {
      if (current && current.opened === undefined) return;
      watchers.delete(whenRead);
      if (current) openOwnTeamChat(dispatch, bot, open);
    };
    watchers.add(whenRead);
    return true;
  }
  const own = ownChatOf(bot, team);
  if (own) { open(own); return true; }
  if (bot.yourAccess === "view") return false;
  if (making.has(bot.id)) return true;
  making.add(bot.id);
  void api<{ bot?: Bot; task?: { threadId?: string } }>(`/api/bots/${bot.id}/tasks`, { method: "POST", body: "{}" })
    .then((response) => {
      if (typeof response?.task?.threadId === "string") rememberOwnChat(team.teamId, response.task.threadId);
      if (!response?.bot) return;
      dispatch({ type: "taskSwitched", bot: response.bot });
      dispatch({ type: "select", id: bot.id });
    })
    .catch((error: unknown) => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) }))
    .finally(() => making.delete(bot.id));
  return true;
}

/** The team this page's server is the home of (its config's `team`), else null. */
export function teamOfConfig(config: unknown): { id: string } | null {
  const team = (config as { team?: { id?: unknown } } | null | undefined)?.team;
  return typeof team?.id === "string" && team.id ? { id: team.id } : null;
}

const chatsOf = (teamId: string, session: { scopes: string[]; openedThreads?: string[]; email?: string }): TeamChats =>
  ({ teamId, member: !session.scopes.includes("admin"), opened: session.openedThreads ?? [], ...(session.email?.trim() ? { person: session.email.trim().toLowerCase() } : {}) });

/** Whether the page wears the team's own layout, for a session answer that lands later. */
let oneListShown = false;
const keep = (next: TeamChats) => setTeamChats(oneListShown ? { ...next, oneList: true } : next);

/** The person's role may have changed: read the session again. */
export function rereadTeamChats(): void {
  const teamId = current?.teamId;
  if (!teamId) return;
  void readSessionState().then((session) => {
    if (current?.teamId === teamId && session.kind === "session") keep(chatsOf(teamId, session));
  }).catch(() => {});
}

/** Keeps the sidebar's rule in step with the page's server: on a team, the person's own conversations; a Member until
 * the session says otherwise is never assumed (an Admin's rule is the safe one). */
export function useTeamChats(config: unknown, oneList = false) {
  const teamId = teamOfConfig(config)?.id ?? null;
  useEffect(() => {
    oneListShown = oneList;
    if (!current || Boolean(current.oneList) === oneList) return;
    const { oneList: _worn, ...chats } = current;
    keep(chats);
  }, [oneList]);
  useEffect(() => {
    if (!teamId) { setTeamChats(null); return; }
    keep({ teamId, member: false });
    let alive = true;
    void readSessionState().then((session) => {
      if (alive) keep(session.kind === "session" ? chatsOf(teamId, session) : { teamId, member: false, opened: [] });
    }).catch(() => { if (alive) keep({ teamId, member: false, opened: [] }); });
    return () => { alive = false; };
  }, [teamId]);
}
