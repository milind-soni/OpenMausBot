import type { BoardItem, BoardItemResponse, BoardPersonMove } from "../../shared/board";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";

/** Where a room thread's piece of work stands, in a few words: shown on its feed row and over it when it is open. Only a
 * thread a bot split off as work (a board item, docs/team-board.md) has one. */
export interface WorkStatus {
  kind: "next" | "working" | "needs" | "blocked" | "done" | "stopped";
  label: string;
  /** `needs` only: it waits on someone else, so it does not wait on the viewer. */
  someoneElse?: true;
}

/** Hierarchy from ink: what waits on a person or is blocked reads first, a bot at work next, the rest quietly. */
export const WORK_INK: Record<WorkStatus["kind"], string> = {
  needs: "font-medium text-ink",
  blocked: "font-medium text-ink",
  working: "text-ink-secondary",
  next: "text-ink-tertiary",
  done: "text-ink-tertiary",
  stopped: "text-ink-tertiary",
};

function blockedNeeds(item: BoardItem, byThread?: ReadonlyMap<string, BoardItem>): BoardItem[] {
  if (!byThread || item.state !== "waiting") return [];
  return item.needs
    .map((id) => byThread.get(id))
    .filter((need): need is BoardItem => Boolean(need && (need.state === "failed" || need.state === "cancelled")));
}

/** The one status a work item shows. `viewer` is the viewer's person key, as `question.person` names whoever was asked:
 * a question to nobody in particular is for whoever sees it. A cancelled item shows nothing. */
export function workStatus(
  item: BoardItem | undefined,
  viewer: string | null,
  botName: (botId: string) => string | undefined,
  byThread?: ReadonlyMap<string, BoardItem>,
): WorkStatus | null {
  if (!item) return null;
  switch (item.state) {
    case "waiting":
    case "ready": {
      if (blockedNeeds(item, byThread).length > 0) {
        return { kind: "blocked", label: t("room.work.blocked") };
      }
      if (item.forPerson) {
        return item.forPerson.key === viewer ? { kind: "needs", label: t("room.work.needsYou") }
          : { kind: "needs", label: t("room.work.needsName", { name: item.forPerson.name }), someoneElse: true };
      }
      if (item.forDepartment) return { kind: "needs", label: t("room.work.needsName", { name: item.forDepartment }), someoneElse: true };
      return { kind: "next", label: t("room.work.upNext") };
    }
    case "working": {
      if (item.later) return { kind: "next", label: t("room.work.setAside") };
      const name = item.holder ? botName(item.holder.botId) : undefined;
      return { kind: "working", label: name ? t("room.work.botWorking", { name }) : t("room.work.working") };
    }
    case "needs_person": {
      const asked = item.question?.person;
      if (!asked || asked === viewer) return { kind: "needs", label: t("room.work.needsYou") };
      const name = item.question?.name?.trim();
      return { kind: "needs", label: name ? t("room.work.needsName", { name }) : t("room.work.needsAnswer"), someoneElse: true };
    }
    case "done":
      return { kind: "done", label: t("room.work.done") };
    case "failed":
      return { kind: "stopped", label: t("room.work.stopped") };
    case "cancelled":
      return null;
  }
}

/** Concise hover detail for a work item's status: why it stopped, what blocks it, what was asked, or its set-aside note. */
export function workDetail(item: BoardItem | undefined, byThread?: ReadonlyMap<string, BoardItem>): string | undefined {
  if (!item) return undefined;
  if (item.state === "waiting") {
    const blocked = blockedNeeds(item, byThread);
    if (blocked.length > 0) return t("room.work.blockedBy", { titles: blocked.map((need) => need.title).join(", ") });
    if (byThread && item.needs.length > 0) {
      const pending = item.needs
        .map((id) => byThread.get(id))
        .filter((need): need is BoardItem => Boolean(need && need.state !== "done"))
        .map((need) => need.title);
      if (pending.length > 0) return t("room.work.waitingOn", { titles: pending.join(", ") });
    }
    return undefined;
  }
  if (item.state === "working" && item.later?.note) return item.later.note;
  if (item.state === "needs_person" && item.question?.text) return item.question.text;
  if ((item.state === "failed" || item.state === "done") && item.result) return item.result;
  return undefined;
}

export interface WorkMoveOption {
  move: BoardPersonMove;
  label: string;
}

/** The person actions currently valid for a work item's state. */
export function workMoves(item: Pick<BoardItem, "state"> | null | undefined): WorkMoveOption[] {
  if (!item) return [];
  switch (item.state) {
    case "failed":
      return [{ move: "reopen", label: t("room.work.tryAgain") }];
    case "done":
    case "cancelled":
      return [{ move: "reopen", label: t("room.work.reopen") }];
    case "needs_person":
      return [
        { move: "done", label: t("room.work.markDone") },
        { move: "release", label: t("room.work.handBack") },
        { move: "cancel", label: t("room.work.cancel") },
      ];
    case "waiting":
    case "ready":
    case "working":
      return [
        { move: "done", label: t("room.work.markDone") },
        { move: "cancel", label: t("room.work.cancel") },
      ];
  }
}

export async function moveRoomWork(threadId: string, move: BoardPersonMove): Promise<BoardItem> {
  const response = await api<BoardItemResponse>(`/api/board/items/${encodeURIComponent(threadId)}`, {
    method: "PATCH",
    body: JSON.stringify({ move }),
  });
  return response.item;
}
