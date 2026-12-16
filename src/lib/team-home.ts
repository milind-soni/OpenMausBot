import type { BoardItem } from "../../shared/board";
import type { Group, Message } from "@/state/store";
import { t } from "@/lib/i18n";

export type TeamView = { text?: string; groupId?: string; threadId?: string };
export const TEAM_HOME = "omb:team-home";
export function openTeamHome(detail: TeamView = {}) {
  window.dispatchEvent(new CustomEvent(TEAM_HOME, { detail }));
}

export const isPending = (item: BoardItem) => !["done", "cancelled", "failed"].includes(item.state);
export const needsOwner = (item: BoardItem) => item.state === "ready" && !item.forBotId && !item.forPerson && !item.forDepartment;
export const late = (item: BoardItem, now: number) => isPending(item) && Boolean(item.handoff?.dueAt && item.handoff.dueAt < now);
export function needsAttention(item: BoardItem, now: number) {
  return needsOwner(item) || late(item, now) || item.state === "failed" || item.state === "waiting"
    || item.state === "needs_person" || (item.state === "ready" && item.handoff?.phase === "review");
}

export function catchUpThreads(group: Group, since: number) {
  return (group.tasks ?? []).filter(task => !task.archivedAt && (task.updatedAt ?? task.createdAt) >= since)
    .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt)).slice(0, 8);
}

export function catchUpBrief(groupId: string, since: number, work: readonly BoardItem[],
  threads: { title: string; messages: readonly Message[] }[]) {
  const rows = work.filter(item => item.groupId === groupId && item.updatedAt >= since).slice(0, 20)
    .map(item => [item.title, item.decision ? t("home.decision") : item.state, item.handoff?.phase, item.forPerson?.name,
      item.question?.text, item.result].filter(Boolean).join(" · ").slice(0, 400));
  for (const { title, messages } of threads) {
    const lines = messages.filter(line => !line.peopleOnly && line.at >= since && line.kind === "text" && (line.role === "user" || line.role === "bot") && line.text?.trim())
      .slice(-12).map(line => [line.sender?.name ?? line.from?.name, line.text?.slice(0, 320)].filter(Boolean).join(" · "));
    if (lines.length) rows.push([title, ...lines].join("\n"));
  }
  return rows.length ? t("home.prompt") + "\n\n" + rows.join("\n\n").slice(0, 18000) : "";
}
