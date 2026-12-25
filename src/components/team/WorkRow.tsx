import type { ReactNode } from "react";

import type { BoardItem } from "../../../shared/board";
import { COLUMN_ROW, PAGE_SIDE, ROW_LINE } from "./look";

export function WorkRow({ item, facts, onOpen }: { item: BoardItem; facts: ReactNode; onOpen: () => void }) {
  return (
    <button type="button" data-work-row={item.threadId} onClick={onOpen} className={COLUMN_ROW}>
      <span className="min-w-0 flex-1">
        <span dir="auto" className={`block truncate ${PAGE_SIDE}`}>{item.title}</span>
        <span className={`block ${ROW_LINE}`}>{facts}</span>
      </span>
    </button>
  );
}
