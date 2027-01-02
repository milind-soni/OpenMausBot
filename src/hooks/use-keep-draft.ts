import { useEffect } from "react";
import { keepDraft, type DraftSpot } from "@/lib/kept-drafts";

/** Keeps `value` for when the person comes back from another chat; undefined forgets it. */
export function useKeepDraft(threadId: string | undefined, id: string, part: DraftSpot["part"], value: unknown): void {
  useEffect(() => {
    if (threadId) keepDraft({ threadId, id, part }, value);
  }, [threadId, id, part, value]);
}
