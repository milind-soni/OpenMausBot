import { accessFromVisibility } from "../../../shared/bot-access";
import { botOwner } from "../../../shared/bot-owner";
import type { DepartmentPerson } from "../../../shared/departments";
import type { DirectChat } from "../../../shared/direct-messages";
import { hiddenFromSidebar, myDefaultBot } from "@/lib/default-bot";
import { isPlaceId } from "@/lib/place-chat";
import type { Bot, Group, Task } from "@/state/store";
import { ownChatOf, type TeamChats } from "@/state/team-chats";
import { sideOfThread, teamsBot, teamThreadOf } from "@/state/team-side";
import { departmentRoomShown } from "../DefaultGroupRow";
import { isArchived, threadRecency } from "../SidebarThreadRow";
import { sharedForPerson, spokenIn } from "./conversations";

/** The conversation a bot's row stands for: `threadId` is null until the person has one, which a click makes. `shared`:
 * the bot's shared chat, for someone who may only read it. */
export interface RowChat {
  threadId: string | null; shared: boolean; unread: boolean; waiting: boolean; working: boolean;
  /** The messages this page holds of the bot are from a conversation of the person's, or from one others read too that is for them. */
  mine: boolean;
  /** Something was said between the person and the bot; opening a bot to look at it is not that. */
  talked: boolean;
  at: number;
}

export type TeamRow =
  | { kind: "bot"; key: string; at: number; bot: Bot; chat: RowChat }
  | { kind: "group"; key: string; at: number; group: Group }
  | { kind: "everyone"; key: string; at: number }
  | { kind: "person"; key: string; at: number; direct: DirectChat };

const wants = (task: Task) => task.activity === "waiting-on-you" || Boolean(task.unread);
const newestFirst = (a: Task, b: Task) => threadRecency(b) - threadRecency(a);

/** A row is the person's own conversation, the one with something new first, or one others read too that is for them, while
 * that has something new. Someone who may only read a bot has none, so their row is its shared chat once that has. */
export function rowChat(bot: Bot, team: TeamChats): RowChat {
  const open = (bot.tasks ?? []).filter((task) => !task.routineRunId && !isArchived(task));
  const own = open.filter((task) => sideOfThread(bot, task.threadId) === "me").sort(newestFirst);
  const read = open.filter((task) => sharedForPerson(task) && !own.includes(task)).sort(newestFirst);
  const home = own.find((task) => task.threadId === ownChatOf(bot, team));
  const news = home && wants(home) ? home : [...own, ...read].find(wants);
  const shared = bot.yourAccess === "view" && teamsBot(bot) ? open.find((task) => task.threadId === teamThreadOf(bot)) : undefined;
  const chat = news ?? home ?? (shared && wants(shared) ? shared : undefined);
  const said = [...own, ...read].filter(spokenIn), heard = chat && wants(chat) ? [...said, chat] : said;
  return {
    threadId: chat?.threadId ?? null, shared: chat !== undefined && chat === shared,
    unread: chat !== undefined && Boolean(chat.unread), waiting: chat?.activity === "waiting-on-you",
    mine: sideOfThread(bot, bot.threadId) === "me" || sharedForPerson(bot.tasks?.find((task) => task.threadId === bot.threadId)),
    working: [...own, ...read].some((task) => task.activity !== "waiting-on-you" && (task.busy === true || task.activity === "working")),
    talked: heard.length > 0, at: Math.max(0, ...heard.map(threadRecency)),
  };
}

export interface TeamListInput {
  bots: readonly Bot[];
  groups: readonly Group[];
  directs: readonly DirectChat[];
  team: TeamChats;
  viewer: string | null;
  admin: boolean;
  members: Readonly<Record<string, readonly DepartmentPerson[]>>;
  selectedId: string | null;
  /** Whether "Everyone" is offered before anyone opened it: more people than this one, and nobody deleted it. */
  everyone: boolean;
}

/** The Chief a new place starts with, before anyone has said a word to it. */
export const untouchedChief = (bot: Bot) => Boolean(bot.chiefOfStaff) && !botOwner(bot) && !(bot.tasks ?? []).some(spokenIn);

/** An admin may open every bot of the team, so their list keeps to the ones that are for them: their own, nobody's, the
 * ones shared with them, and any they already talk to. */
function forViewer(bot: Bot, chat: RowChat, { admin, viewer, members, selectedId }: TeamListInput): boolean {
  if (bot.id === selectedId || chat.talked) return true;
  if (untouchedChief(bot)) return false;
  if (!admin) return true;
  const owner = botOwner(bot);
  if (!owner || owner === viewer) return true;
  const access = bot.access ?? accessFromVisibility(bot.visibility);
  const department = members[bot.section?.trim() ?? ""] ?? [];
  return access.everyone !== "none" || (viewer !== null && (viewer in access.people || department.some((person) => person.email?.toLowerCase() === viewer)));
}

/** A group nobody asked for is made as it is first opened, which is no news of it. */
const roomRecency = (group: Group) =>
  Math.max(group.defaultKind ? 0 : group.createdAt, group.messages.at(-1)?.at ?? 0, ...(group.tasks ?? []).filter(spokenIn).map(threadRecency));

/** When the person came to this team, which is when their own MausBot was made; 0 without one. */
function joinedAt(maus: Bot | undefined): number {
  const made = (maus?.tasks ?? []).map((task) => task.createdAt);
  return made.length ? Math.min(...made) : 0;
}

/** Past `FEW` bots the person has not talked to yet, the list has the first `SHOWN` of them and "N more". */
const FEW = 6, SHOWN = 4;

/** Everyone and every bot the person talks to, in one list: their own MausBot, then the newest first, then the bots shared
 * with them that they have not talked to yet, by name, and last the groups that were quiet since before the person came.
 * `more`: how many bots are left out until asked for. */
export function teamList(input: TeamListInput, everything = false): { rows: TeamRow[]; more: number } {
  const { bots, groups, directs, team, viewer, selectedId } = input;
  const own: TeamRow[] = [], talked: TeamRow[] = [], fresh: TeamRow[] = [], past: TeamRow[] = [];
  const joined = joinedAt(myDefaultBot(bots, viewer));
  for (const bot of bots) {
    if (bot.hidden || isPlaceId(bot.id) || hiddenFromSidebar(bot, viewer)) continue;
    const chat = rowChat(bot, team);
    if (!forViewer(bot, chat, input)) continue;
    const row: TeamRow = { kind: "bot", key: bot.id, at: chat.at, bot, chat };
    (bot.defaultBot ? own : chat.talked ? talked : fresh).push(row);
  }
  for (const group of groups) {
    if (group.dm && group.id !== selectedId && !group.unread) continue;
    if (group.defaultKind === "department" && !departmentRoomShown(group, selectedId)) continue;
    const at = roomRecency(group);
    (at > 0 && at < joined ? past : talked).push({ kind: "group", key: group.id, at, group });
  }
  for (const direct of directs) talked.push({ kind: "person", key: `person:${direct.email}`, at: direct.at, direct });
  for (const some of [talked, past]) some.sort((a, b) => b.at - a.at);
  if (input.everyone && !groups.some((group) => !group.dm && group.defaultKind === "team") && bots.some((bot) => !bot.hidden && !bot.defaultBot && teamsBot(bot)))
    talked.push({ kind: "everyone", key: "everyone", at: 0 });
  fresh.sort((a, b) => (a.kind === "bot" && b.kind === "bot" ? a.bot.name.localeCompare(b.bot.name) : 0));
  const kept = everything || fresh.length <= FEW ? fresh : fresh.filter((row, at) => at < SHOWN || row.key === selectedId);
  return { rows: [...own, ...talked, ...kept, ...past], more: fresh.length - kept.length };
}
