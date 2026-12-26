import type { Action, Bot, Group } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { hiddenFromSidebar } from "@/lib/default-bot";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import type { SearchHit } from "@/lib/search-hit";
import { localizedTaskTitle } from "@/lib/task-title";
import { MAIN_THREAD_TITLE, SHARED_CHAT_TITLE } from "../../../shared/wire";
import { threadRecency } from "../SidebarThreadRow";
import { conversationKind } from "./conversations";
import { untouchedChief } from "./list";

/** `action`: what going there is; the archived bots are a sheet, which has none. */
export interface SearchPage { id: string; name: string; words?: readonly string[]; action?: Action }

export type Named =
  | { kind: "bot"; key: string; name: string; at: number; bot: Bot }
  | { kind: "group"; key: string; name: string; at: number; group: Group }
  | { kind: "person"; key: string; name: string; at: number; person: TeamPerson }
  | { kind: "page"; key: string; name: string; at: number; page: SearchPage }
  | { kind: "conversation"; key: string; name: string; at: number; bot: Bot; threadId: string };

/** The factory title of a conversation nobody has written in. */
const UNTITLED = "New thread";
const MOST = 12;

/** How well a name fits what was typed: its beginning, then the beginning of a later word, then anywhere in it. */
export function nameFit(name: string, query: string): 0 | 1 | 2 | null {
  const text = name.toLowerCase();
  if (text.startsWith(query)) return 0;
  const at = text.indexOf(query);
  if (at < 0) return null;
  for (let from = at; from >= 0; from = text.indexOf(query, from + 1)) if (/[\s\p{P}]/u.test(text[from - 1] ?? " ")) return 1;
  return 2;
}

/** Everyone, every bot, group chat, page and conversation, the person's own or shared with them, that can be opened by
 * name. Pages come in the order given. */
export function searchable({ bots, groups, people, pages, viewer }: {
  bots: readonly Bot[]; groups: readonly Group[]; people: readonly TeamPerson[]; pages: readonly SearchPage[]; viewer: string | null;
}): Named[] {
  const found: Named[] = [];
  for (const bot of bots) {
    if (bot.hidden || isPlaceId(bot.id) || hiddenFromSidebar(bot, viewer) || untouchedChief(bot)) continue;
    const talks = (bot.tasks ?? []).flatMap((task) => { const kind = task.routineRunId ? null : conversationKind(bot, task); return kind === "own" || kind === "shared" ? [{ task, kind }] : []; });
    found.push({ kind: "bot", key: bot.id, name: bot.name, at: Math.max(0, ...talks.map(({ task, kind }) => (kind === "own" ? threadRecency(task) : 0))), bot });
    for (const { task } of talks) if (task.title && task.title !== UNTITLED && task.threadId !== bot.mainThreadId)
      found.push({ kind: "conversation", key: task.threadId, name: localizedTaskTitle(task.title), at: threadRecency(task), bot, threadId: task.threadId });
  }
  for (const group of groups) if (!group.dm) found.push({ kind: "group", key: group.id, name: groupDisplayName(group), at: group.messages.at(-1)?.at ?? group.createdAt, group });
  for (const person of people) if (!person.you) found.push({ kind: "person", key: `person:${person.email}`, name: person.name, at: 0, person });
  for (const [index, page] of pages.entries()) found.push({ kind: "page", key: `page:${page.id}`, name: page.name, at: pages.length - index, page });
  return found;
}

/** Fewer letters than this fit too many of a page's other words. */
export const WHOLE_WORDS = 4;
const ORDER = { bot: 0, person: 0, group: 0, page: 1, conversation: 2 } as const;

function fitOf(item: Named, query: string): number | null {
  const fit = nameFit(item.name, query);
  if (fit !== null) return fit;
  if (item.kind === "person" && item.person.email.toLowerCase().startsWith(query)) return 1;
  return item.kind === "page" && query.length >= WHOLE_WORDS && item.page.words?.some((word) => word.startsWith(query)) ? 2 : null;
}

/** The best fits first; among equals who and what before pages and conversations, then the newest. */
export function findByName(items: readonly Named[], typed: string): Named[] {
  const query = typed.trim().toLowerCase();
  if (!query) return [];
  return items.flatMap((item) => { const fit = fitOf(item, query); return fit === null ? [] : [{ item, fit }]; })
    .sort((a, b) => a.fit - b.fit || ORDER[a.item.kind] - ORDER[b.item.kind] || b.item.at - a.item.at || a.item.name.localeCompare(b.item.name))
    .slice(0, MOST).map(({ item }) => item);
}

const NO_NAME = [UNTITLED, MAIN_THREAD_TITLE, SHARED_CHAT_TITLE];

/** The conversation a found line is from, by the name this page gives it, or as the server names one this page's lists leave
 * out, such as a finished automation run. Nothing for one without a name of its own, or named after the line itself. */
export function conversationOf(hit: SearchHit, bots: readonly Bot[], groups: readonly Group[]): string | undefined {
  const bot = bots.find((one) => one.id === hit.botId), of = bot?.tasks?.find((task) => task.threadId === hit.threadId);
  if (bot && of && conversationKind(bot, of) === "everyone") return t("task.sharedChat");
  const title = (of ?? groups.find((one) => one.id === hit.groupId)?.tasks?.find((task) => task.threadId === hit.threadId))?.title ?? hit.task;
  return title && !NO_NAME.includes(title) && !hit.snippet.startsWith(title.replace(/…$/, "")) ? title : undefined;
}

const BEFORE = 24;

/** A found line cut so that what matched is near its start and stays on screen. */
export function aroundMatch({ snippet, matchStart, matchLength }: { snippet: string; matchStart: number; matchLength: number }): { before: string; match: string; after: string } {
  const start = matchStart > BEFORE ? snippet.indexOf(" ", matchStart - BEFORE) + 1 : 0;
  const from = start > 0 && start <= matchStart ? start : matchStart > BEFORE ? matchStart : 0;
  return {
    before: (from > 0 ? "…" : "") + snippet.slice(from, matchStart), match: snippet.slice(matchStart, matchStart + matchLength), after: snippet.slice(matchStart + matchLength),
  };
}
