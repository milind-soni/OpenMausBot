import { useState } from "react";

import type { BoardItem, BoardItemCreateBody, BoardItemPatchBody, BoardItemResponse } from "../../../shared/board";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { keepWork } from "./work-store";

/** Why a change to work did not go through, in the person's words. */
export const workProblem = (reason: unknown): string =>
  reason instanceof ApiError && reason.status === 409 && reason.body?.code !== "board_file_changed" ? t("home.stale")
    : reason instanceof Error ? reason.message : t("home.failed");

async function sendWork(threadId: string | null, body: BoardItemCreateBody | BoardItemPatchBody): Promise<BoardItem> {
  const { item } = await api<BoardItemResponse>(threadId === null ? "/api/board/items" : `/api/board/items/${threadId}`, {
    method: threadId === null ? "POST" : "PATCH", body: JSON.stringify(body),
  });
  return item;
}

/** One change to work at a time, with what went wrong. `threadId` null makes a new item. */
export function useWorkChange() {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const change = async (threadId: string | null, body: BoardItemCreateBody | BoardItemPatchBody): Promise<BoardItem | null> => {
    if (busy) return null;
    setBusy(true); setProblem("");
    try {
      const item = await sendWork(threadId, body);
      keepWork(item);
      return item;
    } catch (reason) {
      setProblem(workProblem(reason));
      return null;
    } finally { setBusy(false); }
  };
  return { busy, problem, change, clear: () => setProblem(""), fail: (reason: unknown) => setProblem(workProblem(reason)) };
}
