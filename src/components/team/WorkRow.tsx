import type { ReactNode } from "react";

import type { BoardItem } from "../../../shared/board";
import { ROW_LINE } from "./look";

/** A row of a column beside the chat. */
export const COLUMN_ROW = "flex min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-[9px] py-1.5 text-start text-[15px] leading-5 text-ink outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:opacity-50";

export function WorkRow({ item, facts, onOpen }: { item: BoardItem; facts: ReactNode; onOpen: () => void }) {
  return (
    <button type="button" data-work-row={item.threadId} onClick={onOpen} className={COLUMN_ROW}>
      <span className="min-w-0 flex-1">
        <span dir="auto" className="block truncate">{item.title}</span>
        <span dir="auto" className={`block ${ROW_LINE}`}>{facts}</span>
      </span>
    </button>
  );
}
