import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Archive, Check, ChevronDown, Pin, SquarePen } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useSharedClock } from "@/lib/shared-clock";
import { localizedTaskTitle } from "@/lib/task-title";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { readAheadIntent } from "@/state/use-thread-prefetch";
import { BOT_PANEL_ID } from "./bot-panel/side-panel";
import { ELEVATED_FLOAT, ELEVATED_OPEN, ELEVATED_TINT } from "./elevated";
import { ShortcutHint } from "./ShortcutHint";
import { threadRecency, threadUpdatedLabel } from "./SidebarThreadRow";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { openTabId, type ThreadTab } from "./thread-tabs";

const PART = "flex h-full min-w-0 items-center rounded-full outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus";
const NAVIGATION_KEYS = new Set(["Tab", "Enter", " ", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

export const tabTitle = (tab: ThreadTab): string => (tab.draft ? t("task.newShort") : !tab.title || tab.title === "New thread" ? t("task.untitledChat") : localizedTaskTitle(tab.title));

/**
 * Whether the pill was last used with a pointer, which hides its focus ring until a key moves or presses something.
 * Chrome (158) matches :focus-visible on a scripted focus that follows an element showing its ring, and on any key,
 * Shift or a letter included, pressed while an element has focus: without this, the pill focused again after a pick
 * would show the ring to someone who only clicked.
 */
function usePointerUse() {
  const [pointer, setPointer] = useState(false);
  useEffect(() => {
    if (!pointer) return;
    const key = (event: KeyboardEvent) => { if (NAVIGATION_KEYS.has(event.key)) setPointer(false); };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [pointer]);
  return { pointer, onPointerDown: () => setPointer(true) };
}

function ThreadMark({ tab }: { tab: ThreadTab }) {
  if (tab.working) return <span role="img" aria-label={t("chat.activity.working")} className="size-1.5 shrink-0 animate-pulse rounded-full bg-success motion-reduce:animate-none" />;
  if (tab.pinned) return <span className="flex"><Pin size={12} role="img" aria-label={t("task.pinned")} className="text-ink-tertiary" /></span>;
  return null;
}

/** Whether the thread's name has stepped out of a pill too narrow for it, onto the hidden second line of its box. */
function useNameStepsAside() {
  const name = useRef<HTMLSpanElement>(null);
  const [aside, setAside] = useState(false);
  useLayoutEffect(() => {
    const element = name.current;
    const box = element?.parentElement;
    if (!element || !box) return;
    const measure = () => setAside(element.offsetTop >= box.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  return { name, aside };
}

/** The open thread's row in the pill's open menu. */
function openThreadRow(pill: HTMLElement | null) {
  const id = pill?.querySelector('[aria-haspopup="menu"]')?.getAttribute("aria-controls");
  const menu = id ? document.getElementById(id) : null;
  const row = menu?.querySelector<HTMLElement>('[aria-checked="true"]');
  return menu && row ? { menu, row } : null;
}

/** Kept in view on opening; a keyboard opening lands on it rather than the menu's first row. */
function landOnOpenThread(pill: HTMLElement | null) {
  const open = openThreadRow(pill);
  if (!open) return;
  open.row.scrollIntoView?.({ block: "nearest" });
  if (open.menu.contains(document.activeElement)) open.row.focus({ preventScroll: true });
}

/**
 * Simple mode's pill for a bot with two threads or more: its face and name open the bot panel as ever, and the open
 * thread's name beside them opens the bot's threads in a menu under the pill, to pick one, archive the open one or start one.
 */
export function ThreadSwitcherPill({ bot, tabs, head, label, panelOpen, onToggle, onArchive, title }: {
  bot: Bot; tabs: ThreadTab[]; head: ReactNode; label: string; panelOpen: boolean; onToggle: () => void; title?: string;
  /** Archives the open thread, as closing its tab does; offered only when that thread could close. */
  onArchive?: (threadId: string) => void;
}) {
  const dispatch = useStoreDispatch();
  const [open, setOpen] = useState(false);
  const pill = useRef<HTMLDivElement>(null);
  const now = useSharedClock(30_000, open);
  const active = openTabId(bot);
  const current = tabs.find((tab) => tab.threadId === active);
  const canWrite = bot.yourAccess !== "view";
  const { pointer, onPointerDown } = usePointerUse();
  const { name, aside } = useNameStepsAside();
  const threadName = current ? tabTitle(current) : "";

  const tasks = new Map(bot.tasks?.map((task) => [task.threadId, task]));
  const itemFor = (tab: ThreadTab): SidebarMenuItem => {
    const selected = tab.threadId === active;
    const task = tab.draft ? undefined : tasks.get(tab.threadId);
    const at = task ? threadRecency(task) : 0;
    return {
      key: `thread:${tab.threadId}`,
      label: tabTitle(tab),
      title: tabTitle(tab),
      checked: selected,
      icon: selected ? <Check size={16} aria-hidden="true" /> : <ThreadMark tab={tab} />,
      value: at ? threadUpdatedLabel(at, now) : undefined,
      trailing: selected && (tab.working || tab.pinned) ? <ThreadMark tab={tab} /> : undefined,
      onSelect: () => { if (!selected) dispatch({ type: "switchTask", botId: bot.id, threadId: tab.threadId }); },
      rowIntent: readAheadIntent(bot.id, tab.threadId),
    };
  };
  const folders = new Map(bot.projects?.map((folder) => [folder.id, { name: folder.name, items: [] as SidebarMenuItem[] }]));
  const unfiled: SidebarMenuItem[] = [];
  for (const tab of tabs) {
    const folder = folders.get(tasks.get(tab.threadId)?.projectId ?? "");
    (folder?.items ?? unfiled).push(itemFor(tab));
  }
  // Threads outside any folder lead with no heading; a folder is named only once a thread here is in it, so a bot
  // without folders keeps its plain list.
  const items: SidebarMenuItem[] = [...unfiled];
  for (const folder of folders.values()) {
    if (!folder.items.length) continue;
    folder.items[0]!.heading = folder.name;
    items.push(...folder.items);
  }
  const archivable = canWrite && onArchive && current && !current.draft && current.closable && !bot.switchingTo ? current : undefined;
  if (archivable) {
    items.push({ key: "archive-thread", separatorBefore: true, label: t("task.archive"), icon: <Archive size={16} />, onSelect: () => onArchive?.(archivable.threadId) });
  }
  if (canWrite) {
    items.push({ key: "new-thread", separatorBefore: !archivable, label: t("task.newShort"), icon: <SquarePen size={16} />,
      trailing: <ShortcutHint id="new-thread" />, onSelect: () => dispatch({ type: "newTask", botId: bot.id }) });
  }

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) requestAnimationFrame(() => landOnOpenThread(pill.current));
  };
  // A menu opened with the mouse leaves focus on the pill: an arrow then steps into it, at the open thread.
  const intoMenu = (event: ReactKeyboardEvent) => {
    if (!open || (event.key !== "ArrowDown" && event.key !== "ArrowUp") || (event.target as HTMLElement).getAttribute("aria-haspopup") !== "menu") return;
    const row = openThreadRow(pill.current)?.row;
    if (!row) return;
    event.preventDefault();
    row.focus();
  };

  return (
    <div ref={pill} data-chathead-switch={open ? "open" : "closed"} data-pointer-used={pointer ? "" : undefined} onPointerDown={onPointerDown} onKeyDown={intoMenu}
      className={cn("group/pill flex h-[39px] min-w-0 max-w-full items-center rounded-full p-[5.5px] text-ink [&>div]:flex [&>div]:min-w-7 [&>div]:shrink-[100000]", ELEVATED_FLOAT, open ? ELEVATED_OPEN : ELEVATED_TINT)}>
      <button type="button" data-chathead-pill data-tour="bot-pill" onClick={onToggle} title={title ?? t("chat.openBotPanel")} aria-label={label}
        aria-expanded={panelOpen} aria-controls={panelOpen ? BOT_PANEL_ID : undefined} className={cn(PART, "shrink")}>
        {head}
      </button>
      <SidebarPopoverMenu items={items} ariaLabel={t("task.namedList", { name: bot.name })} triggerTitle={threadName} onOpenChange={onOpenChange}
        triggerClassName={cn(PART, "group/threads pe-2 ps-1 text-[14px] font-medium leading-5 transition-colors duration-[120ms] motion-reduce:transition-none",
          open ? "text-ink" : "text-ink-secondary hover:text-ink")}
        renderTrigger={({ open: shown }) => (
          <span data-chathead-threads className="flex h-5 min-w-0 max-w-[196px] flex-row-reverse flex-wrap items-center justify-end gap-x-1 overflow-hidden">
            <ChevronDown size={12} aria-hidden="true"
              className={cn("h-5 shrink-0 text-ink-tertiary transition-[opacity,rotate] duration-[120ms] ease-out motion-reduce:transition-none",
                shown ? "rotate-180 opacity-100" : aside ? "opacity-100" : "opacity-0 group-hover/pill:opacity-100 group-focus-visible/threads:opacity-100 touch:opacity-100")} />
            <span ref={name} data-chathead-conversation dir="auto" title={threadName} className="max-w-max grow basis-12 truncate">{threadName}</span>
          </span>
        )} />
    </div>
  );
}
