import type { GroupGoalRunCardData } from "../../shared/group-goal-run";
import type { ConnectorCardData } from "../../shared/connector-card";
import { t } from "./i18n";
import type { LocaleKey } from "@/locales";
import type { DefaultBotFields } from "../../shared/default-bot";
import { hiddenFromSidebar, someoneElsesDefaultBot } from "./default-bot";
import { botShowsUnread } from "./bot-unread";
import { reorderNamesStable } from "../../shared/bot-order";

export const PINNED_SECTION_ID = "builtin:pinned";
export const UNREAD_SECTION_ID = "builtin:unread";
export const CHANNELS_SECTION_ID = "builtin:channels";
export const BOT_CHATS_SECTION_ID = "builtin:bot-chats";
export const BOTS_SECTION_ID = "builtin:bots";
export const ATTENTION_SECTION_ID = "builtin:attention";
export const TOOLS_SECTION_ID = "builtin:tools";

const USER_SECTION_PREFIX = "section:";

export type SidebarSectionId = string;
export type SectionDropPlace = "before" | "after";
export type SidebarDensityMode = "comfortable" | "icons";

const GOAL_RUN_PREVIEW_LABEL = {
  working: "routines.goal.working",
  completed: "routines.goal.completed",
  "needs-input": "routines.goal.needs-input",
  blocked: "routines.goal.blocked",
  "limit-reached": "routines.goal.limit-reached",
  paused: "routines.goal.paused",
  stopped: "routines.goal.stopped",
  failed: "routines.goal.failed",
} satisfies Record<GroupGoalRunCardData["status"], LocaleKey>;

export type SidebarBot = DefaultBotFields & {
  id: string;
  chiefOfStaff?: boolean;
  section?: string;
  pinned?: boolean;
  hidden?: boolean;
};

export type SidebarGroup = {
  id: string;
  section?: string;
  dm?: boolean;
};

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

export function userSectionId(name: string): SidebarSectionId {
  return `${USER_SECTION_PREFIX}${name}`;
}

export function userSectionName(id: SidebarSectionId): string | null {
  if (!id.startsWith(USER_SECTION_PREFIX)) return null;
  return id.slice(USER_SECTION_PREFIX.length);
}

export function sidebarSectionLabel(id: SidebarSectionId): string {
  if (id === PINNED_SECTION_ID) return "Pinned";
  if (id === UNREAD_SECTION_ID) return "Unread";
  if (id === CHANNELS_SECTION_ID) return "Group chats";
  if (id === BOT_CHATS_SECTION_ID) return "Bot threads";
  if (id === BOTS_SECTION_ID) return "Bots";
  return userSectionName(id) ?? id;
}

const SECTION_LABEL_KEYS: Record<string, LocaleKey> = {
  [PINNED_SECTION_ID]: "sidebar.section.pinned",
  [UNREAD_SECTION_ID]: "sidebar.section.unread",
  [CHANNELS_SECTION_ID]: "sidebar.section.channels",
  [BOT_CHATS_SECTION_ID]: "sidebar.section.botChats",
  [BOTS_SECTION_ID]: "sidebar.section.bots",
};

/** A section header's name in the person's language: the built-in sections are translated, a department keeps its own name. */
export function sidebarSectionHeading(id: string): string {
  const key = SECTION_LABEL_KEYS[id];
  return key ? t(key) : sidebarSectionLabel(id);
}

export function sidebarGoalRunPreview(run: GroupGoalRunCardData): string {
  const detail = run.detail?.replace(/\s+/g, " ").trim();
  const goal = run.goal.replace(/\s+/g, " ").trim();
  const summary = detail || goal;
  const label = t(GOAL_RUN_PREVIEW_LABEL[run.status]);
  return summary ? `${label}: ${summary}` : label;
}

export type SidebarConnectorPreviewKey = "connectors.card.connected" | "connectors.card.waiting" | "connectors.card.connectSecurely";

export function sidebarConnectorPreview(
  connector: Pick<ConnectorCardData, "label" | "status" | "dismissed">,
  say: (key: SidebarConnectorPreviewKey) => string,
): string {
  if (connector.dismissed) return connector.label;
  const key: SidebarConnectorPreviewKey = connector.status === "connected"
    ? "connectors.card.connected"
    : connector.status === "authorizing" ? "connectors.card.waiting" : "connectors.card.connectSecurely";
  return `${connector.label} · ${say(key)}`;
}

export function sidebarLayoutInteractive(density: SidebarDensityMode, query: string): boolean {
  return density !== "icons" && query.trim().length === 0;
}

export function sidebarSectionCollapsed(
  id: SidebarSectionId,
  collapsedIds: SidebarSectionId[],
  density: SidebarDensityMode,
  query: string,
): boolean {
  return sidebarLayoutInteractive(density, query) && collapsedIds.includes(id);
}

export function pinnedCircleThreadListVisible(
  circles: boolean,
  density: SidebarDensityMode,
  pinnedCount: number,
): boolean {
  return circles && density !== "icons" && pinnedCount > 0;
}

export function partitionSidebarBots<T extends SidebarBot>(
  bots: T[],
  options?: { universalPins?: boolean; viewerEmail?: string | null; welcoming?: string | null; searching?: boolean },
) {
  const universalPins = options?.universalPins === true;
  // A search also finds the viewer's own MausBot when it is hidden from the sidebar, so it can always be reached.
  const listed = (bot: T) => !hiddenFromSidebar(bot, options?.viewerEmail) || (options?.searching === true && Boolean(bot.defaultBot) && !someoneElsesDefaultBot(bot, options.viewerEmail));
  const visible = bots.filter((bot) => !bot.hidden && listed(bot) && bot.id !== options?.welcoming);
  // The pin flag is the server's, the same on every client. Only the main Chief keeps its own top slot when pins are
  // not universal (a device's layout choice); a pinned Chief of a group is listed with the other pinned bots.
  const pinnedBots = visible.filter((bot) => Boolean(bot.pinned) && (universalPins || !bot.chiefOfStaff || Boolean(bot.section)));
  const pinnedIds = new Set(pinnedBots.map((bot) => bot.id));
  const unsectionedChief = visible.find((bot) => bot.chiefOfStaff && !bot.section && !pinnedIds.has(bot.id)) ?? null;
  const sectionChiefs = visible.filter((bot) => bot.chiefOfStaff && Boolean(bot.section) && !pinnedIds.has(bot.id));
  const sectionedBots = visible.filter(
    (bot) => !bot.chiefOfStaff && Boolean(bot.section) && !pinnedIds.has(bot.id),
  );
  // A search can list two unsectioned Chiefs (the viewer's hidden MausBot and a shared Chief); the second is a bot row.
  const unsectionedBots = visible.filter(
    (bot) => (!bot.chiefOfStaff || (options?.searching === true && bot !== unsectionedChief)) && !bot.section && !pinnedIds.has(bot.id),
  );
  return { unsectionedChief, pinnedBots, sectionChiefs, sectionedBots, unsectionedBots };
}

export function withPrimaryTile<T extends SidebarBot>(parts: ReturnType<typeof partitionSidebarBots<T>>, defaultBotId: string | undefined) {
  const primary = parts.unsectionedChief
    ?? parts.pinnedBots.find((bot) => bot.chiefOfStaff && !bot.section)
    ?? [...parts.pinnedBots, ...parts.unsectionedBots].find((bot) => bot.id === defaultBotId)
    ?? null;
  if (!primary) return { ...parts, primary };
  const others = (bots: T[]) => bots.filter((bot) => bot.id !== primary.id);
  return { ...parts, primary, unsectionedChief: null, pinnedBots: others(parts.pinnedBots), unsectionedBots: others(parts.unsectionedBots) };
}

/** Bots that are working or waiting on the person move to the top of their own list (pinned, main, each department),
 * keeping the person's order among them; the rest follow in that same order. Only how the list is shown changes. */
export function activeBotsFirst<T>(parts: { pinnedBots: T[]; sectionedBots: T[]; unsectionedBots: T[] }, active: (bot: T) => boolean) {
  const first = (bots: T[]) => {
    const flags = bots.map(active);
    return [...bots.filter((_, index) => flags[index]), ...bots.filter((_, index) => !flags[index])];
  };
  return { pinnedBots: first(parts.pinnedBots), sectionedBots: first(parts.sectionedBots), unsectionedBots: first(parts.unsectionedBots) };
}

/** The departments to list: the given ones, then any other that a bot or a room shown here is filed under. */
export function sectionsInUse(names: readonly string[], filed: ReadonlyArray<{ section?: string | null }>): string[] {
  const result = [...names];
  for (const { section } of filed) if (section && !result.includes(section)) result.push(section);
  return result;
}

type UnreadListBot = {
  id: string;
  unread?: boolean;
  tasks?: ReadonlyArray<{ unread?: boolean; routineRunId?: string; archivedAt?: number; updatedAt?: number; createdAt?: number }> | null;
  messages?: ReadonlyArray<{ at: number }>;
  /** A row of the other place in the one list (place-rows.ts): when its conversations last moved there. */
  lastAt?: number;
};

/** The bot kept in Unread after it was opened from there, with the time it was listed by and the conversation open then. */
export type UnreadHold = { id: string; since: number; chat?: string };

function unreadSince(bot: UnreadListBot): number {
  const threads = (bot.tasks ?? []).filter((task) => task.unread && !task.routineRunId && task.archivedAt === undefined);
  if (threads.length === 0) return bot.messages?.at(-1)?.at ?? bot.lastAt ?? 0;
  return Math.max(...threads.map((task) => task.updatedAt ?? task.createdAt ?? 0));
}

/** Each bot showing unread, with the time Unread lists it by. */
export function unreadSinceByBot(bots: readonly UnreadListBot[]): Map<string, number> {
  return new Map(bots.filter(botShowsUnread).map((bot) => [bot.id, unreadSince(bot)]));
}

/** A bot that showed unread when its conversation `chat` was opened, or while it is open, stays in Unread where it was
 * until another conversation or view is open, so one opened by mistake can be marked unread again without looking for its
 * row. Another conversation of the same bot, or a blank new one, ends it too. */
export function nextUnreadHold(held: UnreadHold | null, openId: string | null, unreadBefore: ReadonlyMap<string, number>, chat?: string): UnreadHold | null {
  if (openId === null) return null;
  const same = held?.id === openId && held.chat === chat;
  const since = unreadBefore.get(openId);
  if (since !== undefined) return same && held.since === since ? held : { id: openId, since, chat };
  return same ? held : null;
}

/** Bots showing unread leave their department or the main list for one list of their own, newest first, and go back
 * once read; `held` stays listed where it was. Pinned bots and the main Chief keep their place above it. Only how the
 * list is shown changes. */
export function unreadBotsApart<T extends UnreadListBot>(parts: { sectionChiefs: T[]; sectionedBots: T[]; unsectionedBots: T[] }, enabled = true, held: UnreadHold | null = null) {
  if (!enabled) return { ...parts, unreadBots: [] as T[] };
  const listed = (bot: T) => botShowsUnread(bot) || bot.id === held?.id;
  const inPlace = (bots: T[]) => bots.filter((bot) => !listed(bot));
  const unreadBots = [...parts.unsectionedBots, ...parts.sectionChiefs, ...parts.sectionedBots].filter(listed)
    .map((bot) => ({ bot, since: held && !botShowsUnread(bot) ? held.since : unreadSince(bot) })).sort((a, b) => b.since - a.since).map(({ bot }) => bot);
  return { unreadBots, sectionChiefs: inPlace(parts.sectionChiefs), sectionedBots: inPlace(parts.sectionedBots), unsectionedBots: inPlace(parts.unsectionedBots) };
}

/** The rows of the bot list as shown, busy bots first and unread ones in a list of their own, with `filed`, every
 * shown bot that belongs to a department. `inPlace` is the saved order of the rows left where they belong: what a drag
 * or Alt+Up/Down arranges, so neither stores the shown order nor counts a row that Unread is listing. `unreadCount`
 * leaves out a row Unread only holds. */
export function sidebarBotRows<T extends UnreadListBot>(saved: { pinnedBots: T[]; sectionChiefs: T[]; sectionedBots: T[]; unsectionedBots: T[] }, busy: (bot: T) => boolean, unreadApart = true, held: UnreadHold | null = null) {
  const ordered = { ...saved, ...activeBotsFirst(saved, busy) };
  const shown = unreadBotsApart(ordered, unreadApart, held);
  return {
    pinnedBots: ordered.pinnedBots,
    filed: [...ordered.sectionedBots, ...ordered.sectionChiefs],
    ...shown,
    unreadCount: shown.unreadBots.filter(botShowsUnread).length,
    inPlace: unreadBotsApart(saved, unreadApart, held),
  };
}

type ActivityTask = { threadId?: string; routineRunId?: string; archivedAt?: number; lastThreadOrderAt?: number; updatedAt?: number; createdAt?: number };
type ActivityEntry = {
  tasks?: ReadonlyArray<ActivityTask> | null;
  /** The open conversation, whose messages `messages` holds. */
  threadId?: string;
  messages?: ReadonlyArray<{ at: number }>;
  lastAt?: number;
};

const countsAsActivity = (task: ActivityTask) => !task.routineRunId && task.archivedAt === undefined;

/** When a bot or room last had activity a person would look for: its newest listed conversation, its newest message, or
 * (a row of the other place) when its conversations last moved. Routine runs and archived threads do not count, nor do
 * the messages of one that is open. */
export function sidebarActivityAt(entry: ActivityEntry): number {
  const open = entry.threadId === undefined ? undefined : entry.tasks?.find((task) => task.threadId === entry.threadId);
  const messageAt = open && !countsAsActivity(open) ? 0 : entry.messages?.at(-1)?.at ?? 0;
  let latest = Math.max(messageAt, entry.lastAt ?? 0);
  for (const task of entry.tasks ?? []) {
    if (!countsAsActivity(task)) continue;
    latest = Math.max(latest, task.lastThreadOrderAt ?? task.updatedAt ?? task.createdAt ?? 0);
  }
  return Number.isFinite(latest) ? latest : 0;
}

/** Newest activity first; rows with the same time keep the order they were given. */
export function byRecentActivity<T extends ActivityEntry>(rows: readonly T[]): T[] {
  return rows.map((row, index) => ({ row, index, at: sidebarActivityAt(row) }))
    .sort((a, b) => b.at - a.at || a.index - b.index).map(({ row }) => row);
}

/** The bots and rooms of each list (main, each department, group chats, bot threads) newest activity first. Pinned
 * bots and department Chiefs keep their places: the person put them there. */
export function recentSidebarRows<B extends ActivityEntry, G extends ActivityEntry, P extends { sectionedBots: B[]; unsectionedBots: B[] }, R extends { botChats: G[]; sectionedRooms: G[]; unsectionedRooms: G[] }>(bots: P, rooms: R): { bots: P; rooms: R } {
  return {
    bots: { ...bots, sectionedBots: byRecentActivity(bots.sectionedBots), unsectionedBots: byRecentActivity(bots.unsectionedBots) },
    rooms: { ...rooms, botChats: byRecentActivity(rooms.botChats), sectionedRooms: byRecentActivity(rooms.sectionedRooms), unsectionedRooms: byRecentActivity(rooms.unsectionedRooms) },
  };
}

/** Each section's newest activity: the latest of the bots and rooms listed in it. */
export function sidebarSectionActivity<B extends ActivityEntry & { section?: string }, G extends ActivityEntry & { section?: string }>(lists: {
  sectionChiefs: readonly B[]; sectionedBots: readonly B[]; unsectionedBots: readonly B[];
  botChats: readonly G[]; sectionedRooms: readonly G[]; unsectionedRooms: readonly G[];
}): Map<SidebarSectionId, number> {
  const activity = new Map<SidebarSectionId, number>();
  const add = (id: SidebarSectionId, entries: ReadonlyArray<ActivityEntry>) => {
    for (const entry of entries) activity.set(id, Math.max(activity.get(id) ?? 0, sidebarActivityAt(entry)));
  };
  add(BOTS_SECTION_ID, lists.unsectionedBots);
  add(CHANNELS_SECTION_ID, lists.unsectionedRooms);
  add(BOT_CHATS_SECTION_ID, lists.botChats);
  for (const entry of [...lists.sectionChiefs, ...lists.sectionedBots, ...lists.sectionedRooms]) {
    if (entry.section) add(userSectionId(entry.section), [entry]);
  }
  return activity;
}

/** Pinned first, as the person keeps it, then every other section newest activity first; ties keep their order. */
export function recentSidebarSections(ids: readonly SidebarSectionId[], activity: ReadonlyMap<SidebarSectionId, number>): SidebarSectionId[] {
  const rest = ids.filter((id) => id !== PINNED_SECTION_ID)
    .map((id, index) => ({ id, index, at: activity.get(id) ?? 0 }))
    .sort((a, b) => b.at - a.at || a.index - b.index).map(({ id }) => id);
  return ids.includes(PINNED_SECTION_ID) ? [PINNED_SECTION_ID, ...rest] : rest;
}

/** Unread sits under the pinned bots when they lead the list and above everything else otherwise. */
export function withUnreadSection(ids: SidebarSectionId[], shown: boolean): SidebarSectionId[] {
  if (!shown) return ids;
  return ids[0] === PINNED_SECTION_ID ? [PINNED_SECTION_ID, UNREAD_SECTION_ID, ...ids.slice(1)] : [UNREAD_SECTION_ID, ...ids];
}

export function partitionSidebarGroups<T extends SidebarGroup>(groups: T[]) {
  const botChats = groups.filter((group) => Boolean(group.dm));
  const rooms = groups.filter((group) => !group.dm);
  const sectionedRooms = rooms.filter((group) => Boolean(group.section));
  const unsectionedRooms = rooms.filter((group) => !group.section);
  return { botChats, sectionedRooms, unsectionedRooms };
}

export function orderedSidebarSections(
  present: SidebarSectionId[],
  savedOrder: SidebarSectionId[],
): SidebarSectionId[] {
  const visible = unique(present);
  const visibleSet = new Set(visible);
  const result = unique(savedOrder).filter((id) => visibleSet.has(id));
  if (result.length === 0) return visible;

  for (const id of visible) {
    if (result.includes(id)) continue;
    const naturalIndex = visible.indexOf(id);
    const naturalPredecessors = visible.slice(0, naturalIndex).reverse();
    const naturalSuccessors = visible.slice(naturalIndex + 1);
    const predecessor = naturalPredecessors.find((candidate) => result.includes(candidate));
    const successor = naturalSuccessors.find((candidate) => result.includes(candidate));
    const predecessorIndex = predecessor ? result.indexOf(predecessor) : -1;
    const successorIndex = successor ? result.indexOf(successor) : -1;

    if (predecessorIndex >= 0 && (successorIndex < 0 || predecessorIndex < successorIndex)) {
      result.splice(predecessorIndex + 1, 0, id);
    } else if (successorIndex >= 0) {
      result.splice(successorIndex, 0, id);
    } else {
      result.push(id);
    }
  }
  return result;
}

export const SIMPLE_FIRST_SECTION_IDS: readonly SidebarSectionId[] = [PINNED_SECTION_ID, BOTS_SECTION_ID, CHANNELS_SECTION_ID, BOT_CHATS_SECTION_ID];

export function simpleSidebarSections(ids: SidebarSectionId[]): SidebarSectionId[] {
  return [
    ...SIMPLE_FIRST_SECTION_IDS.filter((id) => ids.includes(id)),
    ...ids.filter((id) => !SIMPLE_FIRST_SECTION_IDS.includes(id)),
  ];
}

export function simpleOrderedSections(ordered: SidebarSectionId[], simpleSaved: SidebarSectionId[]): SidebarSectionId[] {
  return orderedSidebarSections(simpleSidebarSections(ordered), simpleSaved);
}

export function moveSection(
  ids: SidebarSectionId[],
  id: SidebarSectionId,
  direction: -1 | 1,
): SidebarSectionId[] {
  const index = ids.indexOf(id);
  const destination = index + direction;
  if (index < 0 || destination < 0 || destination >= ids.length) return ids;
  const result = [...ids];
  const [moved] = result.splice(index, 1);
  result.splice(destination, 0, moved!);
  return result;
}

export function placeSection(
  ids: SidebarSectionId[],
  fromId: SidebarSectionId,
  targetId: SidebarSectionId,
  place: SectionDropPlace,
): SidebarSectionId[] {
  if (fromId === targetId || !ids.includes(fromId) || !ids.includes(targetId)) return ids;
  const result = ids.filter((id) => id !== fromId);
  let destination = result.indexOf(targetId);
  if (place === "after") destination += 1;
  result.splice(destination, 0, fromId);
  return result;
}

export function mergeSectionOrder(
  savedOrder: SidebarSectionId[],
  visibleOrder: SidebarSectionId[],
): SidebarSectionId[] {
  const saved = unique(savedOrder);
  const result = unique(visibleOrder);
  const included = new Set(result);

  for (let savedIndex = 0; savedIndex < saved.length; savedIndex += 1) {
    const id = saved[savedIndex]!;
    if (included.has(id)) continue;
    let destination = result.length;
    let foundPredecessor = false;
    for (let previous = savedIndex - 1; previous >= 0; previous -= 1) {
      const previousPosition = result.indexOf(saved[previous]!);
      if (previousPosition >= 0) {
        destination = previousPosition + 1;
        foundPredecessor = true;
        break;
      }
    }
    if (!foundPredecessor) {
      for (let next = savedIndex + 1; next < saved.length; next += 1) {
        const nextPosition = result.indexOf(saved[next]!);
        if (nextPosition >= 0) {
          destination = nextPosition;
          break;
        }
      }
    }
    result.splice(destination, 0, id);
    included.add(id);
  }
  return result;
}

/** The departments in the workspace's order, the same on every device: the places they hold in `ids` are filled in
 * `departments` order. Built-in sections, and a department the workspace does not list, keep their places. */
export function withDepartmentOrder(ids: SidebarSectionId[], departments: readonly string[]): SidebarSectionId[] {
  return reorderNamesStable(ids, departments.map(userSectionId));
}

/** The departments in `ids`, by name, in that order. */
export function departmentsIn(ids: readonly SidebarSectionId[]): string[] {
  return ids.flatMap((id) => userSectionName(id) ?? []);
}

export function sameSectionOrder(a: SidebarSectionId[], b: SidebarSectionId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}
