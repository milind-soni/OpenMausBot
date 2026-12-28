import { useEffect, useRef, useState, type HTMLAttributes, type MouseEvent, type ReactNode, type Ref } from "react";
import { MoreHorizontal } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { LIST_ROW, PAGE_COLUMN, ROW_LINE, ROW_NAME } from "./look";
import { RowMenu, under, type MenuPoint, type RowMenuItem } from "./RowMenu";
import { TeamHeader } from "./TeamHeader";

type Data = Record<`data-${string}`, string | undefined>;

/** A page that is a list: its name in the middle of the header, at most one control at the end, its rows in one column. */
export function ListPage({ title, end, scroll, body, children, ...data }: {
  title: string;
  end?: ReactNode;
  scroll?: Ref<HTMLDivElement>;
  body?: HTMLAttributes<HTMLDivElement>;
  children: ReactNode;
} & Data) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (!document.activeElement?.closest('[aria-modal="true"]')) heading.current?.focus({ preventScroll: true }); }, []);
  return (
    <main {...data} aria-label={title} className="flex min-w-0 flex-1 flex-col bg-(--color-app) text-ink">
      <TeamHeader end={end}><h1 ref={heading} tabIndex={-1} className="truncate text-[15px] leading-5 outline-none!">{title}</h1></TeamHeader>
      <div ref={scroll} {...body} className={cn("settings-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain", body?.className)}>
        <div className={cn(PAGE_COLUMN, "flex min-h-full flex-col gap-8 pb-16 pt-4")}>{children}</div>
      </div>
    </main>
  );
}

const ROW = "group/row relative flex rounded-xl hover:bg-ink/[0.045] has-[[aria-expanded=true]]:bg-ink/[0.045]";
const MORE = "absolute end-1 top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full text-ink-tertiary opacity-0 outline-none hover:bg-ink/[0.06] hover:text-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-focus aria-expanded:opacity-100 aria-expanded:text-ink group-hover/row:opacity-100 touch:size-11 touch:opacity-100";

/** One thing in the list. The whole row opens it; what else can be done to it is in its menu. */
export function ListRow({ face, name, line, warn = false, menu = [], onOpen, children, ...data }: {
  face: ReactNode;
  name: string;
  line?: string;
  /** The line is something to act on, so it reads in full ink. */
  warn?: boolean;
  menu?: readonly RowMenuItem[];
  onOpen: () => void;
  /** What happened to a change made here, under the row. */
  children?: ReactNode;
} & Data) {
  const [at, setAt] = useState<MenuPoint | null>(null);
  const [acted, setActed] = useState(false);
  const wasOpen = useRef(false);
  const onContextMenu = (event: MouseEvent) => {
    if (!menu.length) return;
    event.preventDefault();
    setAt({ x: event.clientX, y: event.clientY });
  };
  return (
    <li data-list-row="" {...data}>
      <div className={ROW} onContextMenu={onContextMenu}>
        <button type="button" onClick={onOpen} className={cn(LIST_ROW, menu.length > 0 && "pe-12")}>
          {face}
          <span className="flex min-w-0 flex-1 flex-col">
            <span dir="auto" title={name} className={ROW_NAME}>{name}</span>
            {line && <span aria-live={at || acted ? "polite" : undefined} title={line} className={cn(ROW_LINE, warn && "text-ink")}>{line}</span>}
          </span>
        </button>
        {menu.length > 0 && <button type="button" aria-haspopup="menu" aria-expanded={at !== null} aria-label={t("sidebar.bot.actions", { name })} className={MORE}
          onPointerDown={() => { wasOpen.current = at !== null; }}
          onClick={(event) => { if (!wasOpen.current) setAt(under(event.currentTarget)); wasOpen.current = false; }}><MoreHorizontal size={18} aria-hidden="true" /></button>}
      </div>
      {at && <RowMenu at={at} label={t("sidebar.bot.actions", { name })} items={menu} onClose={() => { setAt(null); setActed(true); }} />}
      {children}
    </li>
  );
}

/** Where the rows will be, while they are read. */
export function LoadingRows({ label, count = 4 }: { label: string; count?: number }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-1">
      {Array.from({ length: count }, (_, row) => (
        <div key={row} aria-hidden="true" className={LIST_ROW}>
          <span className="size-9 shrink-0 rounded-full bg-ink/[0.045]" />
          <span className="flex flex-1 flex-col gap-2"><span className="h-3 w-2/5 rounded-full bg-ink/[0.045]" /><span className="h-3 w-3/5 rounded-full bg-ink/[0.045]" /></span>
        </div>
      ))}
    </div>
  );
}

/** A list with nothing in it: one line, and the one thing to do about it. */
export function EmptyList({ line, children }: { line: string; children?: ReactNode }) {
  return (
    <div data-list-empty="" className="flex flex-1 flex-col items-center justify-center gap-4 pb-12 text-center">
      <p className="text-pretty text-[15px] leading-[22px] text-ink-secondary">{line}</p>
      {children}
    </div>
  );
}

/** Keeps the keyboard in the list when the row it stood on goes: the row that took its place gets the focus, or what an
 * empty list offers. `leaving` names the row before it goes, and what it will be called if it only changes its name. */
export function useRowFocus(ids: readonly string[]) {
  const list = useRef<HTMLDivElement>(null);
  const gone = useRef<{ id: string; at: number; next?: string } | null>(null);
  useEffect(() => {
    const left = gone.current;
    if (!left || ids.includes(left.id)) return;
    gone.current = null;
    const on = document.activeElement;
    if (on && on !== document.body && !on.closest('[aria-modal="true"]')) return;
    const rows = list.current?.querySelectorAll<HTMLElement>("[data-list-row], [data-app-row]");
    const at = left.next !== undefined && ids.includes(left.next) ? ids.indexOf(left.next) : left.at;
    (rows?.[Math.min(at, rows.length - 1)] ?? list.current)?.querySelector("button")?.focus();
  }, [ids]);
  return { list, leaving: (id: string, next?: string) => { gone.current = { id, at: ids.indexOf(id), next }; } };
}
