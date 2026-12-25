import { useEffect, useRef, useState } from "react";

import { activityPreview } from "@/lib/failed-turn";
import { t } from "@/lib/i18n";
import { plainPreviewText } from "@/lib/plain-preview";
import type { Bot } from "@/state/store";
import type { FeedRowData } from "../room-feed/RoomFeedRow";
import { feedVoice } from "./TeamFeedRow";

interface News { at: number; said: string | null }

/** The newest line in a group chat, as a screen reader says it; nothing for the reader's own. */
export function newestLine(rows: readonly FeedRowData[], viewer: string | null, bots: readonly Bot[]): News | null {
  let newest: News | null = null;
  for (const row of rows) {
    const last = row.latest?.at(-1), excuse = row.excuse;
    const line = excuse ? { at: excuse.at, speaker: excuse.speaker, text: activityPreview(excuse.tool, undefined) } : last ?? (row.unsaid ? null : row);
    if (!line || line.at <= (newest?.at ?? 0)) continue;
    const voice = line.speaker ? feedVoice(line.speaker, viewer, bots) : null;
    const words = plainPreviewText(line.text) || t("room.feed.attachment");
    newest = { at: line.at, said: voice === "own" ? null : voice ? `${voice.name}: ${words}` : words };
  }
  return newest;
}

/** Says what arrives in a group chat while it is open: not what was there before, older messages drawn on a scroll, or an
 * answer's steps while it is written. */
export function GroupNews({ rows, viewer, bots }: { rows: readonly FeedRowData[] | null; viewer: string | null; bots: readonly Bot[] }) {
  const heard = useRef<number | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    if (!rows) return;
    const newest = newestLine(rows, viewer, bots), at = newest?.at ?? 0;
    if (heard.current !== null && at > heard.current) setSaid(newest!.said);
    heard.current = Math.max(heard.current ?? 0, at);
  }, [rows, viewer, bots]);
  return <div role="log" aria-live="polite" data-group-news="" className="sr-only">{said && <p key={said}>{said}</p>}</div>;
}
