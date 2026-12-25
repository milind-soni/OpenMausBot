import type { BoardItem } from "../../../shared/board";
import { intlLocale, t } from "@/lib/i18n";
import { workStatus } from "@/lib/room-work";
import { isPending, late, needsOwner } from "@/lib/team-work";
import type { Group } from "@/state/store";
import { workAsk } from "../inbox/waiting";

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

/** One quiet line about a piece of work: who has it, and when it is due or what it waits for. */
export function workFacts(item: BoardItem, words: WorkWords): Array<{ text: string; late?: true }> {
  const { you, bot, items, now } = words, ask = workAsk(item, you), holder = workHolder(item, words), last = item.handoff?.deliveries.at(-1);
  const facts: Array<{ text: string; late?: true } | null | undefined | false> = [];
  const say = (text: string | null | undefined) => { if (text) facts.push({ text }); };
  if (!isPending(item)) {
    say(item.decision ? item.createdBy.name : holder);
    if (item.state === "failed") say(t("room.work.stopped"));
    else { if (item.state === "cancelled") say(t("home.cancelled")); say(workDay(item.updatedAt)); }
    return facts.filter((fact) => !!fact);
  }
  if (ask === "review") say(t("home.asksApproval", { name: last ? bot(last.by) ?? last.by : holder ?? "" }));
  else if (ask === "returned") say(t("home.changesBy", { name: last?.reviewer ?? item.createdBy.name }));
  else if (ask === "assigned") say(t("home.by", { name: item.createdBy.id === you ? t("inbox.work.you") : bot(item.createdBy.id) ?? item.createdBy.name }));
  else if (ask === "question") say(t("ask.header.asks", { name: bot(item.holder?.botId ?? "") ?? holder ?? "" }));
  else if (needsOwner(item)) say(t("home.unassigned"));
  else if (item.state === "ready" && item.handoff?.phase !== "review" && item.forPerson) say(holder);
  else {
    const label = workStatus(item, you, bot, items)?.label;
    if (holder && !label?.includes(holder) && !(item.state === "ready" && item.handoff?.phase === "review")) say(holder);
    say(label);
  }
  const due = item.handoff?.dueAt;
  if (due) facts.push(late(item, now) ? { text: t("inbox.work.overdue", { date: workDay(due) }), late: true } : { text: t("home.dueOn", { date: workDay(due) }) });
  return facts.filter((fact) => !!fact);
}

/** The list: what waits on the person, the rest, and behind a fold what is finished; each the newest first. */
export function workLists(items: Iterable<BoardItem>, you: string | null, groups: ReadonlySet<string>): { mine: BoardItem[]; open: BoardItem[]; finished: BoardItem[] } {
  const lists = { mine: [] as BoardItem[], open: [] as BoardItem[], finished: [] as BoardItem[] };
  for (const item of [...items].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (!groups.has(item.groupId)) continue;
    (workAsk(item, you) ? lists.mine : item.state === "done" || item.state === "cancelled" ? lists.finished : lists.open).push(item);
  }
  return lists;
}

/** Where new work goes unless the person says otherwise: the group chat they have open, else Everyone, else the only one. */
export function workGroup(groups: readonly Pick<Group, "id" | "defaultKind">[], asked: string | undefined, open: string | null): string {
  const known = (id: string | null | undefined) => groups.some((group) => group.id === id);
  return known(asked) ? asked! : known(open) ? open! : (groups.find((group) => group.defaultKind === "team") ?? (groups.length === 1 ? groups[0] : undefined))?.id ?? "";
}
