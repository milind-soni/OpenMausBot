import { useEffect, useMemo } from "react";

import { liveReplies, roomLiveSpeaker, settleLiveReplies, useLiveRow, useLiveTranscriptLayout, type LiveReplyItem } from "@/state/live-reply";
import type { Bot, Message } from "@/state/store";
import type { RoomThreadLine } from "../../../shared/room-threads";

const NOTHING: Message[] = [];
const SILENT = { id: "", role: "bot", kind: "text", text: "", at: 0 } as Message;

/** The streamed replies a feed row's own last lines already hold: the newest one they name, and all before it. */
export function heldBy(latest: readonly Pick<RoomThreadLine, "id">[] | undefined, items: readonly Pick<LiveReplyItem, "key" | "savedAs">[]): string[] {
  const ids = new Set((latest ?? []).flatMap((line) => line.id ?? []));
  return items.slice(0, items.findLastIndex((item) => item.savedAs !== undefined && ids.has(item.savedAs)) + 1).map((item) => item.key);
}

/** The answer being written in a feed row's thread, until the row's own last line is that answer. */
export function useLiveAnswer(threadId: string, { latest, working, ended }: { latest?: readonly RoomThreadLine[]; working: boolean; ended: boolean }, bots: readonly Bot[]): Message | null {
  const speaker = useMemo(() => roomLiveSpeaker(bots), [bots]);
  const row = useLiveTranscriptLayout(threadId, NOTHING, NOTHING, speaker).at(-1);
  const live = useLiveRow(threadId, row ?? SILENT);
  const held = heldBy(latest, liveReplies(threadId)), settled = held.join("|");
  useEffect(() => { if (settled) settleLiveReplies(threadId, settled.split("|")); }, [threadId, settled]);
  if (!row || held.some((key) => row.id.endsWith(key)) || (!working && (ended || (latest?.at(-1)?.at ?? 0) > row.at))) return null;
  return live;
}
