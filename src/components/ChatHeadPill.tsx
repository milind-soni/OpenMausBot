import { localizedTaskTitle } from "@/lib/task-title";
import { Archive, Check, ChevronDown, ChevronRight, Lock, Pencil, Pin, PinOff, Smartphone, SquarePen, UserRound, Users } from "lucide-react";
import { openConversationDialog } from "./conversation-share/conversation-share";
import { useEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { cn } from "@/lib/cn";
import { isPlaceId } from "@/lib/place-chat";
import { t } from "@/lib/i18n";
import { useSharedClock } from "@/lib/shared-clock";
import type { Bot } from "@/state/store"; import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { awayFromMainThread } from "@/state/thread-navigation";
import { readAheadIntent } from "@/state/use-thread-prefetch";
import { useComposerFocused } from "@/lib/composer-focus";
import { BotSettingsDialog, preloadOverNetwork } from "./lazy-screens";
import { BotAvatar } from "./Avatar";
import { ELEVATED_FLOAT, ELEVATED_HOVER, ELEVATED_OPEN, ELEVATED_TINT } from "./elevated";
import { sidebarBotActivityTasks } from "./SidebarBotActivity";
import { BOT_PANEL_ID } from "./bot-panel/side-panel";
import { sharedChatAudience } from "./TeamPrivateChatsLine";
import { ShortcutHint } from "./ShortcutHint";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { threadRecency, threadRowActions, threadUpdatedLabel } from "./SidebarThreadRow";
import { openTabId, threadTabs, type ThreadTab } from "./thread-tabs";
import { UndoToast, useUndoToast } from "./UndoToast";
import { MemoryLimitMark } from "./MemoryLimitMark";
import { RenameTitle } from "./RenameTitle";

/** The factory title a new conversation starts with. */
const UNTITLED = "New thread";
const COMPOSER_GLANCE = { x: 0, y: 0.36 } as const;
const FACE = "flex shrink-0 rounded-full p-0.5";
const NAVIGATION_KEYS = new Set(["Tab", "Enter", " ", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

export type HeadAvatar = Pick<ComponentProps<typeof BotAvatar>, "state" | "motion" | "motionKey" | "animated">;

export type ChatHeadPrivacy = { kind: "private" } | { kind: "ownHelper" } | { kind: "shared"; team: string; onlyPeopleAdded?: boolean; department?: string; plusPeople?: boolean; sharedWith?: string } | null;

const PRIVACY_ICONS = { private: Lock, ownHelper: UserRound, shared: Users } as const;

function privacyLabelOf(privacy: ChatHeadPrivacy): string | null {
  switch (privacy?.kind) {
    case "private": return t("team.privateHeader");
    case "ownHelper": return t("team.ownHelperHeader");
    case "shared": return sharedChatAudience(privacy.team, privacy.onlyPeopleAdded, privacy.sharedWith, privacy.department, privacy.plusPeople);
    default: return null;
  }
}

export const tabTitle = (tab: ThreadTab): string => (tab.draft ? t("task.newShort") : !tab.title || tab.title === UNTITLED ? t("task.untitledChat") : localizedTaskTitle(tab.title));

function ThreadMark({ tab }: { tab: ThreadTab }) {
  if (tab.working) return <span role="img" aria-label={t("chat.activity.working")} className="size-1.5 shrink-0 animate-pulse rounded-full bg-success motion-reduce:animate-none" />;
  if (tab.pinned) return <span className="flex"><Pin size={12} role="img" aria-label={t("task.pinned")} className="text-ink-tertiary" /></span>;
  return null;
}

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
 * The chat header's pill, the same in Simple and Advanced, on a desktop and a phone: the bot's face,
 * which opens and closes the bot panel, and beside it the bot's name with a chevron, which opens a menu of the
 * bot's conversations, Archive for the open side one, a new one and the bot panel again. Away from the bot's main
 * conversation it names the one on screen; while the bot works it says so. A dot says another of the bot's
 * conversations needs a look; a red mark says its memory is past the limit it loads; a team chat says who can read it
 * with one quiet glyph.
 *
 * Without `switcher` (a forked conversation's panel) there is nothing to switch to: the same pill, with no chevron, is
 * one button that opens the bot panel. With `onRename` (Advanced) a pencil beside the pill renames the bot in place.
 */
export function ChatHeadPill({ bot, avatar, privacy, onToggle, switcher = false, memoryAlert = null, activityDot = true, stacked = false, onRename, allowPhoneHandoff }: {
  bot: Bot;
  allowPhoneHandoff?: boolean;
  switcher?: boolean;
  avatar: HeadAvatar;
  privacy: ChatHeadPrivacy;
  onToggle: () => void;
  memoryAlert?: string | null;
  /** False where the header shows the bot's other conversations at work below it (Advanced and a remote client). */
  activityDot?: boolean;
  /** Simple phone Chief chat: face above the name, keeping both buttons available. */
  stacked?: boolean;
  onRename?: (name: string) => void;
}) {
  const open = useStoreSelector((state) => state.settingsOpen), pendingQueued = useStoreSelector((state) => state.pendingQueued);
  const composerFocused = useComposerFocused(bot.threadId);
  const glance = composerFocused && !bot.busy ? COMPOSER_GLANCE : undefined;
  const elsewhere = activityDot ? sidebarBotActivityTasks(bot, pendingQueued).filter((task) => task.threadId !== bot.threadId).length : 0;
  const privacyLabel = privacyLabelOf(privacy);
  const PrivacyIcon = privacy ? PRIVACY_ICONS[privacy.kind] : Users;
  const title = bot.tasks?.find((task) => task.threadId === bot.threadId)?.title;
  // Simple mode calls an untitled conversation what it is, never a "thread".
  // A forked conversation's panel names the conversation in its own title, so its pill names only the bot.
  const conversation = !switcher ? null : !awayFromMainThread(bot, false) ? (privacy?.kind === "shared" ? t("task.sharedChat") : null)
    : !title || title === UNTITLED ? t("task.untitledChat") : localizedTaskTitle(title);
  const profileLabel = t("chat.openProfileAria", { name: bot.name });
  const working = bot.busy ? t("chat.activity.working") : null;
  const elsewhereLabel = elsewhere > 0 ? t("task.otherActivity", { count: elsewhere }) : null;
  const tabs = useMemo(() => (switcher ? threadTabs(bot) : []), [switcher, bot.id, bot.threadId, bot.switchingTo, bot.mainThreadId, bot.tasks, bot.busy]);
  const dispatch = useStoreDispatch();
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const pill = useRef<HTMLDivElement>(null);
  const now = useSharedClock(30_000, menuOpen);
  const { pointer, onPointerDown } = usePointerUse();
  // Over a network the idle sweep starts 5 s after load, and a chip tap before it reaches the panel froze while the
  // chunk came. The chip is the panel's main way in, so its chunk comes as soon as the chip shows.
  useEffect(() => preloadOverNetwork(BotSettingsDialog), []);
  // Held here, not in the menu: archiving the second-last thread folds the menu away, and Undo must outlive it.
  const [toast, setToast] = useUndoToast();
  const archive = (threadId: string) => {
    const back = bot.mainThreadId && bot.mainThreadId !== threadId ? bot.mainThreadId : tabs.find((tab) => !tab.draft && tab.threadId !== threadId)?.threadId;
    if (back) dispatch({ type: "switchTask", botId: bot.id, threadId: back });
    dispatch({ type: "updateTask", botId: bot.id, threadId, patch: { archivedAt: Date.now() } });
    setToast({ text: t("sidebar.threads.hidden"), undo: () => {
      dispatch({ type: "updateTask", botId: bot.id, threadId, patch: { archivedAt: null } });
      dispatch({ type: "switchTask", botId: bot.id, threadId });
    } });
  };

  const face = <BotAvatar bot={bot} size={stacked ? 36 : 28} {...avatar} glance={glance} />;
  // At its narrowest the pill keeps the face, three letters of the name and the chevron: the face (39px with its margin),
  // the menu button's padding (4px and 12px), the gap and the chevron (8px and 14px) make the 77px.
  // What the pill says after the face, in the order it gives way on a narrow header: "working" first, then the
  // conversation's name, the bot's name last. The two that give way first start from no width (the conversation from
  // 3rem) and grow into the room the name leaves, the conversation before "working"; tooltips keep both names.
  const details = (
    <>
      <span dir="auto" title={bot.name} className="min-w-[3ch] max-w-[200px] truncate text-[14px] font-medium leading-5">{bot.name}</span>
      {conversation && (
        <>
          <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />
          <span className="flex min-w-0 max-w-max grow-[999] basis-12">
            <span data-chathead-conversation dir="auto" title={conversation} className="min-w-0 max-w-[180px] truncate text-[14px] font-medium leading-5 text-ink-secondary">{conversation}</span>
          </span>
        </>
      )}
      {working && <span data-chathead-working className="min-w-0 max-w-max grow basis-0 truncate text-[14px] leading-5 lowercase text-ink-secondary">· {working}</span>}
      {memoryAlert && <MemoryLimitMark label={memoryAlert} />}
      {privacyLabel && (
        <span data-chathead-privacy={privacy?.kind} title={privacyLabel} className="flex shrink-0 text-ink-tertiary">
          <PrivacyIcon size={13} aria-hidden="true" />
          <span className="sr-only">{privacyLabel}</span>
        </span>
      )}
      {elsewhere > 0 && <span data-chathead-elsewhere aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />}
    </>
  );
  // A phone's header has no room beside the pill: there the bot panel's name, which renames too, stands in.
  const pencil = onRename && !renaming && (
    <button type="button" data-chathead-rename onClick={() => setRenaming(true)} aria-label={t("rename.named", { name: bot.name })} title={t("rename.agent")}
      className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary opacity-70 transition-opacity hover:bg-raised hover:text-ink hover:opacity-100 motion-reduce:transition-none max-md:hidden">
      <Pencil size={12} aria-hidden="true" />
    </button>
  );
  const nameField = renaming && onRename && (
    <RenameTitle value={bot.name} startEditing onCommit={onRename} onEditingChange={(editing) => { if (!editing) setRenaming(false); }}
      inputClassName="h-[39px] w-[200px] max-w-full rounded-e-full ps-1 pe-3 text-[14px] font-medium" />
  );
  const toastView = <UndoToast toast={toast} onDone={() => setToast(null)} />;

  if (!switcher) {
    return (
      <>
        {nameField ? (
          <div data-chathead-pill className={cn("flex h-[39px] touch:h-10 min-w-0 max-w-full items-center rounded-full ps-[3.5px]", ELEVATED_FLOAT)}>
            <span className={FACE}>{face}</span>
            {nameField}
          </div>
        ) : (
          <button type="button" data-chathead-pill data-tour="bot-pill" onClick={onToggle} title={memoryAlert ?? t("chat.openBotPanel")}
            aria-label={[profileLabel, conversation, working, privacyLabel, memoryAlert, elsewhereLabel].filter(Boolean).join(", ")}
            aria-expanded={open} aria-controls={open ? BOT_PANEL_ID : undefined}
            className={cn("group flex h-[39px] touch:h-10 min-w-[calc(55px+3ch)] max-w-full items-center rounded-full ps-[3.5px] pe-3 text-[14px] text-ink/85 hover:text-ink", ELEVATED_FLOAT, ELEVATED_HOVER)}>
            <span data-chathead-avatar className={cn(FACE, "transition-opacity duration-[120ms] group-hover:opacity-80 touch:opacity-100 motion-reduce:transition-none")}>{face}</span>
            <span className="flex min-w-0 items-center gap-2 ps-[7.5px]">{details}</span>
          </button>
        )}
        {pencil}
        {toastView}
      </>
    );
  }

  const active = openTabId(bot), current = tabs.find((tab) => tab.threadId === active), canWrite = bot.yourAccess !== "view";
  const tasks = new Map(bot.tasks?.map((task) => [task.threadId, task]));
  const itemFor = (tab: ThreadTab): SidebarMenuItem => {
    const selected = tab.threadId === active;
    const task = tab.draft ? undefined : tasks.get(tab.threadId);
    const at = task ? threadRecency(task) : 0;
    return {
      key: `thread:${tab.threadId}`, label: tabTitle(tab), title: tabTitle(tab), checked: selected,
      value: at ? threadUpdatedLabel(at, now) : undefined,
      trailing: selected ? <span className="flex items-center gap-2"><ThreadMark tab={tab} /><Check size={16} aria-hidden="true" /></span> : <ThreadMark tab={tab} />,
      onSelect: () => { if (!selected) dispatch({ type: "switchTask", botId: bot.id, threadId: tab.threadId }); },
      rowIntent: readAheadIntent(bot.id, tab.threadId),
    };
  };
  const folders = new Map(bot.projects?.map((folder) => [folder.id, { name: folder.name, items: [] as SidebarMenuItem[] }]));
  const unfiled: SidebarMenuItem[] = [];
  for (const tab of tabs) (folders.get(tasks.get(tab.threadId)?.projectId ?? "")?.items ?? unfiled).push(itemFor(tab));
  // Conversations outside any folder lead under one heading; a folder is named only once a conversation here is in it,
  // so a bot without folders keeps its plain list.
  if (unfiled[0]) unfiled[0].heading = t("botPanel.conversations.title");
  const items: SidebarMenuItem[] = [...unfiled];
  for (const folder of folders.values()) {
    if (!folder.items.length) continue;
    folder.items[0]!.heading = folder.name;
    items.push(...folder.items);
  }
  const pinnable = canWrite && current && !current.draft && !bot.switchingTo && !isPlaceId(bot.id) ? current : undefined;
  if (allowPhoneHandoff && current && !current.draft) {
    items.push({ key: "phone-handoff", separatorBefore: true, label: t("result.phone"), icon: <Smartphone size={16} />,
      onSelect: () => openConversationDialog({ kind: "phone", botId: bot.id, threadId: bot.threadId }) });
  }
  if (pinnable) {
    items.push({ key: "pin-thread", separatorBefore: true, label: t(pinnable.pinned ? "chat.unpinThread" : "chat.pinThread"),
      icon: pinnable.pinned ? <PinOff size={16} /> : <Pin size={16} />, onSelect: () => threadRowActions(bot.id, dispatch).onPin(pinnable, !pinnable.pinned) });
  }
  const archivable = canWrite && current && !current.draft && current.closable && !bot.switchingTo ? current : undefined;
  if (archivable) {
    items.push({ key: "archive-thread", separatorBefore: !pinnable, label: t("task.archive"), icon: <Archive size={16} />, onSelect: () => archive(archivable.threadId) });
  }
  if (canWrite) {
    items.push({ key: "new-thread", separatorBefore: !archivable && !pinnable, label: t("botPanel.conversations.new"), icon: <SquarePen size={16} />,
      trailing: <ShortcutHint id="new-thread" />, onSelect: () => dispatch({ type: "newTask", botId: bot.id }) });
  }
  items.push({ key: "about", separatorBefore: true, label: t("chat.aboutBot", { name: bot.name }), chevron: true, onSelect: onToggle });

  const onOpenChange = (next: boolean) => {
    setMenuOpen(next);
    if (next) requestAnimationFrame(() => landOnOpenThread(pill.current));
  };
  // A menu opened with the mouse leaves focus on the pill: an arrow then steps into it, at the open conversation.
  const intoMenu = (event: ReactKeyboardEvent) => {
    if (!menuOpen || (event.key !== "ArrowDown" && event.key !== "ArrowUp") || (event.target as HTMLElement).getAttribute("aria-haspopup") !== "menu") return;
    const row = openThreadRow(pill.current)?.row;
    if (!row) return;
    event.preventDefault();
    row.focus();
  };

  return (
    <>
      <div ref={pill} data-chathead-pill data-chathead-stacked={stacked || undefined} data-tour="bot-pill" data-pointer-used={pointer ? "" : undefined} onPointerDown={onPointerDown} onKeyDown={intoMenu}
        className={cn("flex max-w-full items-center text-[14px] [&>div]:flex [&>div]:min-w-0", stacked ? "min-w-0 flex-col gap-0.5" : cn("h-[39px] touch:h-10 min-w-[calc(77px+3ch)] rounded-full", ELEVATED_FLOAT, menuOpen ? ELEVATED_OPEN : ELEVATED_TINT))}>
        {/* Two buttons in one pill: the face opens the bot panel, the rest of the pill opens its conversations. The guided
            tour's "open its panel" step lights the whole pill, face included, rather than the menu button alone. */}
        <button type="button" data-chathead-avatar onClick={onToggle} title={memoryAlert ?? t("chat.openBotPanel")} aria-label={[profileLabel, memoryAlert].filter(Boolean).join(", ")}
          aria-expanded={open} aria-controls={open ? BOT_PANEL_ID : undefined}
          className={cn(stacked ? "size-11 items-center justify-center" : "m-[3.5px] touch:m-0 touch:size-10 touch:items-center touch:justify-center", FACE, "transition-opacity duration-[120ms] hover:opacity-80 focus-visible:outline-2 focus-visible:outline-focus motion-reduce:transition-none")}>
          {face}
        </button>
        {nameField || (
          <SidebarPopoverMenu items={items} ariaLabel={t("botPanel.conversations.title")} triggerTitle={memoryAlert ?? undefined} onOpenChange={onOpenChange}
            triggerLabel={[t("chat.showConversations", { name: bot.name }), conversation, privacyLabel, memoryAlert, elsewhereLabel].filter(Boolean).join(", ")}
            triggerClassName={cn("flex min-w-0 max-w-full items-center text-ink/85 hover:text-ink focus-visible:-outline-offset-2", stacked ? cn("min-h-8 gap-1 rounded-full px-2.5", ELEVATED_FLOAT, menuOpen ? ELEVATED_OPEN : ELEVATED_TINT) : "h-[39px] touch:h-10 gap-2 rounded-e-full ps-1 pe-3 max-md:gap-1 max-md:pe-2")}
            renderTrigger={({ open: shown }) => (
              <>
                {details}
                <ChevronDown size={14} aria-hidden="true" className={cn("shrink-0 text-ink-secondary transition-[rotate] duration-[120ms] ease-out motion-reduce:transition-none", shown && "rotate-180")} />
              </>
            )} />
        )}
      </div>
      {pencil}
      {toastView}
    </>
  );
}
