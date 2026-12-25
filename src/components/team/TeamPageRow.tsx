import { useState, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { GROUP_LABEL, LIST_ROW, ROW_LINE, ROW_NAME } from "./look";

type Data = Record<`data-${string}`, string | undefined>;

/** A group of the Team page: its label, what its numbers are about, its rows. */
export function PageGroup({ label, end, children, ...data }: { label?: string; end?: string; children: ReactNode } & Data) {
  return (
    <section {...data} aria-label={label} className="flex scroll-mt-4 flex-col">
      {label && <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className={cn(GROUP_LABEL, "font-normal")}>{label}</h2>
        {end && <span className={GROUP_LABEL}>{end}</span>}
      </div>}
      {children}
    </section>
  );
}

/** A row of the Team page, a button once it opens something. Without a face it is a little lower. */
export function PageRow({ face, name, title, line, end, warn = false, onPress, expanded, ...data }: {
  face?: ReactNode;
  name: string;
  title?: string;
  line?: string;
  /** The line is something to act on, so it reads in full ink. */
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
        {line && <span dir="auto" className={cn(ROW_LINE, warn && "text-ink")}>{line}</span>}
      </span>
      {typeof end === "string" ? <span className="max-w-[45%] shrink-0 truncate text-[14px] leading-5 tabular-nums text-ink-tertiary">{end}</span> : end}
    </>
  );
  const look = cn(LIST_ROW, !face && !line && "h-11");
  return onPress
    ? <button type="button" {...data} onClick={onPress} aria-expanded={expanded} className={cn(look, "hover:bg-ink/[0.045]")}>{inside}</button>
    : <div {...data} className={look}>{inside}</div>;
}

/** Past `most` rows a list shows the first `shown` of them, and "N more". */
export function Folded<T>({ all, most = 12, shown = 8, children }: { all: readonly T[]; most?: number; shown?: number; children: (one: T) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const rows = open || all.length <= most ? all : all.slice(0, shown);
  const more = all.length - rows.length;
  return (
    <div className="flex flex-col gap-1">
      {rows.map(children)}
      {more > 0 && <button type="button" data-team-more={more} onClick={() => setOpen(true)}
        className="flex h-9 items-center rounded-xl ps-[57px] text-start text-[14px] leading-5 text-ink-tertiary outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:h-11">{t("teamList.more", { count: more })}</button>}
    </div>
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
