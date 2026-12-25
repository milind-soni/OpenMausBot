import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";

import { cn } from "@/lib/cn";

export const COLUMN_ROW = "flex min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-[9px] py-1.5 text-start text-[15px] leading-5 text-ink outline-none hover:bg-ink/[0.045] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:opacity-50";
export const ROW_VALUE = "min-w-0 truncate text-ink-tertiary";

/** One row of a bot's settings: what it is, what it is set to, and, when it opens a page, an arrow. */
export function BotRow({ label, line, value, opens = true, danger = false, onClick, ...rest }: {
  label: string;
  line?: string;
  value?: ReactNode;
  opens?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  "aria-expanded"?: boolean;
  "data-bot-page"?: string;
  "data-bot-action"?: string;
}) {
  return (
    <button type="button" {...rest} onClick={onClick} className={cn(COLUMN_ROW, danger && "text-danger")}>
      <span className="min-w-24 flex-1">
        <span className="block truncate">{label}</span>
        {line && <span className="block truncate text-[14px] text-ink-tertiary">{line}</span>}
      </span>
      {value !== undefined && value !== "" && <span title={typeof value === "string" ? value : undefined} className={cn(ROW_VALUE, "max-w-[65%]")}>{value}</span>}
      {opens && <ChevronRight size={16} aria-hidden="true" className="-ms-1.5 shrink-0 text-ink-tertiary rtl:-scale-x-100" />}
    </button>
  );
}
