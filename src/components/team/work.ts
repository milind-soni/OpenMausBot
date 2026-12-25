import type { BoardItem } from "../../../shared/board";
import { intlLocale, t } from "@/lib/i18n";
import { workStatus } from "@/lib/room-work";
import { isPending, late, needsOwner } from "@/lib/team-work";
import type { Group } from "@/state/store";
import { workAsk, workAskLine } from "../inbox/waiting";

export const workDay = (at: number) => new Date(at).toLocaleDateString(intlLocale(), { month: "short", day: "numeric" });

export interface WorkWords {
  you: string | null;
  bot: (id: string) => string | undefined;
  items: ReadonlyMap<string, BoardItem>;
  now: number;
}

/** Whoever this work was given to, by name; undefined while it is nobody's. */
export function workHolder(item: BoardItem, { you, bot }: Pick<WorkWords, "you" | "bot">): string | undefined {
  const target = item.handoff?.target;
  const person = target?.kind === "person" ? target : target ? undefined : item.forPerson;
  if (person) return person.key === you ? t("inbox.work.you") : person.name;
  return bot((target?.kind === "bot" ? target.id : undefined) ?? item.holder?.botId ?? item.forBotId ?? "") ?? item.forDepartment;
}

/** A piece of work the person said yes to and has not handed in yet. */
export const isAccepted = (item: BoardItem, you: string | null): boolean =>
  item.state === "ready" && item.handoff?.phase === "accepted" && item.forPerson?.key === you;

export function dueFact(item: BoardItem, now: number): { text: string; late?: true } | null {
  const due = item.handoff?.dueAt;
  if (!due) return null;
  return late(item, now) ? { text: t("inbox.work.overdue", { date: workDay(due) }), late: true } : { text: t("home.dueOn", { date: workDay(due) }) };
}

function standing(item: BoardItem, { you, bot, items }: WorkWords): string | undefined {
  if (item.state === "ready" && item.handoff?.phase === "review" && item.forPerson) return t("inbox.work.awaitsApproval", { name: item.forPerson.name });
  if (item.state !== "waiting") return workStatus(item, you, bot, items)?.label;
  const needs = item.needs.map((id) => items.get(id)).filter((need): need is BoardItem => Boolean(need && need.state !== "done"));
  const blocked = needs.find((need) => need.state === "cancelled" || need.state === "failed");
  if (blocked) return t("inbox.work.blockedBy", { title: blocked.title });
  return needs[0] ? t("inbox.work.awaits", { title: needs[0].title }) : t("room.work.waiting");
}

export function workFacts(item: BoardItem, words: WorkWords): Array<{ text: string; late?: true }> {
  const { you, bot, now } = words, ask = workAsk(item, you), holder = workHolder(item, words);
  const facts: Array<{ text: string; late?: true } | null | undefined | false> = [];
  const say = (text: string | null | undefined) => { if (text) facts.push({ text }); };
  if (!isPending(item)) {
    say(item.decision ? item.createdBy.name : holder);
    if (item.state === "failed") say(t("room.work.stopped"));
    else { if (item.state === "cancelled") say(t("home.cancelled")); say(workDay(item.updatedAt)); }
    return facts.filter((fact) => !!fact);
  }
  const asked = ask && workAskLine(item, ask, bot);
  if (asked) say(asked);
  else if (ask === "assigned" || isAccepted(item, you)) say(item.createdBy.id === you ? t("inbox.work.own") : t("home.by", { name: bot(item.createdBy.id) ?? item.createdBy.name }));
  else if (ask === "question") say(t("ask.header.asks", { name: bot(item.holder?.botId ?? "") ?? holder ?? "" }));
  else if (needsOwner(item)) say(t("home.unassigned"));
  else if (item.state === "ready" && item.handoff?.phase !== "review" && item.forPerson) say(holder);
  else {
    const label = standing(item, words);
    if (holder && !label?.includes(holder) && !(item.state === "ready" && item.handoff?.phase === "review")) say(holder);
    say(label);
  }
  facts.push(dueFact(item, now));
  return facts.filter((fact) => !!fact);
}

/** The list: what waits on the person, their accepted work included, the rest, and behind a fold what is finished; each the newest first. */
export function workLists(items: Iterable<BoardItem>, you: string | null, groups: ReadonlySet<string>): { mine: BoardItem[]; open: BoardItem[]; finished: BoardItem[] } {
  const lists = { mine: [] as BoardItem[], open: [] as BoardItem[], finished: [] as BoardItem[] };
  for (const item of [...items].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (!groups.has(item.groupId)) continue;
    (workAsk(item, you) || isAccepted(item, you) ? lists.mine : item.state === "done" || item.state === "cancelled" ? lists.finished : lists.open).push(item);
  }
  return lists;
}

/** The team's own group chat before anyone opened it. */
export const EVERYONE = "everyone";

/** Where new work can go: the person's group chats, and Everyone even before anyone opened it. */
export const workPlaces = (groups: readonly Group[], everyoneRemoved: boolean): string[] =>
  [...(groups.some((group) => group.defaultKind === "team") || (everyoneRemoved && groups.length) ? [] : [EVERYONE]), ...groups.map((group) => group.id)];

/** Where it goes unless the person says otherwise: the group chat it came from or they have open, else Everyone, else the only one. */
export function workPlace(groups: readonly Group[], places: readonly string[], asked: string | undefined, open: string | null): string {
  return [asked, open, EVERYONE, groups.find((group) => group.defaultKind === "team")?.id, places.length === 1 ? places[0] : undefined].find((place) => place && places.includes(place)) ?? "";
}
