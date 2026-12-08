import { Search, X } from "lucide-react";
import { useRef } from "react";

import { t } from "@/lib/i18n";
import { ELEVATED_CONTROL, ELEVATED_HOVER, ELEVATED_TINT } from "./elevated";

/** Keyboard focus on a Simple row or tile: the focus ring drawn inside its edge. */
export const SIMPLE_ROW_FOCUS = "focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-focus";

const SIMPLE_TOP = "flex size-9 shrink-0 items-center justify-center rounded-full text-ink/90";
const SIMPLE_TOP_FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
export const SIMPLE_TOP_BUTTON = `${SIMPLE_TOP} ${ELEVATED_CONTROL} ${ELEVATED_HOVER} ${SIMPLE_TOP_FOCUS}`;
/** The same round control for the button of the window's rail, which is shown most of the time: its aria-expanded never
 * wears the tint of an open menu. */
export const SIMPLE_TOP_TOGGLE = `${SIMPLE_TOP} ${ELEVATED_CONTROL} ${ELEVATED_TINT} ${SIMPLE_TOP_FOCUS}`;

const SIMPLE_DESK = "flex size-8 shrink-0 items-center justify-center rounded-full";
/** Everyone and Inbox at the top of Simple's sidebar on a computer. */
export const SIMPLE_DESK_BUTTON = `${SIMPLE_DESK} text-ink/90 ${ELEVATED_CONTROL} ${ELEVATED_HOVER} ${SIMPLE_TOP_FOCUS}`;
/** New beside them: the one filled button of the sidebar. */
export const SIMPLE_DESK_NEW = `${SIMPLE_DESK} bg-accent text-accent-ink hover:brightness-110 ${SIMPLE_TOP_FOCUS}`;
/** Whether Simple's sidebar opens on its framed window's corner (the rail's button, Inbox, Search and New) instead of a top
 * row: not on the phone's list, nor while the sidebar shows only avatars. */
export function sidebarCorner({ framed, advanced, phone, icons }: { framed: boolean; advanced: boolean; phone: boolean; icons: boolean }): boolean {
  return framed && !advanced && !phone && !icons;
}

/** The rail's button, Inbox, Search and New in the top corner of Simple's sidebar in a framed window: plain icons, each its
 * own button. */
export const SIMPLE_CORNER_BUTTON = `flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink aria-expanded:bg-ink/[0.06] aria-expanded:text-ink ${SIMPLE_TOP_FOCUS}`;

/** The round control at either end of the phone bot list's top row. */
export const PHONE_TOP_BUTTON = "flex size-10 shrink-0 items-center justify-center rounded-full border border-hairline bg-card text-ink hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

export const SIMPLE_RAIL_BUTTON = "flex size-9 shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised/60 hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

/** Search in the top row of the sidebar that shows only avatars: it opens the command palette. */
export function SidebarIconsSearch({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={t("sidebar.searchAria")} title={t("sidebar.searchAria")}
      className="flex size-[46px] shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
      <Search size={20} />
    </button>
  );
}

/** Search at the start of Simple's top row on a computer: it fills the room the round buttons leave. */
export function SidebarSearchPill({ query, onQuery, autoFocus = false }: { query: string; onQuery: (query: string) => void; autoFocus?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div data-sidebar-search-pill className="flex h-9 min-w-0 items-center gap-2 rounded-full bg-ink/[0.06] ps-3 pe-1.5 text-ink-secondary focus-within:ring-2 focus-within:ring-focus">
      <Search size={16} aria-hidden="true" className="shrink-0" />
      <input
        ref={input}
        autoFocus={autoFocus}
        value={query}
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          if (query) onQuery("");
          else event.currentTarget.blur();
        }}
        placeholder={t("sidebar.search")}
        aria-label={t("sidebar.searchAria")}
        className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-tertiary focus:outline-none"
      />
      {query && <button
        type="button"
        onClick={() => { onQuery(""); input.current?.focus(); }}
        aria-label={t("sidebar.searchClear")}
        title={t("sidebar.searchClear")}
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-ink-tertiary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
      >
        <X size={14} aria-hidden="true" />
      </button>}
    </div>
  );
}
