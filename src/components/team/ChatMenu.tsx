import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Info, Pin, Settings, SquarePen, Trash2, Users } from "lucide-react";

import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";
import type { Bot, Message, Task } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { ownChatStarted } from "@/state/team-chats";
import { sideOfThread, teamsBot, teamThreadOf } from "@/state/team-side";
import { readAheadIntent } from "@/state/use-thread-prefetch";
import { MAIN_THREAD_TITLE, SHARED_CHAT_TITLE } from "../../../shared/wire";
import { BotAvatar } from "../Avatar";
import { canShare } from "../bot-access/access";
import type { HeadAvatar } from "../ChatHeadPill";
import { ConfirmDialog } from "../ConfirmDialog";
import { BotSettingsDialog, preloadOverNetwork } from "../lazy-screens";
import { MENU_ICON, MENU_ITEM, MENU_ITEM_SEPARATOR, MENU_SHEET } from "../menu-recipe";
import { returnMenuFocus, useMenuPress } from "../menu-press";
import { useMenuMotion } from "../MenuMotion";
import { pinnedPreview } from "../PinnedMessagesMenu";
import { ThreadRenameField } from "../room-feed/ThreadRenameField";
import { nextMenuIndex } from "../SidebarPopoverMenu";
import { isArchived, isWorking, threadRecency } from "../SidebarThreadRow";
import { canRenameBotThread } from "../thread-rename";
import { openTabId } from "../thread-tabs";
import { renameMenuItem, useThreadRenameMenu } from "../ThreadContextMenu";
import { HEADER_PILL } from "./look";

const SHOWN = 5, EDGE = 8, GAP = 6, LONG_PRESS_MS = 500;
const UNTITLED = "New thread";
const FACTORY_TITLES = [MAIN_THREAD_TITLE, SHARED_CHAT_TITLE];

const spokenIn = (task: Task) => threadRecency(task) > task.createdAt;
const isNew = (task: Task) => Boolean(task.unread) || task.activity === "waiting-on-you";

/** What a conversation is called in the menu. The main chat of a bot nobody shares is neither shared nor private. */
export const conversationName = (task: Pick<Task, "title">): string =>
  FACTORY_TITLES.includes(task.title) ? t("teamChat.main") : !task.title || task.title === UNTITLED ? t("teamChat.untitled") : localizedTaskTitle(task.title);

/** Where a bot's menu leads: this person's own conversations with it, the newest first, and a team bot's shared chat.
 * Nothing when the only conversation is the one on screen. */
export function chatMenuPlaces(bot: Bot): { own: Task[]; shared: Task | null } {
  const open = openTabId(bot), team = teamsBot(bot), sharedId = teamThreadOf(bot), tasks = bot.tasks ?? [];
  const mine = (task: Task) => sideOfThread(bot, task.threadId) === "me" || (ownChatStarted(task.threadId) && !task.sharedChat) || (!team && task.threadId === sharedId);
  const listed = (task: Task) => task.threadId === open
    || (!task.routineRunId && !task.openedBy && !task.closedBy && !isArchived(task) && (Boolean(bot.defaultBot) || spokenIn(task)));
  const all = tasks.filter((task) => mine(task) && listed(task)).sort((a, b) => threadRecency(b) - threadRecency(a));
  const current = all.findIndex((task) => task.threadId === open);
  const own = current < SHOWN ? all.slice(0, SHOWN) : [...all.slice(0, SHOWN - 1), all[current]!];
  const shared = (team && tasks.find((task) => task.threadId === sharedId)) || null;
  return [...own, shared].some((task) => task && task.threadId !== open) ? { own, shared } : { own: [], shared: null };
}

/** iOS Safari (26) sends no `contextmenu` for a long press, so one is sent for it; Chrome's own arrives first there. */
function useLongPress() {
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null), held = useRef(false);
  const end = () => { if (press.current) clearTimeout(press.current.timer); press.current = null; };
  useEffect(() => end, []);
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      end();
      held.current = false;
      if (event.pointerType !== "touch" || !(event.target instanceof Element)) return;
      const { target, clientX: x, clientY: y } = event;
      press.current = { x, y, timer: setTimeout(() => { held.current = true; target.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y })); }, LONG_PRESS_MS) };
    },
    onPointerMove: (event: PointerEvent) => { if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) end(); },
    onPointerUp: end,
    onPointerCancel: end,
    onContextMenuCapture: end,
    onClickCapture: (event: MouseEvent) => { if (held.current) { held.current = false; event.preventDefault(); event.stopPropagation(); } },
  };
}

const rows = (sheet: HTMLElement | null) => [...(sheet?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
const ROW = cn(MENU_ITEM, "min-h-8 text-ink outline-none hover:bg-menu-hover touch:min-h-10");
const Gutter = ({ children }: { children?: ReactNode }) => <span aria-hidden="true" className={cn("flex size-4 items-center justify-center", MENU_ICON)}>{children}</span>;

interface MenuAction { key: string; label: string; icon: ReactNode; onSelect: () => void }

/** Who a bot's chat is with, in the middle of its header, and the menu behind it: the person's conversations with this
 * bot, the shared one, a new one, and the bot itself. */
export function ChatMenu({ bot, messages, avatar, shared }: {
  bot: Bot;
  messages: readonly Message[];
  avatar: HeadAvatar;
  /** The bot's shared chat is on screen. */
  shared: boolean;
}) {
  const dispatch = useStoreDispatch();
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState<Task | null>(null);
  const pill = useRef<HTMLButtonElement>(null), sheet = useRef<HTMLDivElement>(null);
  const inside = useRef({ contains: (target: unknown) => [pill.current, sheet.current].some((node) => node?.contains(target as Node)) });
  const menuId = useId();
  const motion = useMenuMotion(open);
  const longPress = useLongPress();
  useEffect(() => preloadOverNetwork(BotSettingsDialog), []);

  const active = openTabId(bot);
  const { own, shared: sharedChat } = chatMenuPlaces(bot);
  const elsewhere = (task: Task) => own.find((candidate) => candidate.threadId !== task.threadId);
  const deletable = (task: Task) => canRenameBotThread(bot, task) && task.threadId !== bot.mainThreadId && !isWorking(task) && elsewhere(task) !== undefined;
  const names = useThreadRenameMenu(own, {
    keyOf: (task) => task.threadId,
    titleOf: conversationName,
    canRename: (task) => canRenameBotThread(bot, task),
    itemsFor: (task, renamable, startRename) => [
      ...(renamable ? [renameMenuItem(startRename)] : []),
      ...(deletable(task) ? [{ key: "delete", label: t("teamChat.delete"), icon: <Trash2 size={16} aria-hidden="true" className={MENU_ICON} />, onSelect: () => { setOpen(false); setDeleting(task); } }] : []),
    ],
  });
  const remove = (task: Task) => {
    const next = elsewhere(task);
    if (task.threadId === active && next) dispatch({ type: "switchTask", botId: bot.id, threadId: next.threadId });
    dispatch({ type: "deleteTask", botId: bot.id, threadId: task.threadId });
  };

  const [pin] = pinnedPreview(messages, bot.pinnedMessageId, bot.name);
  const about = canShare(bot) ? t("botPanel.page.settings") : t("chat.aboutBot", { name: bot.name });
  const actions: MenuAction[] = [
    ...(pin ? [{ key: "pin", label: t("teamChat.pinned"), icon: <Pin size={16} />, onSelect: () => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId: pin.id }) }] : []),
    ...(bot.yourAccess !== "view" ? [{ key: "new", label: t("botPanel.conversations.new"), icon: <SquarePen size={16} />, onSelect: () => dispatch({ type: "newTask", botId: bot.id }) }] : []),
    { key: "about", label: about, icon: canShare(bot) ? <Settings size={16} /> : <Info size={16} />, onSelect: () => dispatch({ type: "toggleSettings", open: true }) },
  ];
  const onlyAction = own.length === 0 && !sharedChat && actions.length === 1 ? actions[0] : undefined;

  const press = useMenuPress(() => (onlyAction ? onlyAction.onSelect() : open ? close() : setOpen(true)), { focusesMenu: !onlyAction, open });
  const close = () => {
    // A title being renamed is saved by its blur, which never comes once the field is gone.
    if (document.activeElement instanceof HTMLInputElement && sheet.current?.contains(document.activeElement)) document.activeElement.blur();
    setOpen(false);
    returnMenuFocus(pill.current, press.last.current);
  };
  usePopoverDismiss(open, inside, close);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = pill.current?.getBoundingClientRect(), menu = sheet.current;
      if (!anchor || !menu) return;
      const least = EDGE + (Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--rail-beside")) || 0);
      menu.style.left = `${Math.max(least, Math.min(anchor.left + (anchor.width - menu.offsetWidth) / 2, window.innerWidth - menu.offsetWidth - EDGE))}px`;
      menu.style.top = `${anchor.bottom + GAP}px`;
    };
    place();
    const landing = press.last.current === "keyboard" ? sheet.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? rows(sheet.current)[0] : sheet.current;
    landing?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  const pick = (onSelect: () => void) => { close(); onSelect(); };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target instanceof HTMLInputElement) return;
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const list = rows(sheet.current), next = nextMenuIndex(event.key, list.indexOf(document.activeElement as HTMLElement), list.length);
    if (next === null) return;
    event.preventDefault();
    list[next]?.focus();
  };

  const conversation = (task: Task, label: string, others: boolean) => {
    const current = task.threadId === active, news = !current && isNew(task);
    return (
      <button key={task.threadId} {...names.rowProps(task)} {...readAheadIntent(bot.id, task.threadId)} type="button" role="menuitemradio" aria-checked={current} data-conversation={task.threadId} title={label}
        onClick={() => pick(() => { if (!current) dispatch({ type: "switchTask", botId: bot.id, threadId: task.threadId }); })} className={cn(ROW, "select-none [-webkit-touch-callout:none]")}>
        <Gutter>{others && <Users size={16} />}</Gutter>
        <span dir="auto" className="min-w-0 flex-1 truncate">{label}</span>
        {current ? <Check size={16} aria-hidden="true" className="shrink-0" /> : news && <span className="flex size-4 shrink-0 items-center justify-center"><span role="img" aria-label={t("task.unread")} className="size-2 rounded-full bg-accent" /></span>}
      </button>
    );
  };

  const news = [...own, sharedChat].some((task) => task !== null && task.threadId !== active && isNew(task));
  const label = [onlyAction ? onlyAction.label : t("teamChat.menu", { name: bot.name }), shared ? t("task.sharedChat") : null, news ? t("task.unread") : null].filter(Boolean).join(", ");
  return (
    <>
      <button ref={pill} type="button" data-chathead-pill="" data-tour="bot-pill" aria-label={label} aria-haspopup={onlyAction ? undefined : "menu"} aria-expanded={onlyAction ? undefined : open} aria-controls={open ? menuId : undefined}
        {...press.triggerProps} onKeyDown={(event) => { if (!onlyAction && !open && (event.key === "ArrowDown" || event.key === "ArrowUp")) { event.preventDefault(); press.last.current = "keyboard"; setOpen(true); } }}
        className={HEADER_PILL}>
        <span className="-m-0.5 flex shrink-0"><BotAvatar bot={bot} size={28} {...avatar} /></span>
        <span dir="auto" className="truncate">{bot.name}</span>
        {shared && <span className="shrink-0 text-ink-tertiary">{t("task.sharedChat")}</span>}
        {news && <span aria-hidden="true" data-pill-news="" className="size-2 shrink-0 rounded-full bg-accent" />}
      </button>
      {motion.shown && createPortal(
        <div ref={sheet} id={menuId} role="menu" tabIndex={-1} data-look="menu" data-quiet-focus="" data-chat-menu="" aria-label={label} onKeyDown={onKeyDown}
          className={cn("fixed z-[60] outline-none w-[min(280px,calc(100vw-16px))] origin-top", MENU_SHEET, motion.className)} {...motion.exitProps}>
          {(own.length > 0 || sharedChat) && <>
            <div role="group" className="flex flex-col gap-1" {...longPress}>
              {own.map((task) => (names.renamingKey === task.threadId
                ? <ThreadRenameField key={task.threadId} title={conversationName(task)} label={t("rename.aria")} className="h-8 rounded-md ps-8 text-[14px] leading-[18px] touch:h-10"
                    onDone={(title, refocus) => names.finishRename(task, title, refocus, (next) => dispatch({ type: "renameTask", botId: bot.id, threadId: task.threadId, title: next }))} />
                : conversation(task, conversationName(task), task.shared === true)))}
              {sharedChat && conversation(sharedChat, t("task.sharedChat"), true)}
            </div>
            <div role="separator" className={MENU_ITEM_SEPARATOR} />
          </>}
          {actions.map((action) => (
            <button key={action.key} type="button" role="menuitem" data-menu-key={action.key} onClick={() => pick(action.onSelect)} className={ROW}>
              <Gutter>{action.icon}</Gutter><span className="min-w-0 truncate">{action.label}</span>
            </button>
          ))}
        </div>, document.body)}
      {names.menu}
      <ConfirmDialog open={deleting !== null} title={t("teamChat.deleteConfirm")} body={t("teamChat.deleteBody", { title: deleting ? conversationName(deleting) : "" })} confirmLabel={t("teamChat.delete")}
        returnFocusRef={pill} onCancel={() => setDeleting(null)} onConfirm={() => { if (deleting) remove(deleting); setDeleting(null); }} />
    </>
  );
}
