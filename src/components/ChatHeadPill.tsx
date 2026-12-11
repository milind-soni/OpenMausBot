import { localizedTaskTitle } from "@/lib/task-title";
import { Archive, Check, ChevronDown, ChevronRight, Lock, SquarePen, UserRound, Users } from "lucide-react";
import { useEffect, useMemo, type ComponentProps, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store"; import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { awayFromMainThread } from "@/state/thread-navigation";
import { readAheadIntent } from "@/state/use-thread-prefetch";
import { useComposerFocused } from "@/lib/composer-focus";
import { BotSettingsDialog, preloadOverNetwork } from "./lazy-screens";
import { BotAvatar } from "./Avatar";
import { ELEVATED_FLOAT, ELEVATED_HOVER, ELEVATED_TINT } from "./elevated";
import { sidebarBotActivityTasks } from "./SidebarBotActivity";
import { BOT_PANEL_ID } from "./bot-panel/side-panel";
import { sharedChatAudience } from "./TeamPrivateChatsLine";
import { ShortcutHint } from "./ShortcutHint";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { openTabId, showsTabs, threadTabs } from "./thread-tabs";
import { tabTitle, ThreadSwitcherPill } from "./ThreadSwitcherPill";
import { UndoToast, useUndoToast } from "./UndoToast";
import { MemoryLimitMark } from "./MemoryLimitMark";

/** The factory title a new conversation starts with. */
const UNTITLED = "New thread";
const CHEVRON_MOTION = "duration-[140ms] ease-[cubic-bezier(.22,1,.36,1)]";
const COMPOSER_GLANCE = { x: 0, y: 0.36 } as const;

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

/** Simple mode's whole chat header: the bot's face and name in one pill, which opens and closes the bot panel. With two
 * threads or more it also names the one on screen, which opens the bot's threads to switch; with one, away from the bot's
 * main conversation, it names that. A dot says another of the bot's conversations needs a
 * look; a red mark says its memory is past the limit it loads; a team chat says who can read it with one quiet glyph.
 *
 * With `menu` the pill holds two buttons: the face opens the bot panel, and the rest says when the bot is working and
 * opens the bot's conversations and a new one in a menu under it. */
export function ChatHeadPill({ bot, avatar, privacy, onToggle, switcher = false, menu = false, memoryAlert = null }: {
  bot: Bot;
  switcher?: boolean;
  menu?: boolean;
  avatar: Pick<ComponentProps<typeof BotAvatar>, "state" | "motion" | "motionKey" | "animated">;
  privacy: ChatHeadPrivacy;
  onToggle: () => void;
  memoryAlert?: string | null;
}) {
  const open = useStoreSelector((state) => state.settingsOpen), pendingQueued = useStoreSelector((state) => state.pendingQueued);
  const composerFocused = useComposerFocused(bot.threadId);
  const glance = composerFocused && !bot.busy ? COMPOSER_GLANCE : undefined;
  const elsewhere = sidebarBotActivityTasks(bot, pendingQueued).filter((task) => task.threadId !== bot.threadId).length;
  const privacyLabel = privacyLabelOf(privacy);
  const PrivacyIcon = privacy ? PRIVACY_ICONS[privacy.kind] : Users;
  const title = bot.tasks?.find((task) => task.threadId === bot.threadId)?.title;
  // Simple mode calls an untitled conversation what it is, never a "thread".
  const conversation = !awayFromMainThread(bot, false) ? (privacy?.kind === "shared" ? t("task.sharedChat") : null)
    : !title || title === UNTITLED ? t("task.untitledChat") : localizedTaskTitle(title);
  const profileLabel = t("chat.openProfileAria", { name: bot.name });
  const withAlert = [profileLabel, memoryAlert].filter(Boolean).join(", ");
  const spoken = [profileLabel, conversation, privacyLabel, memoryAlert].filter(Boolean).join(", ");
  const limitMark = memoryAlert ? <MemoryLimitMark label={memoryAlert} /> : null;
  const tabs = useMemo(() => (switcher ? threadTabs(bot) : []), [switcher, bot.id, bot.threadId, bot.switchingTo, bot.mainThreadId, bot.tasks, bot.busy]);
  const dispatch = useStoreDispatch();
  // Over a network the idle sweep starts 5 s after load, and a chip tap before it reaches the panel froze while the
  // chunk came. The chip is the panel's main way in, so its chunk comes as soon as the chip shows.
  useEffect(() => preloadOverNetwork(BotSettingsDialog), []);
  // Held here, not in the switcher: archiving the second-last thread folds the switcher away, and Undo must outlive it.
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
  const toastView = <UndoToast toast={toast} onDone={() => setToast(null)} />;
  if (menu && switcher) {
    const active = openTabId(bot), current = tabs.find((tab) => tab.threadId === active), canWrite = bot.yourAccess !== "view";
    const items: SidebarMenuItem[] = tabs.map((tab) => ({
      key: `thread:${tab.threadId}`, label: tabTitle(tab), title: tabTitle(tab), checked: tab.threadId === active,
      trailing: tab.threadId === active ? <Check size={16} aria-hidden="true" /> : undefined,
      onSelect: () => { if (tab.threadId !== active) dispatch({ type: "switchTask", botId: bot.id, threadId: tab.threadId }); },
      rowIntent: readAheadIntent(bot.id, tab.threadId),
    }));
    if (items[0]) items[0].heading = t("botPanel.conversations.title");
    if (canWrite && current && !current.draft && current.closable && !bot.switchingTo) {
      items.push({ key: "archive-thread", separatorBefore: true, label: t("task.archive"), icon: <Archive size={16} />, onSelect: () => archive(current.threadId) });
    }
    if (canWrite) {
      items.push({ key: "new-thread", label: t("botPanel.conversations.new"), icon: <SquarePen size={16} />, trailing: <ShortcutHint id="new-thread" />, onSelect: () => dispatch({ type: "newTask", botId: bot.id }) });
    }
    items.push({ key: "about", separatorBefore: true, label: t("chat.aboutBot", { name: bot.name }), chevron: true, onSelect: onToggle });
    return (
      <>
      <div data-chathead-pill className={cn("flex min-w-0 items-center rounded-full", ELEVATED_FLOAT, ELEVATED_TINT)}>
        {/* Two buttons in one pill: the face, on a disc of its own so it reads as a button, opens the bot's settings; the rest
            of the pill opens its conversations. */}
        <button type="button" data-chathead-avatar onClick={onToggle} title={t("chat.openBotPanel")} aria-label={withAlert} aria-expanded={open} aria-controls={open ? BOT_PANEL_ID : undefined}
          className="m-[3.5px] flex shrink-0 rounded-full bg-ink/[0.06] p-0.5 shadow-[0_0_0_0.5px_var(--color-edge)] transition-colors duration-(--motion-pill-hover) ease-out hover:bg-ink/[0.13] focus-visible:outline-2 focus-visible:outline-focus aria-expanded:bg-ink/[0.13] motion-reduce:transition-none">
          <BotAvatar bot={bot} size={28} {...avatar} glance={glance} />
        </button>
        <SidebarPopoverMenu items={items} ariaLabel={t("botPanel.conversations.title")} triggerTour="bot-pill" triggerTitle={memoryAlert ?? undefined}
          triggerLabel={[t("chat.showConversations", { name: bot.name }), conversation, privacyLabel, memoryAlert, elsewhere > 0 && t("task.otherActivity", { count: elsewhere })].filter(Boolean).join(", ")}
          triggerClassName="flex h-[39px] min-w-0 max-w-full items-center gap-2 rounded-e-full ps-1 pe-3 text-ink/85 hover:text-ink"
          renderTrigger={({ open: shown }) => (
            <>
              <span dir="auto" title={bot.name} className="max-w-[200px] min-w-0 truncate text-[14px] font-medium leading-5">{bot.name}</span>
              {bot.busy && <span data-chathead-working className="min-w-0 shrink-[99] truncate text-[14px] leading-5 lowercase text-ink-secondary">· {t("chat.activity.working")}</span>}
              {limitMark}
              {privacyLabel && <span data-chathead-privacy={privacy?.kind} title={privacyLabel} className="flex shrink-0 text-ink-tertiary"><PrivacyIcon size={13} aria-hidden="true" /><span className="sr-only">{privacyLabel}</span></span>}
              {elsewhere > 0 && <span data-chathead-elsewhere className="size-1.5 shrink-0 rounded-full bg-accent" />}
              <ChevronDown size={14} aria-hidden="true" className={cn("shrink-0 text-ink-secondary transition-[rotate] duration-[120ms] ease-out motion-reduce:transition-none", shown && "rotate-180")} />
            </>
          )} />
      </div>
      {toastView}
      </>
    );
  }
  if (showsTabs(tabs)) {
    const head = <>
      <BotAvatar bot={bot} size={28} {...avatar} glance={glance} />
      <span dir="auto" title={bot.name} className="min-w-0 truncate text-[14px] font-medium leading-5">{bot.name}</span>
      {limitMark}
      {privacyLabel && <span data-chathead-privacy={privacy?.kind} title={privacyLabel} className="flex shrink-0 text-ink-tertiary"><PrivacyIcon size={13} aria-hidden="true" /><span className="sr-only">{privacyLabel}</span></span>}
      {elsewhere > 0 && <span role="img" data-chathead-elsewhere aria-label={t("task.otherActivity", { count: elsewhere })} className="size-1.5 shrink-0 rounded-full bg-accent" />}
    </>;
    return <><PanelCovers open={open}><ThreadSwitcherPill bot={bot} tabs={tabs} head={<span className="flex min-w-0 items-center gap-2 pe-1">{head}</span>} label={withAlert} title={memoryAlert ?? undefined} panelOpen={open} onToggle={onToggle} onArchive={archive} /></PanelCovers>{toastView}</>;
  }
  return (
    <>
    <PanelCovers open={open}>
    <button
      type="button"
      data-chathead-pill
      data-tour="bot-pill"
      onClick={onToggle}
      title={memoryAlert ?? t("chat.openBotPanel")}
      aria-label={spoken}
      aria-expanded={open}
      aria-controls={open ? BOT_PANEL_ID : undefined}
      className={cn("group flex min-w-0 max-w-full items-center gap-2 rounded-full py-[5.5px] ps-[5.5px] pe-[13.5px] text-ink/85 hover:text-ink", ELEVATED_FLOAT, ELEVATED_HOVER)}
    >
      <BotAvatar bot={bot} size={28} {...avatar} glance={glance} />
      <span dir="auto" title={bot.name} className="min-w-0 truncate text-[14px] font-medium leading-5">{bot.name}</span>
      {limitMark}
      {conversation && (
        <>
          <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
          <span data-chathead-conversation dir="auto" title={conversation} className="min-w-0 max-w-[180px] truncate text-[14px] font-medium leading-5 text-ink-secondary">{conversation}</span>
        </>
      )}
      {privacyLabel && (
        <span data-chathead-privacy={privacy?.kind} title={privacyLabel} className="flex shrink-0 text-ink-tertiary">
          <PrivacyIcon size={13} aria-hidden="true" />
          <span className="sr-only">{privacyLabel}</span>
        </span>
      )}
      {elsewhere > 0 && (
        <span role="img" data-chathead-elsewhere aria-label={t("task.otherActivity", { count: elsewhere })} className="size-1.5 shrink-0 rounded-full bg-accent" />
      )}
      {!open && !conversation && (
        // Hidden at rest and folded into the gap, so the pill stays tight; it slides in on hover or keyboard focus.
        <span aria-hidden="true" data-chathead-chevron className={cn("-ms-2 flex w-0 shrink-0 overflow-hidden opacity-0 transition-[width,margin,opacity] group-hover:-ms-0.5 group-hover:w-3 group-hover:opacity-100 group-focus-visible:-ms-0.5 group-focus-visible:w-3 group-focus-visible:opacity-100", CHEVRON_MOTION)}>
          <ChevronRight size={12} className="shrink-0 text-ink-tertiary" />
        </span>
      )}
    </button>
    </PanelCovers>
    {toastView}
    </>
  );
}

function PanelCovers({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div
      data-chathead-pill-slot={open ? "covered" : "shown"}
      inert={open}
      className={cn(
        "flex min-w-0 max-w-full transition-[opacity,scale] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
        open && "pointer-events-none scale-[0.96] opacity-0",
      )}
    >
      {children}
    </div>
  );
}
