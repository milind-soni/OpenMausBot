import { randomUUID } from "node:crypto";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { botColour } from "../../terminal/faces.ts";
import { botState, roster, type BotState } from "../roster.ts";
import type { Workspace } from "../workspace.ts";

type Rec = Record<string, any>;

/** One conversation of a bot or a room. */
export interface Place { owner: string; room: boolean; threadId: string }

/** A conversation that begins with the first line sent in it: until then it is only here. */
export const newIn = ({ owner, room }: Pick<Place, "owner" | "room">): Place => ({ owner, room, threadId: `new:${randomUUID()}` });
export const isNew = (place: Pick<Place, "threadId">): boolean => place.threadId.startsWith("new:");

/** A bot, a room or one of its conversations, as a list names it. */
export interface Listed {
  kind: "bot" | "room" | "chat";
  place: Place;
  name: string;
  /** The bot's, or those of the room's members. */
  colours: number[];
  state: BotState;
  unread: boolean;
  /** When someone last wrote in it. */
  at: number;
  /** What the bot does, or whose conversation it is. */
  about: string;
}

export type SidebarRow = { kind: "title"; title: string } | { kind: "gap" } | { kind: "listed"; listed: Listed; here: "yes" | "within" | "no" };

export const NEW_TITLE = "New conversation";
/** Under the open bot, before the ones that need the person. */
const MOST_CHATS = 6;
const MOST_FACES = 3;

const shown = (words: unknown): string => redactSecretsInText(String(words ?? ""));
const writtenAt = (task: Rec): number => Number(task.lastThreadOrderAt ?? task.updatedAt ?? task.createdAt) || 0;
const needsPerson = (task: Rec): boolean => task.activity === "waiting-on-you" || Boolean(task.unread) || Boolean(task.busy ?? task.working);

/** Set aside: archived, closed, put off, a routine's run or a helper's own thread. */
const aside = (owner: Rec, task: Rec, now: number): boolean =>
  task.archivedAt !== undefined || Boolean(task.closedBy) || Number(task.snoozedUntil) > now || Boolean(task.routineRunId)
  || (Boolean(task.openedBy) && !task.pinned && task.threadId !== owner.mainThreadId);

/** A bot's or room's conversations as the app lists them: the main one, the pinned ones, then the newest. */
export function chatsOf(owner: Rec, open: string | undefined, now: number, most = Infinity): Rec[] {
  const rank = (task: Rec): number => (task.threadId === owner.mainThreadId ? 0 : task.pinned ? 1 : 2);
  const tasks = [...(owner.tasks ?? []) as Rec[]].sort((a, b) => rank(a) - rank(b) || writtenAt(b) - writtenAt(a));
  let left = most;
  return tasks.filter((task) => task.threadId === open || (task.archivedAt === undefined && needsPerson(task)) || (!aside(owner, task, now) && left-- > 0));
}

export const placeOf = (owner: Rec, room: boolean, threadId: string = owner.threadId): Place => ({ owner: owner.id, room, threadId });

const coloursOf = (work: Workspace, owner: Rec, room: boolean): number[] =>
  room ? (owner.memberIds ?? []).slice(0, MOST_FACES).map((id: string) => work.speaker(id).colour) : [botColour(owner)];

/** A room has no activity of its own on the wire, only whether it works. */
const stateOf = (work: Workspace, owner: Rec, room: boolean, task?: Rec): BotState =>
  room ? (task ?? owner).working ? "working" : "idle"
    : !task ? botState(owner, work.held) : botState({ ...task, id: owner.id }, work.held);

/** The conversation each bot or room was last open at, by its id. */
export type LastOpen = ReadonlyMap<string, string>;

export function listed(work: Workspace, owner: Rec, room: boolean, last?: LastOpen): Listed {
  const chats = chatsOf(owner, undefined, 0);
  const left = last?.get(owner.id);
  return { kind: room ? "room" : "bot", place: placeOf(owner, room, left && owner.tasks?.some((task: Rec) => task.threadId === left) ? left : undefined), name: shown(owner.name), colours: coloursOf(work, owner, room), state: stateOf(work, owner, room),
    unread: Boolean(owner.unread) || chats.some((task) => task.unread), at: Math.max(0, ...chats.map(writtenAt)),
    about: shown(room ? (owner.memberIds ?? []).map((id: string) => work.bot(id)?.name).filter(Boolean).join(", ") : owner.title) };
}

export const listedChat = (work: Workspace, owner: Rec, room: boolean, task: Rec): Listed => ({
  kind: "chat", place: placeOf(owner, room, task.threadId), name: shown(task.title || "Untitled"), colours: coloursOf(work, owner, room),
  state: stateOf(work, owner, room, task), unread: Boolean(task.unread), at: writtenAt(task), about: shown(owner.name),
});

/** The bots and rooms in the app's order; the open one shows its conversations when it has more than one. */
export function sidebarRows(work: Workspace, open: Place | undefined, now: number, last?: LastOpen): SidebarRow[] {
  const rows: SidebarRow[] = [];
  for (const group of roster({ bots: work.bots, groups: work.rooms, sections: work.sections }, { pins: true })) {
    if (rows.length) rows.push({ kind: "gap" });
    if (group.title) rows.push({ kind: "title", title: group.title });
    for (const { owner, room } of [...group.bots.map((owner) => ({ owner, room: false })), ...group.rooms.map((owner) => ({ owner, room: true }))]) {
      const chats = open?.owner !== owner.id ? [] : [...(isNew(open!) ? [{ threadId: open!.threadId, title: NEW_TITLE }] : []), ...chatsOf(owner, open!.threadId, now, MOST_CHATS)];
      const within = chats.length > 1;
      rows.push({ kind: "listed", listed: listed(work, owner, room, last), here: open?.owner !== owner.id ? "no" : within ? "within" : "yes" });
      if (within) for (const task of chats) rows.push({ kind: "listed", listed: listedChat(work, owner, room, task), here: task.threadId === open!.threadId ? "yes" : "no" });
    }
  }
  return rows;
}

/** What one step up or down from the open conversation opens. A bot whose conversations are listed is no step itself. */
export function neighbour(rows: readonly SidebarRow[], by: -1 | 1): Place | undefined {
  const steps = rows.filter((row) => row.kind === "listed" && row.here !== "within");
  const at = steps.findIndex((row) => row.kind === "listed" && row.here === "yes");
  const next = at < 0 ? steps[0] : steps[(at + by + steps.length) % steps.length];
  return next?.kind === "listed" ? next.listed.place : undefined;
}

/** Everything that can be opened, the last one written in first. */
export function everywhere(work: Workspace, now: number): Listed[] {
  const owners = [...work.bots.filter((bot) => !bot.hidden).map((owner) => ({ owner, room: false })), ...work.rooms.filter((room) => !room.dm).map((owner) => ({ owner, room: true }))];
  return owners.flatMap(({ owner, room }) => chatsOf(owner, undefined, now).map((task) => listedChat(work, owner, room, task))).sort((a, b) => b.at - a.at);
}

/** Where a chat opened without a name begins: what waits for the person, else where someone wrote last. */
export function whereToBegin(work: Workspace, now: number): Place | undefined {
  const all = everywhere(work, now);
  const waiting = all.find((one) => one.state === "waiting on you");
  const first = sidebarRows(work, undefined, now).find((row) => row.kind === "listed");
  return waiting?.place ?? all[0]?.place ?? (first?.kind === "listed" ? first.listed.place : undefined);
}
