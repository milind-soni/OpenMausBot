import { useEffect, useId, useRef, useState } from "react";
import { Layout, Maximize2, X } from "lucide-react";
import { ChatView } from "@/components/ChatView";
import { GroupView } from "@/components/GroupView";
import { QuickActionsInMenuContext } from "@/components/message-menu";
import { RoomAudienceMark, sharedDepartmentName, TeamOwnHelperHeader, TeamPrivateHeader, TeamSharedHeader } from "@/components/TeamPrivateChatsLine";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { listenLiveFrames } from "@/lib/live-events";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { setSplitScreenMessages, subscribeSplitScreenThread, useSplitScreenStore, type SplitScreenThread } from "@/lib/split-screen-store";
import { TWO_SIDE_PANELS_FIT, useMediaQuery } from "@/lib/use-media-query";
import { threadPagesNewestFirst } from "@/state/message-history";
import { isNewChatThread } from "@/state/new-chat";
import { currentTaskBot, type Bot, type Group, type Message } from "@/state/store";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { ownChatStarted } from "@/state/team-chats";

interface SplitScreenViewProps {
  left: SplitScreenThread | null;
  right: SplitScreenThread | null;
  onClose: () => void;
  onSwap: () => void;
  /** Opens the selected thread in the main chat instead of staying in split screen. */
  onOpenThread: (thread: SplitScreenThread) => void;
}

interface PaneState {
  threadId: string;
  messages: Message[];
  activeLeafId: string | null;
  hasMore: boolean;
  loading: boolean;
  loadFailed: boolean;
}

function resolveThreadOwner(
  bots: readonly Bot[],
  groups: readonly Group[],
  thread: SplitScreenThread,
): { bot: Bot | undefined; group: Group | undefined; ownerName: string; threadTitle: string } {
  const group = groups.find((g) => g.id === thread.botId || g.threadId === thread.threadId || (g.tasks ?? []).some((task) => task.threadId === thread.threadId));
  const bot = group ? undefined : bots.find((b) => b.id === thread.botId || b.threadId === thread.threadId || (b.tasks ?? []).some((task) => task.threadId === thread.threadId));
  const owner = group ?? bot;
  const taskTitle = owner?.tasks?.find((task) => task.threadId === thread.threadId)?.title;
  const groupFallback = group && group.threadId === thread.threadId ? groupDisplayName(group) : undefined;
  return {
    bot,
    group,
    ownerName: group ? groupDisplayName(group) : bot?.name ?? thread.botId,
    threadTitle: taskTitle ?? groupFallback ?? thread.threadId,
  };
}

function usePaneMessages(threadId: string, retryKey: number): PaneState {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<PaneState>({
    threadId,
    messages: [],
    activeLeafId: null,
    hasMore: false,
    loading: true,
    loadFailed: false,
  });

  useEffect(() => {
    let cancelled = false;
    let hadPage = false;
    let initialLeafSet = false;
    let loadingHistory = true;
    let seq = 0;
    let explicitActiveAfter: number | null = null;
    const pendingPatches = new Map<string, Message>();
    const pendingAppends: Array<{ seq: number; message: Message }> = [];

    setState({ threadId, messages: [], activeLeafId: null, hasMore: false, loading: true, loadFailed: false });

    const unsubMissed = listenLiveFrames({
      onFrame: () => {},
      onMissedFrames: () => {
        if (!cancelled) setReloadKey((k) => k + 1);
      },
    });

    const unsubscribe = subscribeSplitScreenThread(threadId, (event) => {
      if (cancelled) return;
      if (event.kind === "active") {
        explicitActiveAfter = ++seq;
        setState((prev) => prev.threadId === threadId ? { ...prev, activeLeafId: event.activeLeafId } : prev);
        return;
      }
      const eventSeq = ++seq;
      if (!event.patch && !initialLeafSet) {
        pendingAppends.push({ seq: eventSeq, message: event.message });
      } else if (event.patch && loadingHistory) {
        pendingPatches.set(event.message.id, event.message);
      }
      setState((prev) => {
        if (prev.threadId !== threadId) return prev;
        const exists = prev.messages.some((m) => m.id === event.message.id);
        if (event.patch && !exists) return prev;
        const messages = exists
          ? prev.messages.map((m) => m.id === event.message.id ? event.message : m)
          : [...prev.messages, event.message];
        const activeLeafId = !event.patch && !prev.loading && !exists && (event.message.parentId ?? null) === prev.activeLeafId
          ? event.message.id
          : prev.activeLeafId;
        return { ...prev, messages, activeLeafId };
      });
    });

    void (async () => {
      try {
        for await (const loaded of threadPagesNewestFirst(threadId)) {
          if (cancelled) return;
          hadPage = true;
          const establishingLeaf = !initialLeafSet;
          initialLeafSet = true;
          const patchesSnapshot = new Map(pendingPatches);
          const appendsSnapshot = establishingLeaf ? [...pendingAppends] : [];
          const activeCutoff = explicitActiveAfter;
          for (const m of loaded.messages) pendingPatches.delete(m.id);
          if (establishingLeaf) pendingAppends.length = 0;
          setState((prev) => {
            if (prev.threadId !== threadId) return prev;
            const live = new Map(prev.messages.map((m) => [m.id, m]));
            const seen = new Set(loaded.messages.map((m) => m.id));
            const messages = [
              ...loaded.messages.map((m) => patchesSnapshot.get(m.id) ?? live.get(m.id) ?? m),
              ...prev.messages.filter((m) => !seen.has(m.id)),
            ];
            let activeLeafId = prev.activeLeafId ?? loaded.activeLeafId;
            if (establishingLeaf) {
              for (const entry of appendsSnapshot) {
                if (activeCutoff !== null && entry.seq <= activeCutoff) continue;
                if ((entry.message.parentId ?? null) === activeLeafId) {
                  activeLeafId = entry.message.id;
                }
              }
            }
            return {
              threadId,
              messages,
              activeLeafId,
              hasMore: loaded.hasMore,
              loading: false,
              loadFailed: false,
            };
          });
        }
        loadingHistory = false;
        pendingPatches.clear();
        if (!cancelled && !hadPage) {
          setState((prev) => prev.threadId === threadId ? { ...prev, loading: false, loadFailed: false, hasMore: false } : prev);
        }
      } catch {
        loadingHistory = false;
        pendingPatches.clear();
        if (!cancelled) {
          setState((prev) => prev.threadId === threadId
            ? { ...prev, loading: false, loadFailed: true, hasMore: hadPage ? true : false }
            : prev);
        }
      }
    })();

    return () => {
      cancelled = true;
      unsubMissed();
      unsubscribe();
    };
  }, [threadId, retryKey, reloadKey]);

  useEffect(() => {
    if (state.threadId === threadId) setSplitScreenMessages(threadId, state.messages);
  }, [threadId, state.threadId, state.messages]);

  useEffect(() => () => {
    setSplitScreenMessages(threadId, null);
  }, [threadId]);

  return state;
}

function SplitScreenPane({
  thread,
  sideLabel,
  className,
  onOpenThread,
}: {
  thread: SplitScreenThread;
  sideLabel: string;
  className?: string;
  onOpenThread: (thread: SplitScreenThread) => void;
}) {
  const { bot, group, ownerName, threadTitle, team } = useStoreSelector(
    (s) => ({ ...resolveThreadOwner(s.bots, s.groups, thread), team: s.config?.team }),
    sameFields,
  );
  const [retryKey, setRetryKey] = useState(0);
  const pane = usePaneMessages(thread.threadId, retryKey);

  const botTask = bot?.tasks?.find((task) => task.threadId === thread.threadId);
  const groupTask = group?.tasks?.find((task) => task.threadId === thread.threadId);
  const privateChat = Boolean(team && bot) && (botTask?.private === true || isNewChatThread(thread.threadId) || (ownChatStarted(thread.threadId) && !botTask?.shared));
  const ownHelper = Boolean(team && bot) && !privateChat && Boolean(bot?.defaultBot?.person);
  const sharedChat = Boolean(team && bot) && !privateChat && !ownHelper;

  const openedBot: Bot | null = bot
    ? {
        ...(botTask ? currentTaskBot(bot, thread.threadId) : { ...bot, threadId: thread.threadId }),
        messages: pane.messages,
        activeLeafId: pane.activeLeafId,
        hasMore: pane.hasMore,
      }
    : null;
  const openedGroup: Group | null = group
    ? {
        ...group,
        threadId: thread.threadId,
        messages: pane.messages,
        hasMore: pane.hasMore,
        working: groupTask?.working ?? false,
        busyBotId: groupTask?.busyBotId ?? null,
        pinnedCwd: groupTask?.pinnedCwd,
        pinnedMessageId: groupTask?.pinnedMessageId,
      }
    : null;

  return (
    <section
      aria-label={`${sideLabel}: ${threadTitle}`}
      className={cn("flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden bg-app", className)}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2 text-[12px] text-ink-secondary border-b border-hairline bg-control">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-medium">{sideLabel}</span>
          <span className="truncate font-medium text-ink" dir="auto">{threadTitle}</span>
          <span className="inline-flex min-w-0 items-center gap-1 text-ink-tertiary">
            <span className="truncate" dir="auto">{ownerName}</span>
            {group && <RoomAudienceMark />}
          </span>
          {privateChat && <TeamPrivateHeader />}
          {ownHelper && <TeamOwnHelperHeader />}
          {sharedChat && team && bot && (
            <TeamSharedHeader
              team={team}
              onlyPeopleAdded={bot.onlyPeopleAdded}
              department={sharedDepartmentName(bot)}
              plusPeople={bot.departmentPlusPeople}
              sharedWith={botTask?.sharedWith?.name}
            />
          )}
        </div>
        <button
          type="button"
          data-split-screen-pane
          onClick={() => onOpenThread(thread)}
          aria-label={t("home.view")}
          title={t("home.view")}
          className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] transition-colors motion-reduce:transition-none"
        >
          <Maximize2 size={13} aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {pane.loading ? (
          <p className="p-4 text-sm text-ink-secondary">{t("chat.loadingFork")}</p>
        ) : pane.loadFailed && pane.messages.length === 0 ? (
          <div role="alert" className="flex items-center gap-3 p-4 text-sm text-ink-secondary">
            <span>{t("chat.forkUnavailable")}</span>
            <button
              type="button"
              className="rounded px-2 py-1 text-ink hover:bg-raised"
              onClick={() => setRetryKey((k) => k + 1)}
            >
              {t("chat.retry")}
            </button>
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col">
            {pane.loadFailed && (
              <div role="alert" className="flex shrink-0 items-center justify-between gap-3 border-b border-hairline bg-control px-3 py-1.5 text-xs text-ink-secondary">
                <span>{t("chat.forkUnavailable")}</span>
                <button
                  type="button"
                  className="rounded px-2 py-0.5 text-ink hover:bg-raised"
                  onClick={() => setRetryKey((k) => k + 1)}
                >
                  {t("chat.retry")}
                </button>
              </div>
            )}
            <div className="min-h-0 flex-1">
              <QuickActionsInMenuContext value={true}>
                {openedBot ? (
                  <ChatView key={thread.threadId} bot={openedBot} inForkPanel />
                ) : openedGroup ? (
                  <GroupView key={thread.threadId} group={openedGroup} inForkPanel />
                ) : (
                  <p className="p-4 text-sm text-ink-secondary">{t("chat.forkUnavailable")}</p>
                )}
              </QuickActionsInMenuContext>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * SplitScreenView renders two conversations side by side (or stacked on narrow
 * windows) inside an accessible modal overlay.
 */
export function SplitScreenView({ left, right, onClose, onSwap, onOpenThread }: SplitScreenViewProps) {
  const horizontal = useMediaQuery(TWO_SIDE_PANELS_FIT);
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusEl = useRef(useSplitScreenStore.getReturnFocusEl()).current;
  const titleId = useId();

  useModalDialog(dialogRef, onClose, returnFocusEl);

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex flex-col bg-panel outline-none"
      data-split-screen-overlay
    >
      {/* Header bar */}
      <div className="flex items-center justify-between px-4 py-2 bg-control border-b border-hairline">
        <h2 id={titleId} className="text-[13px] font-medium text-ink-secondary">{t("splitScreen.title")}</h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onSwap}
            className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink"
            aria-label={t("splitScreen.swap")}
          >
            <Layout size={14} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-danger/[0.06] hover:text-danger"
            aria-label={t("splitScreen.close")}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Two thread panes */}
      <div className={cn("flex flex-1 min-h-0 overflow-hidden", horizontal ? "flex-row" : "flex-col")}>
        {left && (
          <SplitScreenPane
            key={`${left.botId}:${left.threadId}`}
            thread={left}
            sideLabel={t("splitScreen.left")}
            className={horizontal ? "border-r border-hairline" : "border-b border-hairline"}
            onOpenThread={onOpenThread}
          />
        )}
        {right && (
          <SplitScreenPane
            key={`${right.botId}:${right.threadId}`}
            thread={right}
            sideLabel={t("splitScreen.right")}
            onOpenThread={onOpenThread}
          />
        )}
      </div>
    </div>
  );
}
