import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";

import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { reducedMotion } from "../MenuMotion";
import { GROUP_LABEL, LIST_ROW, PAGE_SIDE, ROW_LINE, ROW_NAME } from "./look";

type Data = Record<`data-${string}`, string | undefined>;

export function PageGroup({ label, end, children, ...data }: { label?: string; end?: string; children: ReactNode } & Data) {
  return (
    <section {...data} aria-label={label} className="flex flex-col">
      {label && <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className={cn(GROUP_LABEL, "font-normal")}>{label}</h2>
        {end && <span className={GROUP_LABEL}>{end}</span>}
      </div>}
      {children}
    </section>
  );
}

export function PageRow({ face, name, title, line, end, warn = false, onPress, expanded, ...data }: {
  face?: ReactNode;
  name: string;
  title?: string;
  line?: string;
  /** The line is something to act on: in full ink, and never cut short. */
  warn?: boolean;
  end?: ReactNode;
  onPress?: () => void;
  expanded?: boolean;
} & Data) {
  const inside = (
    <>
      {face}
      <span className="flex min-w-0 flex-1 flex-col">
        <span dir="auto" title={title} className={ROW_NAME}>{name}</span>
        {line && <span dir="auto" className={warn ? cn("text-[14px] leading-5 text-ink", PAGE_SIDE) : ROW_LINE}>{line}</span>}
      </span>
      {typeof end === "string" ? <span className="max-w-[45%] shrink-0 truncate text-[14px] leading-5 tabular-nums text-ink-tertiary">{end}</span> : end}
    </>
  );
  const look = cn(LIST_ROW, !face && !line && "h-11", warn && line && "h-auto min-h-[54px] py-[7px]");
  return onPress
    ? <button type="button" {...data} onClick={onPress} aria-expanded={expanded} className={cn(look, "hover:bg-ink/[0.045]")}>{inside}</button>
    : <div {...data} className={look}>{inside}</div>;
}

/** A row that opens what is seldom needed under itself. */
export function OpensRow({ name, open, onPress, ...data }: { name: string; open: boolean; onPress: () => void } & Data) {
  return <PageRow {...data} name={name} expanded={open} onPress={onPress}
    end={<ChevronDown size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform motion-reduce:transition-none", open && "rotate-180")} />} />;
}

const EDGE = 16, UNDER_ITS_ROW = 44 + 12;

/** Moves the page's own box, never the window: `scrollIntoView` moves that too when anything on it reaches below.
 * The part comes to the top, or what a row `opened` just far enough up to be seen whole, under its row. */
export function showPart(part: HTMLElement, opened = false) {
  const page = part.closest(".settings-scroll")!, view = page.getBoundingClientRect(), at = part.getBoundingClientRect();
  if (!opened) page.scrollBy({ top: at.top - view.top - EDGE });
  else page.scrollBy({ top: Math.max(0, Math.min(at.top - view.top - UNDER_ITS_ROW, at.bottom + EDGE - view.bottom)), behavior: reducedMotion() ? "auto" : "smooth" });
}

/** What such a row opened. */
export function Opened({ children }: { children: ReactNode }) {
  const part = useRef<HTMLDivElement>(null);
  useEffect(() => showPart(part.current!, true), []);
  return <div ref={part} className="mb-4">{children}</div>;
}

/** Past `most` rows a list shows the first `shown` of them, and "N more", under the names or `flush` with the rows. */
export function Folded<T>({ all, most = 12, shown = 8, flush = false, children }: { all: readonly T[]; most?: number; shown?: number; flush?: boolean; children: (one: T) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const rows = open || all.length <= most ? all : all.slice(0, shown);
  const more = all.length - rows.length;
  return (
    <div className="flex flex-col gap-1">
      {rows.map(children)}
      {more > 0 && <MoreRow count={more} flush={flush} onPress={() => setOpen(true)} />}
    </div>
  );
}

/** "N more", which goes once it is pressed. The focus stays on the row before it, so the next Tab reaches the first new one. */
export function MoreRow({ count, flush = false, onPress }: { count: number; flush?: boolean; onPress: () => void }) {
  const press = ({ currentTarget }: MouseEvent<HTMLElement>) => {
    const before = currentTarget.previousElementSibling;
    (before instanceof HTMLButtonElement ? before : [...before?.querySelectorAll("button") ?? []].at(-1))?.focus({ preventScroll: true });
    onPress();
  };
  return (
    <button type="button" data-team-more={count} onClick={press}
      className={cn("flex h-9 items-center rounded-xl text-start text-[14px] leading-5 text-ink-tertiary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:h-11", flush ? "ps-[9px]" : "ps-[57px]")}>{t("teamList.more", { count })}</button>
  );
}

export interface Failure {
  text: string;
  /** Absent when the server refused: asking again changes nothing. */
  again?: () => void;
}

export const failureOf = (cause: unknown, text: string, again: () => void): Failure => {
  const status = (cause as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && cause instanceof Error ? { text: cause.message } : { text, again };
};

export function FailedLine({ failure, className }: { failure: Failure | null; className?: string }) {
  if (!failure) return null;
  return (
    <p role="alert" className={cn("px-[9px] text-[14px] leading-5 text-ink-secondary", className)}>
      {failure.text}{failure.again && <> <button type="button" onClick={failure.again} className="text-ink underline underline-offset-2">{t("common.tryAgain")}</button></>}
    </p>
  );
}
