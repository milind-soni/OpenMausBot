import { groupDisplayName } from "@/lib/group-name";
import { OrganizationIdentity } from "./OrganizationIdentity";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch } from "react";
import { createPortal } from "react-dom";
import { Archive, Check, ChevronRight, ClipboardCopy, Crown, FolderInput, FolderPlus, LayoutTemplate, Loader2, MessageSquarePlus, MoreHorizontal, Network, Pencil, Phone, Pin, Plus, SquarePen, TextQuote, Trash2, Users, X } from "lucide-react";
import { botPendingQueued, botRoutineRuns, sameBotRowProps, sidebarState } from "./sidebar-state"; import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import { useStoreRef } from "@/state/store-ref"; import { sameDrawnBots } from "@/lib/drawn-bots";
import { api, formatTime, visibleMessages, currentTaskBot, botOpensTo, openBot, openThread, type Action, type AppState, type Bot, type BotProject, type Group, type InstanceInfo, type Message } from "@/state/store";
import { approvalModeFor } from "../../shared/approval-mode";
import { liveActivityLabel, sidebarMessage } from "@/lib/live-activity";
import { SidebarWorkingStep, workingThreadId } from "./SidebarWorkingStep"; import { openBotRow, openTaskRow } from "@/state/thread-navigation";
import { openRoomRow } from "@/lib/last-room-thread";
import { BotAvatar } from "./Avatar"; import { useMotionBeat } from "./mascot-beat";
import { BotEngineMark, BotModelBadge, botTooltip } from "./BotModelBadge"; import { SidebarBotRole } from "./BotRole";
import { stateForBot } from "@/lib/mascot";
import { cn } from "@/lib/cn";
import { searchMatchesThreads, useSearchDisclosure } from "@/lib/search-disclosure";
import { useHeldMenuMotion, useMenuMotion } from "./MenuMotion";
import { lastNonReceipt } from "@/lib/receipts";
import { botPreview, groupPreview, lastLine, shortPreview, waitingPreview } from "./sidebar-preview";
import { activeLocale, t } from "@/lib/i18n"; import { isBotHeld } from "@/lib/bot-pause";
import { copyText } from "@/lib/copy-text";
import type { LocaleKey } from "@/locales";
import { ConfirmDialog } from "./ConfirmDialog";
import { BulkSelectFilters, ThreadListFooter, deleteThreadsInBulk, retitleThreadsInBulk, useBulkSelect } from "./BulkSelectBar";
import { SidebarThreadLabels, ThreadFoldChevron, useFillOnLabel } from "./SidebarThreadLabels";
import { RoomMark, StackedMauses } from "./StackedMauses";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import { nextRename } from "@/lib/rename";
import { useDesktopCapabilities, windowFramed } from "./DesktopCapabilities";
import { MIN_QUERY } from "@/lib/search-hit";
import { useDepartmentManageCheck, useDepartmentOpenCheck } from "@/lib/use-department-lead"; import { departmentRoomShown, openDepartmentRoom, SidebarDepartmentDialogs, TeamHubDefaultRow, type DefaultGroupRowDraw } from "./DefaultGroupRow"; import { ImportDialog, ShareTemplateDialog, TeamDialog, TeamLibraryPanel, TeamSettingsDialog } from "./lazy-screens";
import { SidebarNewChatPanel } from "./SidebarNewChatPanel";
import { openCommandPalette } from "./CommandPalette";
import { RenameTitle } from "./RenameTitle";
import { BotProjectDialog, FolderActions, FolderIcon, navigateThreadMenu } from "./BotProjects";
import { NewTaskFolderDialog } from "./NewTaskFolderDialog";
import { GroupThreadList } from "./SidebarGroupThreadList";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { draggedFolder, FOLDER_DRAG_TYPE, moveFolder, placeFolder } from "@/lib/folder-order";
import { folderUnreadThreadIds, markFolderRead } from "@/lib/folder-read";
import { archivedAside, ArchivedThreadGroup, HelperThreadGroup, isArchived, orderedThreadList, partitionHelperThreads, stampClock, threadRecency, threadRowActions, UngroupedThreadList, useRelativeNow, useRevealedThreadRow, useSnoozeExpiry, visibleSidebarThreads } from "./SidebarThreadRow"; import { SidebarConversationRow } from "./SidebarConversationRow"; import { useSidebarThreadDrag } from "./SidebarThreadDrag";
import { setSidebarDensity, setSidebarFolderCollapsed, useSidebarCollapsedFolders, useSidebarDensity, usePinnedCircles, useSidebarShowAllThreads, useUniversalPins, type SidebarDensity } from "@/lib/sidebar-preferences"; import { armEdge, disarmEdge, setEdgePin, toggleEdgePin, useEdgePull } from "@/lib/edge-pull"; import { KeepOpen } from "./EdgePull";
import { useOpenCurrentFolder } from "./sidebar-folder-reveal";
import {
  ATTENTION_SECTION_ID,
  BOT_CHATS_SECTION_ID,
  BOTS_SECTION_ID,
  CHANNELS_SECTION_ID,
  PINNED_SECTION_ID,
  TOOLS_SECTION_ID,
  UNREAD_SECTION_ID,
  partitionSidebarBots,
  partitionSidebarGroups,
  pinnedCircleThreadListVisible,
  sectionsInUse,
  sidebarBotRows,
  sidebarSectionLabel,
  userSectionId,
  userSectionName,
  withPrimaryTile,
  withUnreadSection,
} from "@/lib/sidebar-layout";
import { stepKey, type BotDropPlace } from "@/lib/sidebar-bot-drop";
import { BotDropLine, botRowDropClass, useSidebarBotDrag, type BotRowDrag } from "./SidebarBotDrag";
import { useSidebarRoomDrag } from "./SidebarRoomDrag";
import { useSidebarSections } from "./SidebarSections";
import { departmentNames, moveBotsToSection, useDepartmentOrder } from "./bot-sections";
import { sidebarSectionAttention } from "@/lib/sidebar-attention";
import { botListItemPointerIntent } from "@/lib/sidebar-selection";
import { SidebarFooter } from "./SidebarFooter";
import { SidebarPhoneBar } from "./SidebarPhoneBar";
import { PhoneHero } from "./SidebarPhoneHero"; import { SidebarChiefTopics } from "./SidebarChiefTopics";
import { SidebarProfileMenu } from "./SidebarProfileMenu";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { GlassBar, GlassScrollFrame, GlassScroller } from "./GlassScrollFrame";
import { DesktopWorkspaceSwitcher, endCloudHowTo } from "./DesktopWorkspaceSwitcher"; import { PlaceTint } from "./PlaceTint"; import { ViewHistoryButtons } from "./ViewHistoryButtons";
import { useCloudOwner } from "./CloudOwner"; import { OtherPlaceLine } from "./OtherPlaceBots"; import { BotPlaceBadge, BotPlaceMark } from "./BotPlaceMark"; import { isPlacedBot, otherPlaceDispatch, placedLine, rowPlaceMark, useOneListHere, useOtherPlaceBots } from "@/lib/place-rows"; import { openPlacedMenu, PlacedBotMenuHost, PlacedRowActions } from "./PlacedBotMenu"; import { isPlaceId } from "@/lib/place-chat"; import { useOneList } from "./one-list-sidebar"; import { placeFoldIds, PlaceGroups, PlaceListTop, usePlaceList } from "./PlaceGroups"; const NO_SECTIONS: string[] = []; import type { BotHome } from "@/lib/places-together"; import { NewBotItems } from "./LivesOn";
import { SidebarFold } from "./SidebarFold";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { NeedsYouButton, OwnerPickerHost } from "./TeamOwner"; import { SidebarPeople } from "./SidebarPeople"; import { SidebarInboxButton, SidebarInboxRow } from "./SidebarInboxRow"; import { TeamSideSwitch, useTeamSideLists } from "./TeamSideSwitch"; import { SidebarActiveThreads } from "./SidebarActiveThreads"; import { setAttentionPinned, useAttentionPinned } from "./inbox/attention-pinned"; import { useInboxSupport } from "@/state/inbox";
import { TeamContextMenu, TeamMenuItems } from "./SidebarTeamMenu"; import { RemoveEmptyDepartmentsItem } from "./RemoveEmptyDepartmentsItem";
import { MENU_ITEM, MENU_ITEM_SEPARATOR, MENU_SHEET } from "./menu-recipe";
export { TeamMenuItems };
import { SidebarResizeHandle, useSidebarWidth } from "./SidebarResizeHandle";
import { SidebarPinnedArea } from "./SidebarPinnedArea";
import { SIMPLE_DESK_BUTTON, SIMPLE_ROW_FOCUS, SidebarIconsSearch, SidebarSearchPill, sidebarCorner, sidebarTopButton } from "./SidebarSimpleTop"; import { departmentCardTint } from "./SidebarTeamColor";
import { setSidebarView, sortSidebarThreads, useSidebarView } from "@/lib/sidebar-view"; import { SidebarShowStrip, SidebarViewMenu, SidebarViewNotice, useSidebarToggleKey, useSidebarViewing } from "./SidebarViewMenu";
import { SidebarRailSeparator, SimpleRailFooter } from "./SidebarSimpleRail";
import { useShowThreads } from "@/lib/thread-preferences";
import { SidebarUnreadFilterList, SidebarUnreadFilterRow } from "./SidebarUnreadFilter";
import { unreadFilterBots, useBotUnread, useUnreadFilter } from "./unread-notice";
import { attentionHasRunningWork, attentionJump, crossBotAttentionThreads, hasCrossBotRunningWork, runningRoutineRun, SidebarBotActivity, sidebarBotActivityTasks, sidebarBotStatus } from "./SidebarBotActivity";
import { DROP_ZONE, SidebarTileGrid, useTileUnpinDrop } from "./SidebarTiles"; import { TeamMenuActions } from "./InvitePeople";
import { BotContextMenu } from "./SidebarBotMenu";
export { BotContextMenu };
import { AvatarActivityDot, AvatarCornerDot, AvatarWorkingDot, IconsUnreadDot, RowDot, RowInlineRole, RowStatusText, rowSelectedSurface, rowSurface } from "./SidebarRowMarkers";
import { SidebarRecentConversations } from "./SidebarRecentConversations";
import { SidebarAttentionPanel } from "./SidebarAttentionPanel";
import { useLiveMedia } from "@/lib/live-call-media";
import { LiveCallPill, liveBadgeFor } from "./LiveCallPill";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { useAdvancedMode } from "@/lib/interface-mode"; import { useRoomFeed } from "./room-feed/use-room-feed"; import { feedPreview, roomFeedShows } from "@/lib/room-feed";
import { myDefaultBot, useViewerEmail, useWelcomingBot } from "@/lib/default-bot";
import { PinnedBotRoster, PinnedCircleThreadSection } from "./PinnedCircleThreads";
import { archiveBotWithNotice, onArchiveNotice, type ArchiveNotice } from "./bot-archive";
import { ArchivedBotsPanel, botConfirmProps, type BotConfirmKind } from "./ArchivedBotsPanel"; import { MovedBotRows } from "./MoveToTeam"; import { MovedToMyCloudRow } from "./MoveToMyCloud"; import { MovedToPlaceRows } from "./MoveToPlace"; import { RowMoveLine, RowMoveNoteOf } from "./MoveTo";
import { NewRoomPanel, SearchResults } from "./lazy-views";
import { SectionPicker } from "./SidebarSectionPicker";

export { PinnedBotCircle, PinnedCircleThreadPanel, PinnedCircleThreadSection } from "./PinnedCircleThreads";
export { ArchivedBotRow, ArchivedBotsPanel, archivedDeleteAllCopy, botConfirmCopy, type BotConfirmKind } from "./ArchivedBotsPanel";
import { roomDeleteCopy } from "./room-delete-copy"; export { roomDeleteCopy };

/** The centre of macOS's traffic lights (14px tall) with the window's frame off, where the window puts them at 16,16. */
export const MAC_TRAFFIC_LIGHT_CENTER_Y = 23;

const SECTION_LABEL_KEYS: Record<string, LocaleKey> = {
  [PINNED_SECTION_ID]: "sidebar.section.pinned",
  [UNREAD_SECTION_ID]: "sidebar.section.unread",
  [CHANNELS_SECTION_ID]: "sidebar.section.channels",
  [BOT_CHATS_SECTION_ID]: "sidebar.section.botChats",
  [BOTS_SECTION_ID]: "sidebar.section.bots",
};

function sectionLabel(id: string): string {
  const key = SECTION_LABEL_KEYS[id];
  return key ? t(key) : sidebarSectionLabel(id);
}

export interface MenuState { botId: string; x: number; y: number }

export function openBotContextMenu(onMenu: (menu: MenuState) => void, botId: string, event: React.MouseEvent) {
  event.preventDefault();
  onMenu({ botId, x: event.clientX, y: event.clientY });
}

export const GroupListItem = memo(function GroupListItem({ group, viewerEmail, density, compact: oneLine, query = "", onMenu, onOpen }: {
  group: Group;
  viewerEmail?: string | null;
  density: SidebarDensity; compact?: boolean;
  query?: string;
  onMenu: (menu: { groupId: string; x: number; y: number }) => void; /** A default group nobody opened yet (DefaultGroupRow): what a click or New thread does. */ onOpen?: (newThread: boolean) => void;
}) {
  const store = useStoreRef(), { dispatch } = store;
  const bots = useStoreSelector((s) => s.bots, sameDrawnBots), instances = useStoreSelector((s) => s.instances);
  const advanced = useAdvancedMode(), feed = useRoomFeed(group);
  const selected = useStoreSelector((s) => s.activeView === "chat" && s.selectedId === group.id);
  const [threadsOpen, setThreadsOpen] = useSearchDisclosure(`group:${group.id}`, query ?? "", searchMatchesThreads(query ?? "", group.tasks), selected);
  const wasSelected = useRef(selected);
  useEffect(() => {
    if (selected && !wasSelected.current) setThreadsOpen(true);
    wasSelected.current = selected;
  }, [selected]);
  const hasThreadList = !feed && ((group.tasks?.length ?? 1) > 1 || Boolean(query));
  const expanded = !group.dm && threadsOpen && density !== "icons" && hasThreadList;
  const simpleRow = !advanced && density === "comfortable", compact = Boolean(oneLine) && density !== "icons";
  const railTile = !advanced && density === "icons";
  const roomBusy = Boolean(group.busyBotId) || Boolean(group.working);
  const railName = density === "icons" ? [groupDisplayName(group), roomBusy && t("chat.activity.working"), group.unread && t("task.unread")].filter(Boolean).join(" · ") : undefined;
  const members = group.memberIds
    .map((id) => bots.find((b) => b.id === id))
    .filter((b): b is Bot => Boolean(b));
  const last = group.messages.at(-1), preview = group.description || (feed && feedPreview(group)) || groupPreview(group, bots, instances, advanced);
  return (
    <>
    <div className={cn("group relative", railTile && "mx-auto w-[54px]")}>
    <button
      data-sidebar-group-row={group.id}
      aria-current={selected && !expanded ? "page" : undefined}
      onClick={() => (onOpen ? onOpen(false) : openRoomRow(dispatch, group, store.state(), viewerEmail))}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!onOpen) onMenu({ groupId: group.id, x: e.clientX, y: e.clientY });
      }}
      // The ContextMenu key's native event carries no useful coordinates.
      onKeyDown={(e) => {
        if (onOpen || (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10"))) return;
        e.preventDefault();
        const rect = e.currentTarget.getBoundingClientRect();
        onMenu({ groupId: group.id, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      }}
      className={cn(
        "relative flex w-full items-center rounded-md text-start", SIMPLE_ROW_FOCUS,
        density === "icons" ? (railTile ? "h-[54px] justify-center" : "justify-center px-1 py-1.5") : simpleRow
          ? cn("ms-3 w-[calc(100%-0.75rem)] gap-2.5 rounded-xl py-2 pr-2 group-hover:pr-9 group-focus-within:pr-9 max-md:pr-9 touch:pr-9 md:h-[54px] md:py-0", !group.dm && hasThreadList ? "pl-6" : "pl-2") : "ms-3 w-[calc(100%-0.75rem)] gap-2 rounded-xl py-1.5 ps-6 pe-9 touch:pe-11",
        selected && !expanded ? rowSelectedSurface : "hover:bg-ink/[0.06]", compact && "gap-2 rounded-lg py-1 md:h-[34px] max-md:py-1.5",
      )}
      title={railName ?? (advanced ? groupDisplayName(group) : undefined)}
      aria-label={railName}
    >
      <span className={cn("relative flex shrink-0", compact && (simpleRow ? "-m-1.5 scale-[0.67]" : "-m-1 scale-75"))}>
        {group.dm ? <StackedMauses members={members} density={railTile ? "comfortable" : density} large={simpleRow || railTile} /> : <RoomMark density={railTile ? "comfortable" : density} large={simpleRow || railTile} />}
        {density === "icons" && roomBusy && <AvatarWorkingDot large />}
      </span>
      <div className={cn("min-w-0 flex-1", density === "icons" && "hidden")}>
        <div className={cn("flex items-baseline justify-between gap-2", simpleRow && "pr-7")}>
          <span className="truncate text-[14px] font-medium leading-5 text-ink">{groupDisplayName(group)}</span>
          {advanced && selected && last && !expanded && <span className="shrink-0 text-[12px] font-medium leading-4 text-ink-secondary">{formatTime(last.at)}</span>}
          {!simpleRow && (expanded || compact) && group.unread && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label={t("task.unreadMany")} />}
          {simpleRow && !expanded && group.unread && <RowDot />}
        </div>
        {!compact && !expanded && (preview || group.unread) && <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[13px] leading-[18px] text-ink-secondary">{preview}</span>
          {!simpleRow && group.unread && <span className="size-2 shrink-0 rounded-full bg-accent" />}
        </div>}
        {(simpleRow || !expanded) && <RowStatusText unread={group.unread} />}
      </div>
      {density === "icons" && group.unread && <IconsUnreadDot />}
    </button>
    {!group.dm && density !== "icons" && hasThreadList && <button type="button" aria-label={t(expanded ? "task.collapseNamed" : "task.expandNamed", { name: groupDisplayName(group) })} aria-expanded={expanded}
      onClick={() => setThreadsOpen((open) => !open)} className="absolute start-0 top-1/2 flex h-8 w-6 -translate-y-1/2 items-center justify-center rounded-md text-ink-secondary outline-none hover:text-ink touch:h-10 focus-visible:ring-1 focus-visible:ring-accent/60">
      <ChevronRight aria-hidden="true" size={12} className={cn("transition-transform motion-reduce:transition-none", expanded ? "rotate-90" : "rtl:-scale-x-100")} />
    </button>}
    {!group.dm && density !== "icons" && <button type="button" disabled={roomBusy && !feed} aria-label={t("task.newShort")} title={t(roomBusy && !feed ? "task.newBusy" : "task.newShort")}
      onClick={() => { if (onOpen) return onOpen(true); setThreadsOpen(true); dispatch({ type: "newGroupTask", groupId: group.id }); }}
      className="pointer-events-none absolute end-1 top-1/2 flex size-7 touch:size-10 -translate-y-1/2 items-center justify-center rounded-lg text-ink-secondary opacity-0 hover:bg-raised hover:text-ink disabled:opacity-40 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 max-md:pointer-events-auto max-md:opacity-70 touch:pointer-events-auto touch:opacity-70 touch:disabled:opacity-40"><Plus size={16} /></button>}
    </div>
    {expanded && <GroupThreadList group={group} selected={selected} query={groupDisplayName(group).toLowerCase().includes(query.toLowerCase()) ? "" : query} />}
    </>
  );
});

function RoomContextMenu({
  menu,
  onClose,
  onMoveToSection,
  onDelete,
}: {
  menu: { groupId: string; x: number; y: number } | null;
  onClose: () => void;
  onMoveToSection: (groupId: string) => void;
  onDelete: (groupId: string) => void;
}) {
  const motion = useHeldMenuMotion(menu);
  const shown = motion.value;
  const dispatch = useStoreDispatch(), store = useStoreRef();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const group = useStoreSelector((s) => shown ? s.groups.find((g) => g.id === shown.groupId) : undefined);
  const [renaming, setRenaming] = useState(false);
  const [describing, setDescribing] = useState(false);
  const [draft, setDraft] = useState(group?.name ?? "");
  const [descriptionDraft, setDescriptionDraft] = useState(group?.description ?? "");

  useEffect(() => {
    if (!menu) return;
    const named = store.state().groups.find((g) => g.id === menu.groupId);
    setDraft(named?.name ?? ""); setDescriptionDraft(named?.description ?? "");
    setRenaming(false);
    setDescribing(false);
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-room-menu]")) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [menu, onClose]);

  if (!motion.shown || !group || !shown) return null;
  const isBotChat = Boolean(group.dm);
  const saveRename = () => {
    const name = nextRename(groupDisplayName(group), draft);
    if (name) dispatch({ type: "patchGroup", groupId: group.id, patch: { name } });
    onClose();
  };
  const saveDescription = () => {
    const trimmed = descriptionDraft.trim();
    if (trimmed !== (group.description ?? "")) {
      dispatch({ type: "patchGroup", groupId: group.id, patch: { description: trimmed } });
    }
    onClose();
  };
  const top = Math.min(shown.y, window.innerHeight - 204);
  const left = Math.min(shown.x, window.innerWidth - 240);
  return createPortal(
    <div
      data-room-menu
      data-sidebar
      role="menu"
      aria-label={t("sidebar.bot.actions", { name: groupDisplayName(group) })}
      onKeyDown={navigateThreadMenu}
      style={{ top, left }}
      className={cn("fixed z-40 w-[228px] overflow-hidden", MENU_SHEET, motion.className)} {...motion.exitProps}
    >
      {!remoteClient && describing ? (
        <div className="flex items-center gap-1 px-2 py-1">
          <input
            autoFocus
            value={descriptionDraft}
            maxLength={120}
            placeholder={t("sidebar.room.descriptionPlaceholder")}
            aria-label={t("sidebar.room.descriptionAria", { name: groupDisplayName(group) })}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDescriptionDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                saveDescription();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              }
            }}
            className="min-w-0 flex-1 rounded-lg bg-raised px-2 py-1.5 text-[14px] text-ink focus:outline-none focus:ring-1 focus:ring-accent"
          />
          <button
            type="button"
            onClick={saveDescription}
            aria-label={t("sidebar.room.saveDescription")}
            title={t("common.save")}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <Check size={15} />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.cancel")}
            title={t("common.cancel")}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      ) : !remoteClient && (renaming ? (
        <div className="flex items-center gap-1 px-2 py-1">
          <input
            autoFocus
            value={draft}
            maxLength={100}
            aria-label={t("sidebar.room.renameAria", { name: groupDisplayName(group) })}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                saveRename();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              }
            }}
            className="min-w-0 flex-1 rounded-lg bg-raised px-2 py-1.5 text-[14px] text-ink focus:outline-none focus:ring-1 focus:ring-accent"
          />
          <button
            type="button"
            onClick={saveRename}
            aria-label={isBotChat ? t("sidebar.room.saveChatName") : t("sidebar.room.saveChannelName")}
            title={t("common.save")}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <Check size={15} />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={isBotChat ? t("sidebar.room.cancelChatRename") : t("sidebar.room.cancelChannelRename")}
            title={t("common.cancel")}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      ) : (
        <button
          role="menuitem"
          onClick={() => {
            setDraft(groupDisplayName(group));
            setRenaming(true);
          }}
          className={cn(MENU_ITEM, "text-ink hover:bg-menu-hover")}
        >
          <Pencil size={16} className="text-ink-secondary" />
          {isBotChat ? t("sidebar.room.renameChat") : t("sidebar.room.renameChannel")}
        </button>
      ))}
      {!remoteClient && !renaming && !isBotChat && (
        <button
          role="menuitem"
          onClick={() => {
            setDescriptionDraft(group.description ?? "");
            setDescribing(true);
          }}
          className={cn(MENU_ITEM, "text-ink hover:bg-menu-hover")}
        >
          <TextQuote size={16} className="text-ink-secondary" />
          {t("sidebar.room.setDescription")}
        </button>
      )}
      {!remoteClient && !isBotChat && (
        <button
          role="menuitem"
          onClick={() => {
            onClose();
            onMoveToSection(group.id);
          }}
          className={cn(MENU_ITEM, "text-ink hover:bg-menu-hover")}
        >
          <FolderPlus size={16} className="text-ink-secondary" />
          {t("sidebar.section.moveToContext")}
        </button>
      )}
      <button
        role="menuitem"
        onClick={() => {
          void copyText(group.threadId);
          onClose();
        }}
        className={cn(MENU_ITEM, "text-ink hover:bg-menu-hover")}
      >
        <ClipboardCopy size={16} className="text-ink-secondary" />
        {t("sidebar.copyConversationId")}
      </button>
      {!remoteClient && <button
        role="menuitem"
        onClick={() => {
          onClose();
          onDelete(group.id);
        }}
        className={cn(MENU_ITEM, "text-danger hover:bg-menu-hover")}
      >
        <Trash2 size={16} />
        {isBotChat ? t("sidebar.room.deleteChat") : t("sidebar.room.deleteChannel")}
      </button>}
    </div>,
    document.body,
  );
}

/** A confirmation may span live fleet updates; never authorize from its snapshot. */
export function currentArchivableBot(bots: readonly Bot[], id: string): Bot | undefined {
  const active = bots.filter((candidate) => !candidate.hidden);
  if (active.length <= 1) return undefined;
  return active.find((candidate) => candidate.id === id && !candidate.chiefOfStaff && !candidate.defaultBot);
}

const NO_FOLDERS: BotProject[] = [];

export function BotThreadList({ bot, selected, drafting, query, pendingQueued, routineRuns, transcriptGeneration, reveal, preserveFolder, locale, dispatch, instances, activityLabel, hidden = false }: BotRowProps & {
  activityLabel?: string;
  hidden?: boolean;
}) {
  const now = useRelativeNow(), threadSort = useSidebarView().threads;
  const tasks = (bot.tasks ?? [{ threadId: bot.threadId, title: t("task.newShort"), createdAt: 0 }])
    .filter((task) => !task.routineRunId)
    .map((task) => ({ ...task, queued: Boolean(pendingQueued[task.threadId]?.length) }));
  const projects = bot.projects ?? NO_FOLDERS;
  const isCollapsed = useSidebarCollapsedFolders(bot.id), toggleFolder = (id: string) => setSidebarFolderCollapsed(bot.id, id, !isCollapsed(id));
  const [editingProject, setEditingProject] = useState<string | null>(null);
  const [folderMenu, setFolderMenu] = useState<{ projectId: string; left: number; top: number } | null>(null);
  const [markingRead, setMarkingRead] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [readStatus, setReadStatus] = useState("");
  const [reordering, setReordering] = useState(false);
  const [reorderError, setReorderError] = useState<string | null>(null);
  const [reorderStatus, setReorderStatus] = useState("");
  const [folderDrop, setFolderDrop] = useState<{ id: string; place: "before" | "after" } | null>(null);
  const draggingFolder = useRef<string | null>(null);
  const [showAll, setShowAll] = useSidebarShowAllThreads(bot.id);
  const [permissionRefresh, setPermissionRefresh] = useState<{ threadId: string; kind: "local-auto" } | null>(null);
  const currentProjectId = bot.threadId === bot.mainThreadId ? undefined : tasks.find((task) => task.threadId === bot.threadId)?.projectId;
  useOpenCurrentFolder(bot.id, selected ? bot.threadId : null, currentProjectId, reveal, preserveFolder);
  useSnoozeExpiry(tasks);
  const bulk = useBulkSelect();
  const { own: ownTasks, helpers } = bulk.active ? { own: tasks, helpers: [] } : partitionHelperThreads(tasks, bot.threadId, query, projects, bot.mainThreadId);
  const aside = archivedAside(ownTasks, bot.threadId, bot.mainThreadId, query, bulk.active), listedTasks = ownTasks.filter((task) => !aside.away(task)), visibleTasks = sortSidebarThreads(visibleSidebarThreads(listedTasks, bot.threadId, query, projects, showAll || bulk.active, routineRuns, bot.mainThreadId, 6, threadSort), threadSort), mainTask = visibleTasks.find((task) => task.threadId === bot.mainThreadId);
  const visibleProjectIndex = (projectId: string) => visibleTasks.findIndex((task) => task !== mainTask && task.projectId === projectId);
  const folderRank = (projectId: string) => {
    const index = visibleProjectIndex(projectId);
    return index < 0 ? Number.POSITIVE_INFINITY : index;
  };
  const orderedProjects = query ? projects : [...projects].sort((a, b) => folderRank(a.id) - folderRank(b.id) || projects.indexOf(a) - projects.indexOf(b));
  useRevealedThreadRow(reveal, selected ? bot.threadId : null);
  const latest = useRef(bot); latest.current = bot;
  const botId = bot.id;
  const actions = useMemo(() => ({
    onSelect: (task: { threadId: string }) => openTaskRow(dispatch, latest.current, task.threadId),
    ...threadRowActions(botId, dispatch),
    onRefreshPermissions: (task: { threadId: string }) => {
      const current = latest.current;
      const mode = approvalModeFor(current);
      const threadMode = approvalModeFor(currentTaskBot(current, task.threadId));
      if (mode === "auto" && current.computer === "local" && threadMode !== "auto") {
        setPermissionRefresh({ threadId: task.threadId, kind: "local-auto" });
        return;
      }
      dispatch({ type: "refreshTaskPermissions", botId, threadId: task.threadId });
    },
  }), [botId, dispatch]);
  const threadDrag = useSidebarThreadDrag({ tasks, folderIds: projects.map((project) => project.id), onMove: actions.onMove });
  const renderThread = (task: (typeof tasks)[number]) => {
    const thread = currentTaskBot(bot, task.threadId);
    return <SidebarConversationRow key={task.threadId} bot={bot} instances={instances} generation={transcriptGeneration?.[task.threadId] ?? 0} task={{ ...task, busy: thread.busy, activity: thread.activity, waitingForTeammates: thread.waitingForTeammates }} ownerId={bot.id} current={selected && !drafting && task.threadId === bot.threadId} main={task.threadId === bot.mainThreadId} folders={projects}
      activityLabel={task.threadId === bot.threadId ? activityLabel : undefined} now={stampClock(threadRecency(task), now)} locale={locale} {...actions} onOpenBeside={task.threadId === bot.switchingTo || (selected && !drafting && task.threadId === bot.threadId) ? undefined : actions.onOpenBeside}
      selectMode={bulk.active} checked={selection.has(task.threadId)} onToggleSelect={bulk.toggle} draggable={!bulk.active && projects.length > 0 && task.threadId !== bot.mainThreadId} />;
  };
  const ungroupedTasks = listedTasks.filter((task) => task.threadId === bot.mainThreadId || !projects.some((project) => project.id === task.projectId));
  const ungrouped = visibleSidebarThreads(ungroupedTasks, bot.threadId, query, [], showAll || bulk.active, routineRuns, bot.mainThreadId, ungroupedTasks.length > 10 ? 10 : 5, threadSort)
    .filter((task) => task !== mainTask);
  const shownRows = [...(mainTask ? [mainTask] : []), ...orderedProjects.filter((project) => query || bulk.active || !isCollapsed(project.id)).flatMap((project) => visibleTasks.filter((task) => task !== mainTask && task.projectId === project.id)), ...ungrouped]
    .map((task) => { const thread = currentTaskBot(bot, task.threadId); return { ...task, busy: thread.busy, activity: thread.activity }; });
  const selection = bulk.forRows(shownRows);
  const projectToEdit = projects.find((project) => project.id === editingProject);
  const projectIds = projects.map((project) => project.id);
  const saveOrder = (ids: string[], onSaved?: () => void) => {
    if (reordering || ids.every((id, index) => id === projectIds[index])) return;
    setReordering(true); setReorderError(null); setReorderStatus(t("folder.reordering"));
    dispatch({ type: "reorderProjects", botId: bot.id, projectIds: ids,
      onSaved: () => { setReordering(false); setReorderStatus(t("folder.reordered")); onSaved?.(); },
      onError: (message) => { setReordering(false); setReorderStatus(""); setReorderError(message); } });
  };
  const resetFolderDrag = () => { draggingFolder.current = null; setFolderDrop(null); };
  const readFolder = async (projectId: string, onSaved: () => void) => {
    if (markingRead) return;
    setMarkingRead(true); setReadError(null); setReadStatus(t("folder.markingRead"));
    try {
      await markFolderRead(bot, projectId, api, (updated) => dispatch({ type: "botPatched", bot: updated }));
      setReadStatus(t("folder.markedRead"));
      onSaved();
    } catch (error) {
      setReadError(error instanceof Error ? error.message : String(error));
      setReadStatus("");
    } finally { setMarkingRead(false); }
  };
  return (
    <div hidden={hidden} className="mb-2 space-y-0.5" role="group" aria-label={t("task.namedList", { name: bot.name })} {...threadDrag.zone}
      onDragOver={(event) => { if (event.dataTransfer.types.includes(FOLDER_DRAG_TYPE)) event.stopPropagation(); else threadDrag.over(event); }}
      onDrop={(event) => { if (event.dataTransfer.types.includes(FOLDER_DRAG_TYPE)) { event.preventDefault(); event.stopPropagation(); resetFolderDrag(); } else threadDrag.drop(event); }}>
      {!hidden && <>
      {bulk.active && <BulkSelectFilters rows={shownRows} selected={selection} now={now} onChange={bulk.setSelected} onDone={bulk.finish} />}{mainTask && renderThread(mainTask)}
      {orderedProjects.map((project) => {
        const index = projects.indexOf(project);
        const projectTasks = tasks.filter((task) => task.projectId === project.id && task.threadId !== bot.mainThreadId);
        const visible = visibleTasks.filter((task) => task !== mainTask && task.projectId === project.id), listedProjectTasks = projectTasks.filter((task) => !aside.away(task));
        if (query && visible.length === 0 && !project.name.toLowerCase().includes(query.toLowerCase())) return null;
        const open = Boolean(query) || bulk.active || !isCollapsed(project.id), pinned = visible.filter((task) => task.pinned === true);
        const waiting = projectTasks.some((task) => task.activity === "waiting-on-you");
        const working = projectTasks.some((task) => task.busy);
        return <div key={project.id} data-sidebar-project={project.id}>
          <div data-sidebar-folder-row={project.id} draggable={!reordering}
            onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); setFolderMenu({ projectId: project.id, left: event.clientX, top: event.clientY }); }}
            onDragStart={(event) => {
              event.stopPropagation();
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData(FOLDER_DRAG_TYPE, JSON.stringify({ botId: bot.id, projectId: project.id }));
              draggingFolder.current = project.id;
            }}
            onDragEnd={(event) => { event.stopPropagation(); resetFolderDrag(); }}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes(FOLDER_DRAG_TYPE)) return;
              event.stopPropagation();
              if (!draggingFolder.current || reordering) { event.dataTransfer.dropEffect = "none"; return; }
              event.preventDefault(); event.dataTransfer.dropEffect = "move";
              const rect = event.currentTarget.getBoundingClientRect();
              setFolderDrop({ id: project.id, place: event.clientY < rect.top + rect.height / 2 ? "before" : "after" });
            }}
            onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFolderDrop(null); }}
            onDrop={(event) => {
              if (!event.dataTransfer.types.includes(FOLDER_DRAG_TYPE)) return;
              event.preventDefault(); event.stopPropagation();
              const from = draggedFolder(event.dataTransfer.getData(FOLDER_DRAG_TYPE), bot.id, projectIds);
              const rect = event.currentTarget.getBoundingClientRect();
              if (from) saveOrder(placeFolder(projectIds, from, project.id, event.clientY < rect.top + rect.height / 2 ? "before" : "after"));
              resetFolderDrag();
            }}
            className={cn("group/folder flex items-center gap-0.5 rounded-md pl-0.5 text-ink-secondary hover:bg-raised/30", threadDrag.into(project.id) && botRowDropClass("group", false),
              folderDrop?.id === project.id && draggingFolder.current !== project.id && (folderDrop.place === "before" ? "shadow-[0_-2px_var(--color-accent)]" : "shadow-[0_2px_var(--color-accent)]"))}>
            <button type="button" aria-expanded={open} onClick={() => toggleFolder(project.id)} className="flex size-6 shrink-0 items-center justify-center rounded opacity-0 group-hover/folder:opacity-100 focus-visible:opacity-100 touch:opacity-100 outline-none hover:text-ink focus-visible:ring-1 focus-visible:ring-accent/60" aria-label={t(open ? "task.collapseNamed" : "task.expandNamed", { name: project.name })}>
              <ChevronRight aria-hidden="true" size={11} className={cn("shrink-0 transition-transform", open && "rotate-90")} />
            </button>
            <button type="button" aria-label={t("folder.iconNamed", { name: project.name })} title={t("folder.iconNamed", { name: project.name })} onClick={() => setEditingProject(project.id)} className="flex size-6 shrink-0 items-center justify-center rounded hover:bg-raised"><FolderIcon emoji={project.emoji} size={14} /></button>
            <button type="button" data-sidebar-folder-label={project.id} draggable={!reordering} aria-expanded={open} onClick={() => toggleFolder(project.id)} className="flex min-h-8 min-w-0 flex-1 cursor-grab select-none items-center gap-1.5 py-1 text-start text-[13px] font-normal active:cursor-grabbing" title={project.name}>
              <span className="truncate">{project.name}</span>
              <span className="shrink-0 text-[12px] font-normal opacity-50">{listedProjectTasks.length}</span>
              {!open && (waiting ? <span className="text-[12px] text-warning">{t("task.waiting")}</span> : working ? <Loader2 size={10} className="shrink-0 animate-spin text-success" /> : projectTasks.some((task) => !isArchived(task) && task.unread) ? <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label={t("task.unreadMany")} /> : null)}
            </button>
            <button type="button" title={t("task.newIn", { name: project.name })} aria-label={t("task.newIn", { name: project.name })} onClick={() => dispatch({ type: "newTask", botId: bot.id, projectId: project.id })}
              className="flex size-6 touch:size-10 shrink-0 items-center justify-center rounded opacity-0 hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover/folder:opacity-100 group-has-[:focus-visible]/folder:opacity-100 touch:opacity-100"><Plus size={12} /></button>
            <FolderActions project={project} canMoveUp={index > 0} canMoveDown={index < projects.length - 1} canMarkRead={folderUnreadThreadIds(bot, project.id).length > 0} saving={reordering || markingRead}
              menu={folderMenu?.projectId === project.id ? folderMenu : null} onMenuChange={(menu) => setFolderMenu(menu ? { ...menu, projectId: project.id } : null)}
              onEdit={() => setEditingProject(project.id)} onMove={(direction, onSaved) => saveOrder(moveFolder(projectIds, project.id, direction), onSaved)}
              onMarkRead={(onSaved) => { void readFolder(project.id, onSaved); }} />
          </div>
          <div role="group" aria-label={t("task.namedList", { name: project.name })}>
            {pinned.map(renderThread)}
            <SidebarFold open={open} className="">
              {visible.filter(task => !task.pinned).map(renderThread)}
              {projectTasks.length === 0 && <p className="px-2.5 py-1 text-[12px] leading-4 text-ink-tertiary">{t("task.empty")}</p>}
              {!query && !bulk.active && visible.length < listedProjectTasks.length && <button type="button" data-sidebar-folder-show-all={project.id} onClick={() => setShowAll(true)}
                className="inline-flex h-7 items-center pl-6 text-[13px] font-medium leading-4 text-ink-secondary hover:text-ink">{t("folder.showAll")}</button>}
            </SidebarFold>
          </div>
        </div>;
      })}
      {reorderError && <p role="alert" className="px-2.5 py-1 text-[12px] text-danger">{reorderError}</p>}
      <span role="status" className="sr-only">{reorderStatus}</span>
      {readError && <p role="alert" className="px-2.5 py-1 text-[12px] text-danger">{readError}</p>}
      <span role="status" className="sr-only">{readStatus}</span>
      <UngroupedThreadList key={String(showAll)} botId={bot.id} tasks={ungrouped} activeId={selected && !drafting ? bot.threadId : undefined} heading={projects.length > 0} expanded={showAll || bulk.active || Boolean(query.trim())} renderThread={renderThread} />{threadDrag.slot}
      <HelperThreadGroup tasks={orderedThreadList(helpers)} renderThread={renderThread} /><ArchivedThreadGroup tasks={aside.archived} renderThread={renderThread} />
      <ThreadListFooter bulk={bulk} rows={shownRows} selected={selection} total={listedTasks.length} canShowAll={!query && !showAll && listedTasks.length > visibleTasks.length} canSelect={tasks.length > 1}
        onShowAll={() => setShowAll(true)} onShowFewer={showAll && !query && !bulk.active && visibleSidebarThreads(listedTasks, bot.threadId, query, projects, false, routineRuns, bot.mainThreadId, 6, threadSort).length < listedTasks.length ? () => setShowAll(false) : undefined} freshConversation onDelete={(threadIds) => deleteThreadsInBulk({ botId: bot.id }, threadIds, dispatch)}
        onRetitle={(threadIds) => retitleThreadsInBulk(bot.id, threadIds)} onArchive={(threadIds) => threadIds.forEach((threadId) => dispatch({ type: "updateTask", botId: bot.id, threadId, patch: { archivedAt: Date.now() } }))} />
      <LocalComputerAutoWarning
        open={permissionRefresh?.kind === "local-auto"}
        onCancel={() => setPermissionRefresh(null)}
        onConfirm={() => {
          const threadId = permissionRefresh?.threadId;
          setPermissionRefresh(null);
          if (threadId) dispatch({ type: "refreshTaskPermissions", botId: bot.id, threadId, acknowledgeLocalAuto: true });
        }}
      />
      {projectToEdit && <BotProjectDialog bot={bot} project={projectToEdit} onClose={() => setEditingProject(null)} />}
      </>}
    </div>
  );
}

export interface BotRowProps {
  bot: Bot;
  selected: boolean; drafting?: boolean; preserveFolder?: boolean;
  deleting: boolean;
  mascotMotion: AppState["mascotMotion"];
  reveal: AppState["revealThread"];
  pendingQueued: AppState["pendingQueued"]; routineRuns?: AppState["routineRuns"]; transcriptGeneration?: AppState["transcriptGeneration"];
  instances: InstanceInfo[];
  liveCall: AppState["liveCall"];
  locale: string;
  /** Paused by the person, by itself or with its department: it takes no new work. */ held?: boolean;
  density: SidebarDensity;
  query: string;
  dispatch: Dispatch<Action>;
  onMenu: (menu: MenuState) => void;
  renameRequest?: number; compact?: boolean;
  botDrag?: BotRowDrag;
  botDrop?: BotDropPlace | null;
  botDragging?: boolean; /** With the one list on: this page's place, for each row's device mark (place-rows.ts). */ placeHere?: BotHome | null;
}

export function botRowProps<State extends Pick<AppState, "activeView" | "selectedId" | "revealThread" | "deletingBots" | "mascotMotion" | "pendingQueued" | "routineRuns" | "instances" | "liveCall" | "config" | "newChat"> & Partial<Pick<AppState, "transcriptGeneration" | "preserveFolderFor">>>(
  state: State,
  dispatch: Dispatch<Action>,
  bot: Bot,
  layout: Pick<BotRowProps, "density" | "compact" | "query" | "onMenu" | "renameRequest" | "botDrag" | "botDrop" | "botDragging" | "placeHere">,
): BotRowProps {
  const selected = state.activeView === "chat" && state.selectedId === bot.id;
  const reveal = state.revealThread;
  return {
    ...layout,
    bot,
    selected, drafting: state.newChat?.botId === bot.id, preserveFolder: !!state.preserveFolderFor && state.preserveFolderFor === (bot.switchingTo ?? bot.threadId),
    deleting: state.deletingBots[bot.id] === true,
    mascotMotion: selected && state.mascotMotion?.botId === bot.id ? state.mascotMotion : null,
    reveal: reveal && (bot.threadId === reveal.threadId || bot.tasks?.some((task) => task.threadId === reveal.threadId)) ? reveal : null,
    pendingQueued: botPendingQueued(bot, state.pendingQueued), routineRuns: botRoutineRuns(bot, state.routineRuns), transcriptGeneration: state.transcriptGeneration,
    instances: state.instances,
    liveCall: state.liveCall,
    locale: activeLocale(),
    held: isBotHeld(state.config, bot.id),
    dispatch,
  };
}

export function useVisibleMessages(bot: Bot): Message[] {
  const { messages, activeLeafId } = bot;
  return useMemo(() => visibleMessages({ messages, activeLeafId }), [messages, activeLeafId]);
}

export const BotListItem = memo(function BotListItem(props: BotRowProps) {
  const advanced = useAdvancedMode();
  const { bot, selected, deleting, mascotMotion, reveal, pendingQueued, instances, liveCall, density, query, dispatch, onMenu, renameRequest, botDrag: drag, botDrop: drop, botDragging: dragging } = props;
  const showThreads = useShowThreads();
  const liveMedia = useLiveMedia();
  const remoteClient = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true, placed = isPlacedBot(bot);
  const [renaming, setRenaming] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [threadsOpen, setThreadsOpen] = useSearchDisclosure(`bot:${bot.id}`, showThreads ? query : "", searchMatchesThreads(query, bot.tasks, bot.projects));
  useEffect(() => { if (reveal && showThreads) setThreadsOpen(true); }, [reveal, showThreads]);
  const hasThreadList = !placed && ((bot.tasks?.filter((task) => !task.routineRunId).length ?? 1) > 1 || (bot.projects?.length ?? 0) > 0 || Boolean(query));
  const iconOnly = density === "icons", compact = Boolean(props.compact) && !iconOnly;
  const expanded = showThreads && !iconOnly && threadsOpen && hasThreadList;
  useEffect(() => { if (iconOnly) setRenaming(false); }, [iconOnly]);
  const simpleRow = !advanced && !showThreads && density === "comfortable", fillOnLabel = useFillOnLabel(bot, props.drafting) && simpleRow, rowSelected = selected && !fillOnLabel;
  const simpleList = !advanced && !iconOnly;
  const railTile = iconOnly && !advanced;
  const avatarSize = iconOnly ? (railTile ? 36 : 44) : compact ? (simpleRow ? 18 : 24) : showThreads ? 32 : simpleRow ? 36 : 44;
  const tooltip = simpleList ? botTooltip(bot, instances) : undefined;
  const visible = useVisibleMessages(bot);
  const last = lastNonReceipt(visible);
  const title = bot.title.trim();
  const details = [props.held ? t("pause.badge") : "", title, bot.chiefOfStaff ? t("sidebar.bot.chiefOfStaff") : ""].filter(Boolean);
  const rowClass = cn(
    "flex w-full items-center rounded-xl text-start transition-colors duration-150", SIMPLE_ROW_FOCUS,
    iconOnly
      ? railTile ? "h-[54px] justify-center" : "justify-center px-1 py-1.5"
      : simpleRow ? "ms-3 w-[calc(100%-0.75rem)] gap-2 rounded-xl p-2 md:h-[54px] md:py-0"
        : cn("ms-3 w-[calc(100%-0.75rem)]", showThreads ? "gap-2 py-2 ps-6 pe-9 md:min-h-[54px] md:group-hover:pe-[5.75rem] md:group-has-[:focus-visible]:pe-[5.75rem] md:touch:pe-[7.75rem] max-md:pe-11" : "gap-3 py-2 ps-2.5 pe-9"),
    !iconOnly && "max-md:rounded-2xl max-md:py-2.5",
    rowSelected ? rowSelectedSurface : "hover:bg-ink/[0.06]",
    simpleRow && rowSurface(rowSelected), compact && "gap-2 rounded-lg py-1 md:h-[34px] md:min-h-0 max-md:py-1.5",
  );
  const { waiting, working, failed, teammateWait, queued } = sidebarBotStatus(bot, pendingQueued, visible);
  const { unread, noticing } = useBotUnread(bot); const beat = useMotionBeat(mascotMotion?.kind, mascotMotion?.nonce ?? 0);
  const onLiveCall = liveBadgeFor(bot.id, liveMedia, liveCall), placeMark = rowPlaceMark(bot, working, props.placeHere);
  const dot = waiting ? "waiting" : failed ? "failed" : unread ? "unread" : null;
  const said = [waiting ? t("sidebar.preview.waiting") : working ? t("chat.activity.working") : failed ? t("sidebar.preview.failed") : teammateWait ? t("sidebar.preview.waitingOnTeammate") : queued ? t("task.queued") : "", unread ? t("task.unread") : ""];
  const summary = placed ? placedLine(bot, advanced) : simpleRow ? shortPreview(lastLine(bot, visible, instances, advanced)) : lastLine(bot, visible, instances, advanced);
  const body = (
    <>
      <span className={cn("relative flex shrink-0", simpleRow && "-m-[3px]")} title={iconOnly || simpleList ? undefined : [bot.name, ...details].join(" · ")}>
        <BotAvatar
          bot={bot}
          state={stateForBot({ ...bot, messages: visible })}
          size={simpleRow ? avatarSize + 6 : avatarSize}
          motion={(beat && mascotMotion?.kind) || "none"}
          motionKey={mascotMotion?.nonce ?? 0}
          animated={beat || working || noticing}
        />
        {/* Bottom-left, clear of the status dots on the right and of the row's hover actions. */}
        {(iconOnly || (!simpleList && !compact)) && <BotModelBadge bot={bot} instances={instances} avatarSize={avatarSize} />}{iconOnly && placed && <BotPlaceBadge mark={placeMark} />}
        {simpleRow && <AvatarActivityDot activity={working ? "working" : failed ? "failed" : teammateWait ? "teammate" : queued && !waiting ? "queued" : null} />}
        {!simpleRow && working && <AvatarWorkingDot large={iconOnly} />}
        {!simpleRow && waiting && <span data-testid="waiting-dot" role="status" aria-label={t("sidebar.preview.waiting")} title={t("sidebar.preview.waiting")}
          className={cn("absolute -right-0.5 -bottom-0.5 flex origin-center items-center justify-center text-warning font-semibold leading-none animate-waiting-pulse motion-reduce:animate-none", iconOnly ? "size-5 text-[15px]" : "size-4 text-[13px]")}><span aria-hidden="true">!</span></span>}
        {!simpleRow && <AvatarCornerDot activity={failed ? "failed" : teammateWait ? "teammate" : queued && !waiting && !working ? "queued" : null} large={iconOnly} />}
        {bot.chiefOfStaff && (iconOnly || simpleRow) && (
          <span className="absolute -left-1 -top-1 flex rounded-full bg-raised p-[3px]">
            <Crown size={11} strokeWidth={2.25} className="shrink-0 text-accent" role="img" aria-label={t("sidebar.bot.chiefOfStaff")} data-testid="chief-crown">
              <title>{t("sidebar.bot.chiefOfStaff")}</title>
            </Crown>
          </span>
        )}
        {onLiveCall && iconOnly && (
          <span className="absolute -right-1 -top-1 flex rounded-full bg-panel p-0.5">
            <Phone className="size-3 shrink-0 text-success" role="img" aria-label={t("call.live.badge")} data-testid="live-call-badge">
              <title>{t("call.live.badge")}</title>
            </Phone>
          </span>
        )}
      </span>
      <div className={cn("min-w-0 flex-1", iconOnly && "hidden")}>
        <div className={cn("flex items-baseline justify-between gap-2", simpleRow && "pe-7 group-hover:pe-[3.25rem] group-has-[:focus-visible]:pe-[3.25rem] touch:pe-[3.25rem] max-md:touch:pe-10")}>
          <span className={cn("flex min-w-0 grow items-center gap-1.5 truncate text-ink", "text-[14px] font-medium leading-5")}>
            {!simpleList && bot.pinned && <Pin size={12} className="shrink-0 text-ink-secondary" />}
            {placed ? <span className="truncate" title={tooltip}>{bot.name}</span> : <RenameTitle
              key={iconOnly ? "icons" : "expanded"}
              value={bot.name}
              editRequest={renameRequest}
              title={tooltip}
              onCommit={(name) => {
                if (remoteClient) {
                  void api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
                    .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
                    .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
                } else {
                  dispatch({ type: "updateBot", botId: bot.id, patch: { name } });
                }
              }}
              onEditingChange={setRenaming}
              className="truncate"
              inputClassName={cn("w-full rounded bg-inset px-1 py-0.5", "text-[14px] font-medium")}
            />}
            {simpleList && bot.pinned && !renaming && <span className="flex shrink-0 max-md:hidden"><Pin size={12} aria-hidden="true" className="rotate-45 text-ink-tertiary" /><span className="sr-only">{t("sidebar.section.pinned")}</span></span>}
            {!simpleList && bot.chiefOfStaff && !renaming && (
              <Crown size={13} strokeWidth={2.25} className="shrink-0 text-accent" role="img" aria-label={t("sidebar.bot.chiefOfStaff")} data-testid="chief-crown">
                <title>{t("sidebar.bot.chiefOfStaff")}</title>
              </Crown>
            )}
            {onLiveCall && !iconOnly && !renaming && (
              <Phone className="size-3 shrink-0 text-success" role="img" aria-label={t("call.live.badge")} data-testid="live-call-badge">
                <title>{t("call.live.badge")}</title>
              </Phone>
            )}
            {simpleRow && working && !renaming && <Loader2 size={13} aria-hidden="true" data-sidebar-working-spinner className="shrink-0 animate-spin text-success motion-reduce:animate-none" />}
            {!renaming && <BotPlaceMark mark={placeMark} />}{simpleRow && !renaming && title && <RowInlineRole role={title} />}{!simpleList && title && !renaming && <SidebarBotRole role={title} />}
          </span>
          {last && !renaming && !expanded && (
            <span className={cn(
              "shrink-0 text-[12px] tabular-nums text-ink-secondary transition-opacity",
              // Phones show the time on every row; elsewhere only the selected row, until its actions appear.
              selected && !simpleList ? "group-hover:opacity-0 group-has-[:focus-visible]:opacity-0 touch:opacity-0 max-md:touch:opacity-100" : "hidden max-md:inline",
            )}>
              {formatTime(last.at)}
            </span>
          )}
          {(expanded || (compact && !simpleRow)) && unread && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label={t("task.unreadMany")} />}
          {simpleRow && dot && <RowDot state={dot} />}
        </div>
        {((!expanded && !compact) || deleting) && <div className={cn("flex items-center justify-between gap-2", simpleList && !deleting && "md:pe-7 md:group-hover:pe-[3.25rem] md:group-has-[:focus-visible]:pe-[3.25rem] md:touch:pe-[3.25rem]")}>
          {deleting ? (
            <span role="status" className="flex min-w-0 items-center gap-1.5 truncate text-[13px] leading-[18px] text-ink-secondary">
              <Loader2 size={12} className="shrink-0 animate-spin" />
              {t("sidebar.bot.deletingRow")}
            </span>
          ) : simpleRow ? (
            <RowMoveLine bot={bot}><span dir="auto" className="min-w-0 truncate text-[13px] leading-[18px] text-ink-secondary">{summary}</span></RowMoveLine>
          ) : (
            <span className={cn("flex min-w-0 items-center gap-1.5 truncate text-[13px] leading-[18px]", waiting ? "font-semibold text-warning" : "text-ink-secondary")}>
              <RowMoveLine bot={bot}>{working ? (
                <SidebarWorkingStep bot={bot} last={last} subagentMessages={workingThreadId(bot) === bot.threadId ? visible : []} />
              ) : (
                <span dir="auto" className="min-w-0 truncate">{waiting ? waitingPreview(visible) : teammateWait ? t("sidebar.preview.waitingOnTeammate") : queued && !failed ? t("task.queued") : failed ? lastLine(bot, visible, instances, advanced) : placed ? placedLine(bot, advanced) : botPreview(bot, visible, instances, advanced)}</span>
              )}</RowMoveLine>
            </span>
          )}
          {simpleRow && <BotEngineMark bot={bot} instances={instances} className="ms-auto md:hidden md:group-hover:flex md:group-has-[:focus-visible]:flex md:touch:flex" />}
          {!simpleRow && unread && <span className="size-2 shrink-0 rounded-full bg-accent" aria-label={t("task.unreadMany")} />}
        </div>}
        {simpleRow && <RowStatusText waiting={waiting} working={working} failed={failed} unread={unread} />}
      </div>
    </>
  );
  const onContextMenu = (event: React.MouseEvent) => {
    openBotContextMenu(onMenu, bot.id, event);
  };
  const onSelect = (event: React.MouseEvent) => {
    if (renaming) return;
    const insideRenameInput = event.target instanceof HTMLInputElement;
    if (botListItemPointerIntent(event.type, insideRenameInput) === "select") {
      openBotRow(dispatch, bot, showThreads, selected);
    }
  };

  return (
    <>
    <div className={cn("group relative", railTile && "mx-auto w-[54px]", botRowDropClass(drop, dragging))} data-bot-drop={drop ?? undefined} {...(drag && !renaming ? drag.row(bot.id) : {})}
      title={iconOnly ? [...(railTile ? [botTooltip(bot, instances)] : [bot.name, title]), ...said].filter(Boolean).join(" · ") : undefined}><BotDropLine place={drop} />
      {/* Keep this wrapper mounted: replacing it remounts RenameTitle and leaves the row stuck in rename mode. */}
      <div
        role={renaming ? undefined : "button"}
        tabIndex={renaming ? undefined : 0}
        aria-label={
          !renaming && iconOnly
            ? deleting
              ? t("sidebar.bot.deletingAria", { name: bot.name })
              : [bot.name, title, bot.chiefOfStaff && t("sidebar.bot.chiefOfStaff"), onLiveCall && t("call.live.badge"), ...said, placeMark?.label].filter(Boolean).join(" · ")
            : undefined
        }
        aria-busy={deleting || undefined} aria-keyshortcuts={drag ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
        aria-current={rowSelected && !expanded && !renaming ? "page" : undefined}
        data-sidebar-bot-row={bot.id} data-look="sidebar-bot"
        title={renaming ? undefined : tooltip}
        onClick={onSelect}
        onKeyDown={(event) => {
          if (renaming) return;
          if (drag && stepKey(event)) { event.preventDefault(); drag.step(bot.id, stepKey(event)!); return; }
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openBotRow(dispatch, bot, showThreads, selected);
          }
        }}
        onContextMenu={onContextMenu}
        className={rowClass}
      >
        {body}
      </div>
      {showThreads && !iconOnly && hasThreadList && <button
        type="button"
        aria-label={t(threadsOpen ? "task.collapseNamed" : "task.expandNamed", { name: bot.name })}
        aria-expanded={threadsOpen}
        onClick={() => setThreadsOpen((open) => !open)}
        className="absolute start-0 top-1/2 flex h-8 w-6 -translate-y-1/2 items-center justify-center rounded-md text-ink-secondary outline-none hover:text-ink touch:h-10 focus-visible:ring-1 focus-visible:ring-accent/60"
      ><ChevronRight aria-hidden="true" size={13} className={cn("transition-transform motion-reduce:transition-none", threadsOpen ? "rotate-90" : "rtl:-scale-x-100")} /></button>}
      {!renaming && iconOnly && unread && <IconsUnreadDot onLiveCall={onLiveCall} chief={bot.chiefOfStaff} />}
      {!renaming && !deleting && !iconOnly && !placed && <>
        {showThreads && <button type="button" aria-label={t("task.newShort")} title={t("task.newShort")} onClick={() => { setThreadsOpen(true); dispatch({ type: "newTask", botId: bot.id }); }}
          className="pointer-events-none absolute end-[3.75rem] touch:end-[5.25rem] top-1/2 flex size-7 touch:size-10 -translate-y-1/2 items-center justify-center rounded-lg text-ink-secondary opacity-0 hover:bg-raised hover:text-ink group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 focus-visible:opacity-100 max-md:hidden touch:pointer-events-auto touch:opacity-70"><Plus size={16} /></button>}
        {showThreads && <button type="button" aria-label={t("folder.newNamed", { name: bot.name })} title={t("folder.new")} onClick={() => { setThreadsOpen(true); setCreatingProject(true); }}
          className="pointer-events-none absolute end-8 touch:end-11 top-1/2 flex size-7 touch:size-10 -translate-y-1/2 items-center justify-center rounded-lg text-ink-secondary opacity-0 hover:bg-raised hover:text-ink group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 focus-visible:opacity-100 max-md:hidden touch:pointer-events-auto touch:opacity-70"><FolderPlus size={16} /></button>}
        <button type="button" data-bot-actions={bot.id} aria-label={t("sidebar.bot.actions", { name: bot.name })} title={t("sidebar.bot.actions", { name: bot.name })} aria-haspopup="menu" onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); onMenu({ botId: bot.id, x: rect.left, y: rect.bottom }); }}
          className={cn("absolute top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink", simpleRow ? "end-[3px] size-6 rounded-lg max-md:top-1.5 max-md:translate-y-0 touch:size-10 max-md:touch:top-0" : "end-1 rounded-lg touch:size-10",
            "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 focus-visible:opacity-100 max-md:pointer-events-auto max-md:opacity-70 touch:pointer-events-auto touch:opacity-70")}><MoreHorizontal size={16} /></button>
      </>}{!renaming && !deleting && simpleRow && !placed && <ThreadFoldChevron bot={bot} dispatch={dispatch} />}{placed && !iconOnly && <PlacedRowActions bot={bot} selected={selected} simpleRow={simpleRow} />}
      {deleting && iconOnly && (
        <span className="pointer-events-none absolute bottom-1 right-1 rounded-full bg-card p-1 text-ink-secondary">
          <Loader2 size={12} className="animate-spin" />
        </span>
      )}
    </div>
    {!iconOnly && <RowMoveNoteOf bot={bot} shown={!expanded} inset={simpleRow ? avatarSize + 18 : showThreads ? avatarSize + 32 : avatarSize + 22} />}{advanced && !iconOnly && threadsOpen && hasThreadList && <BotThreadList {...props} hidden={!showThreads}
      activityLabel={liveActivityLabel(sidebarMessage(last))}
      query={bot.name.toLowerCase().includes(query.toLowerCase()) || bot.title.toLowerCase().includes(query.toLowerCase()) ? "" : query} />}
    {simpleRow ? <SidebarThreadLabels bot={bot} selected={selected} drafting={props.drafting} rowThreadId={selected ? bot.threadId : botOpensTo(bot, showThreads)} pendingQueued={pendingQueued} dispatch={dispatch} /> : (advanced || (!iconOnly && (waiting || unread || bot.tasks?.some(runningRoutineRun)))) && <SidebarBotActivity bot={bot} rowThreadId={selected ? bot.threadId : botOpensTo(bot, showThreads)} density={density} pendingQueued={pendingQueued} dispatch={dispatch} waitingOnly={!advanced} runsOnly={expanded} />}
    {showThreads && creatingProject && <BotProjectDialog bot={bot} onClose={() => setCreatingProject(false)} />}
    </>
  );
}, sameBotRowProps);

export const Sidebar = memo(function Sidebar({ open, onClose, collapseToIcons = false, besidePanel = false }: {
  open: boolean;
  onClose: () => void;
  collapseToIcons?: boolean; besidePanel?: boolean;
}) {
  const state = useStoreSelector(sidebarState, sameFields), dispatch = useStoreDispatch();
  const cloudOwner = useCloudOwner(state.config?.cloudHome === true);
  const endHowTo = useCallback(() => endCloudHowTo(dispatch), [dispatch]);
  const showThreads = useShowThreads();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const { capabilities } = useDesktopCapabilities();
  const phone = useMediaQuery(PHONE_LAYOUT, false), finePointer = useMediaQuery("(pointer: fine)");
  const importReturnRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const [confirm, setConfirm] = useState<{ kind: BotConfirmKind; bot: Bot } | null>(null);
  const cancelConfirm = useCallback(() => setConfirm(null), []);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [renameRequest, setRenameRequest] = useState<{ botId: string; nonce: number } | null>(null);
  const [sectionPicker, setSectionPicker] = useState<MenuState | null>(null);
  const [newTeam, setNewTeam] = useState(false);
  const [teamMenu, setTeamMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  const [teamSettings, setTeamSettings] = useState<string | null>(null);
  const teamSettingsAllowed = useOwnerOrAdmin(), canManageDepartment = useDepartmentManageCheck(), canOpenDepartment = useDepartmentOpenCheck();
  const teamMenuReturn = useRef<HTMLElement | null>(null);
  const closeTeamMenu = () => {
    (teamMenuReturn.current?.isConnected ? teamMenuReturn.current : sidebarRef.current)?.focus();
    setTeamMenu(null);
  };
  const openTeamMenu = (name: string, x: number, y: number, returnTo: HTMLElement) => {
    teamMenuReturn.current = returnTo;
    setTeamMenu({ name, x, y });
  };
  const [deletingTeam, setDeletingTeam] = useState<string | null>(null);
  const [teamDeletePending, setTeamDeletePending] = useState(false);
  const teamDeleteRunning = useRef(false);
  const [moveToTeam, setMoveToTeam] = useState<string | null>(null); const [peopleDepartment, setPeopleDepartment] = useState<string | null>(null); const [interDeptOpen, setInterDeptOpen] = useState(false);
  const [renameTeam, setRenameTeam] = useState<string | null>(null);
  const [shareTeam, setShareTeam] = useState<string | null>(null);
  const [roomMenu, setRoomMenu] = useState<{ groupId: string; x: number; y: number } | null>(null);
  const [roomSectionPicker, setRoomSectionPicker] = useState<{ groupId: string; x: number; y: number } | null>(null);
  const [deletingRoomId, setDeletingRoomId] = useState<string | null>(null);
  const deletingRoom = deletingRoomId ? state.groups.find((g) => g.id === deletingRoomId) : undefined;
  const [plusOpen, setPlusOpen] = useState(false), [plusPlaces, setPlusPlaces] = useState(false), closePlus = () => setPlusOpen(false), newBot = () => dispatch({ type: "newBot" });
  const plusMotion = useMenuMotion(plusOpen);
  const advanced = useAdvancedMode();
  const attentionPinned = useAttentionPinned();
  const inboxSupport = useInboxSupport();
  const [newRoom, setNewRoom] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newFolderBotId, setNewFolderBotId] = useState<string | null>(null);
  const [newTaskFolderBotId, setNewTaskFolderBotId] = useState<string | null>(null);
  const newTaskFolderBot = state.bots.find((bot) => bot.id === newTaskFolderBotId);
  const [teamLibraryOpen, setTeamLibraryOpen] = useState(false);
  const [importUrl, setImportUrl] = useState<string | null>(null);
  const [archivedBotsOpen, setArchivedBotsOpen] = useState(false);
  const [teamFeedback, setTeamFeedback] = useState<ArchiveNotice | null>(null);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  // Simple on a desktop is the focus layout: the rail of bot faces, and the whole sidebar pulled in from the window's edge or kept open.
  const storedDensity = useSidebarDensity(), pull = useEdgePull(), focus = !advanced && !phone;
  const density = focus ? (pull.open.left || (pull.pinned.left && !collapseToIcons) ? "comfortable" : "icons") : collapseToIcons ? "icons" : storedDensity;
  const simple = !advanced && density !== "icons";
  const simpleDesk = simple && !phone;
  const rail = !advanced && density === "icons";
  const sidePanelOpen = state.computerOpen || state.inspectorOpen || besidePanel;
  const sizing = useSidebarWidth({ simple: !advanced, sidePanelOpen, sidebarRef });
  const [searchOpen, setSearchOpen] = useState(false);
  const pinnedCircles = usePinnedCircles();
  const universalPins = useUniversalPins();
  const [pinnedCircleThreadsCollapsed, setPinnedCircleThreadsCollapsed] = useState(true);

  useEffect(() => {
    if (density === "icons") { setQuery(""); setSearchOpen(false); }
  }, [density]);

  const viewing = useSidebarViewing(state, density === "icons", q), { view, narrowed } = viewing;
  const toggleCollapsed = () => {
    if (view.hidden && !phone) setSidebarView({ hidden: false }); else if (focus) toggleEdgePin("left"); else setSidebarDensity(density === "icons" ? "comfortable" : "icons");
  };
  useSidebarToggleKey(!phone && (!collapseToIcons || focus || view.hidden), toggleCollapsed);

  useEffect(() => {
    if (!open || confirm || deletingRoom) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [open, onClose, confirm, deletingRoom]);

  const plusMenuRef = useRef<HTMLDivElement>(null);
  usePopoverDismiss(plusOpen, plusMenuRef, closePlus);
  useEffect(() => {
    if (plusOpen) plusMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [plusOpen]);

  useEffect(() => {
    if (remoteClient) return;
    return window.ogb?.onPackageInstall?.((url) => setImportUrl(url));
  }, [remoteClient]);

  useEffect(() => {
    if (!teamFeedback) return;
    const timer = window.setTimeout(() => setTeamFeedback(null), 5000);
    return () => window.clearTimeout(timer);
  }, [teamFeedback]);

  const archiveBot = async ({ id }: Pick<Bot, "id">) => {
    const bot = currentArchivableBot(state.bots, id);
    if (bot) await archiveBotWithNotice(bot, { bots: state.bots, selectedId: state.selectedId, dispatch, showThreads, notify: setTeamFeedback });
  };
  // Archives from the bot panel report here too, with the same Undo.
  useEffect(() => onArchiveNotice(setTeamFeedback), []);

  const undoBotArchive = async (bot: { id: string; name: string }) => {
    setTeamFeedback(null);
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: false }),
      });
      dispatch({ type: "botPatched", bot: response.bot });
      openBot(dispatch, response.bot, showThreads);
      setTeamFeedback({ error: false, text: t("sidebar.archived.restored", { name: bot.name }) });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  // A framed window (WindowFrameBar) holds the traffic lights in its top bar, and the rail's button unless Simple's corner
  // holds it, beside the bot tiles. With the frame off on macOS, the traffic lights sit in the top row's corner.
  const framed = windowFramed(capabilities), corner = sidebarCorner({ framed, advanced, phone, icons: density === "icons" });
  const lights = capabilities.windowChrome === "mac-inset" && !framed;
  const draggableChrome = capabilities.windowChrome !== "native";
  // SAFETY: Electron's -webkit-app-region is not in React's CSSProperties type; the renderer accepts it as an inline
  // style.
  const windowDragStyle = draggableChrome
    ? ({ WebkitAppRegion: "drag" } as React.CSSProperties)
    : undefined;
  // SAFETY: interactive buttons must opt out of the draggable title-bar region.
  const windowNoDragStyle = draggableChrome
    ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
    : undefined;

  const sections = useSidebarSections({ simple, rail, density, query: narrowed, label: sectionLabel, sidebarRef, departments: useDepartmentOrder(state.sections, dispatch) });
  const botDrag = useSidebarBotDrag({ dispatch, announce: sections.announce, onNamed: sections.focusHeader, onRenamed: sections.renamed,
    onError: (text) => setTeamFeedback({ error: true, text }), onCancelled: () => sidebarRef.current?.focus() }), roomDrag = useSidebarRoomDrag({ dispatch, announce: sections.announce, enabled: (sections.interactive || density === "icons") && !phone && !narrowed && view.sort === "manual", groups: state.groups });

  const sideLists = useTeamSideLists(state), allSidebarBots = sideLists.bots
    .filter((b) => !b.hidden && !isPlaceId(b.id));
  const matchingBots = viewing.bots(allSidebarBots.filter(
      (b) =>
        !q ||
        b.name.toLowerCase().includes(q) ||
        (b.title ?? "").toLowerCase().includes(q) ||
        botPreview(b, visibleMessages(b), state.instances, advanced).toLowerCase().includes(q) ||
        b.tasks?.some((task) => !task.routineRunId && task.title.toLowerCase().includes(q)) ||
        b.projects?.some((folder) => folder.name.toLowerCase().includes(q)),
    ));
  const visibleGroups = viewing.rooms(sideLists.groups.filter((g) => !q || groupDisplayName(g).toLowerCase().includes(q) || g.tasks?.some((task) => task.title.toLowerCase().includes(q))));
  const viewerEmail = useViewerEmail(), placed = viewing.bots(useOtherPlaceBots(q)), placeHere = useOneListHere(), oneList = useOneList(matchingBots, placed, state.sections ?? NO_SECTIONS, dispatch, state.hydrated === true), placeList = usePlaceList(placed, matchingBots.length, q, density === "icons", sections);
  const welcoming = useWelcomingBot();
  const parts = partitionSidebarBots(botDrag.preview(oneList ? viewing.bots(oneList.bots) : matchingBots), { universalPins, viewerEmail, welcoming, searching: Boolean(q) });
  const saved = simpleDesk ? withPrimaryTile(parts, myDefaultBot(state.bots, viewerEmail)?.id) : { ...parts, primary: null };
  const floats = () => false;
  const { primary, unsectionedChief } = saved;
  const { pinnedBots, filed, unreadBots, unreadCount, sectionChiefs, sectionedBots, unsectionedBots, inPlace } = sidebarBotRows(saved, floats, false);
  /** A group's row; with `open`, the row of a default group nobody opened yet (DefaultGroupRow). */
  const groupRow = (group: Group, open?: Parameters<DefaultGroupRowDraw>[1]) => <GroupListItem key={group.id} group={group} viewerEmail={viewerEmail} density={density} compact={view.compact} query={q} onMenu={setRoomMenu} onOpen={open} />;
  const teamHub = (group: Group) => !group.dm && group.defaultKind === "team", searchPill = <SidebarSearchPill query={query} onQuery={setQuery} autoFocus={searchOpen} />;
  /** What is the team's (its people, group chats, a default group nobody opened yet, an empty department, a department's
   * bots to manage) is listed under "Team" alone: never under "Just me". */
  const onTeamSide = !sideLists.switchable || sideLists.side === "team", standIns = !narrowed && !remoteClient && onTeamSide;
  const everyoneGroup = visibleGroups.find(teamHub), { botChats, sectionedRooms, unsectionedRooms } = partitionSidebarGroups(everyoneGroup ? visibleGroups.filter((group) => group !== everyoneGroup) : visibleGroups);

  const sectionNames = sectionsInUse([...(onTeamSide && !viewing.filtering ? oneList?.sections ?? state.sections ?? [] : []).filter((name) => !q || name.toLowerCase().includes(q.toLowerCase())), ...botDrag.pending], [...filed, ...sectionedRooms]);
  const drops = botDrag.arrange({ enabled: (sections.interactive || density === "icons") && (!phone || finePointer) && view.sort === "manual", withinList: density === "icons", main: inPlace.unsectionedBots, sectioned: inPlace.sectionedBots, departments: sectionNames, bots: state.bots, taken: departmentNames(state), floats, route: oneList?.route });
  const naturalSectionIds = [
    ...(pinnedBots.length > 0 && !universalPins && !simpleDesk ? [PINNED_SECTION_ID] : []),
    ...(unsectionedRooms.length > 0 ? [CHANNELS_SECTION_ID] : []),
    ...(botChats.length > 0 ? [BOT_CHATS_SECTION_ID] : []),
    ...(unsectionedBots.length > 0 || drops.slot ? [BOTS_SECTION_ID] : []),
    ...sectionNames.map(userSectionId),
  ];
  const layout = sections.arrange(naturalSectionIds);
  const sectionIds = withUnreadSection(layout.sectionIds, unreadBots.length > 0);
  const showPinnedCircleThreads = !simpleDesk && pinnedCircleThreadListVisible(pinnedCircles, density, pinnedBots.length);
  const tiles = simpleDesk && (primary !== null || pinnedBots.length > 0);
  const placedAll = useOtherPlaceBots(""), filterInList = naturalSectionIds.includes(PINNED_SECTION_ID);
  const filter = useUnreadFilter(unreadFilterBots(allSidebarBots, { universalPins, viewerEmail, welcoming, tile: simpleDesk, defaultBotId: myDefaultBot(state.bots, viewerEmail)?.id, placed: placedAll }), (bot) => sidebarBotStatus(bot, state.pendingQueued).waiting, state.activeView === "chat" ? state.selectedId : null, sideLists.groups, state.bots, state.newChat?.botId);
  const filterShown = !q && density !== "icons", filterOpen = filterShown && filter.open;
  const filterRow = filterShown && (filter.count > 0 || filter.open) && <SidebarUnreadFilterRow count={filter.count} open={filter.open} large={!advanced} inList={filterInList} onToggle={filter.toggle} />;
  const unpinDrop = useTileUnpinDrop(tiles && !filterOpen && !phone && !remoteClient, dispatch);
  const { interactive: layoutInteractive, collapsed: sectionCollapsed, toggle: toggleSection } = sections;
  const archivedBots = state.bots.filter((bot) => bot.hidden && !bot.movedTo);
  const archivedEntry = remoteClient ? undefined : { count: archivedBots.length, open: () => setArchivedBotsOpen(true) };
  const showAttention = (advanced && inboxSupport === "no") || (attentionPinned && density !== "icons");
  const attention = showAttention ? crossBotAttentionThreads(state.bots, state.pendingQueued, undefined, state.groups) : [];
  const inboxRunning = showAttention ? attentionHasRunningWork(attention) : hasCrossBotRunningWork(state.bots, state.pendingQueued, state.groups);
  const restoreBot = teamFeedback?.restoreBot, pendingUndo = teamFeedback?.undo ?? (restoreBot ? () => void undoBotArchive(restoreBot) : undefined);
  const botRow = (bot: Bot) => isPlacedBot(bot) ? botRowProps(state, otherPlaceDispatch(bot, dispatch), bot, { density, compact: view.compact, query: q, onMenu: openPlacedMenu, placeHere, ...(!filterOpen && drops.row(bot.id)) }) : botRowProps(state, dispatch, bot, { density, compact: view.compact, query: q, onMenu: setMenu, placeHere, renameRequest: renameRequest?.botId === bot.id ? renameRequest.nonce : 0, ...(!filterOpen && drops.row(bot.id)) });
  const inlineSearch = advanced && !phone && density !== "icons" && !lights && (placeList?.coversRail || (!window.ogb?.workspaces && !state.config?.cloudHome));
  const plusItem = cn(MENU_ITEM, "text-ink hover:bg-menu-hover touch:min-h-10"), plusBot = state.activeView === "chat" ? state.bots.find((candidate) => candidate.id === state.selectedId) : undefined, plusRoom = state.activeView === "chat" ? state.groups.find((candidate) => candidate.id === state.selectedId && !candidate.dm) : undefined, plusRoomBusy = Boolean(plusRoom && !roomFeedShows(state.config, plusRoom) && (plusRoom.busyBotId || plusRoom.working));
  const topButton = sidebarTopButton({ phone, simpleDesk, simple: rail || simple, icons: density === "icons" }), topIcon = phone || (density === "icons" && !rail) ? 20 : advanced ? 18 : 16;
  const viewMenu = <SidebarViewMenu viewing={viewing} density={density} focus={focus} phone={phone} canHide={!lights} forced={collapseToIcons && !focus} unread={filter} className={topButton} iconSize={topIcon} sections={sections} sectionIds={[...sectionIds, ...placeFoldIds(placeList)]} />;
  const liveCall = (iconOnly: boolean) => <LiveCallPill currentBotId={state.activeView === "chat" ? state.selectedId : null} onOpen={(botId, threadId) => openThread(dispatch, { botId, threadId }, state, showThreads)} iconOnly={iconOnly} />;
  const hidden = view.hidden && !phone && !lights && importUrl === null && !state.cloudHowTo;
  const plusControl = (
    <div ref={plusMenuRef} className="contents" onKeyDown={(event) => {
      if (event.key !== "Escape" || !plusOpen || event.nativeEvent.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      closePlus();
      importReturnRef.current?.focus();
    }}>
    <button
      ref={importReturnRef}
      type="button" aria-haspopup="menu" aria-expanded={plusOpen}
      onClick={() => setPlusOpen((o) => !o)}
      aria-label={remoteClient ? t("sidebar.new") : t("sidebar.newOrShare")}
      className={topButton}
      title={remoteClient ? t("sidebar.new") : t("sidebar.newOrShare")}
    >
      <Plus size={topIcon} />
    </button>
    {plusMotion.shown && (
      <>
        <div role="menu" aria-label={remoteClient ? t("sidebar.new") : t("sidebar.newOrShare")} onKeyDown={navigateThreadMenu} data-choosing-place={plusPlaces || undefined} className={cn(
          "absolute z-40 max-h-[calc(100dvh-88px)] w-max min-w-[200px] overflow-y-auto overscroll-contain", MENU_SHEET, plusPlaces && "[&>:not([data-new-bot-places])]:hidden",
          rail ? "start-full top-0 ms-4" : cn("top-full", advanced ? "mt-1" : "mt-1.5", density === "icons" ? "start-0" : "end-0 max-w-[calc(100vw_-_48px)] md:max-w-[calc(min(var(--sidebar-width),var(--sidebar-max))_-_48px)]"),
          plusMotion.className,
        )} {...plusMotion.exitProps}>
          {advanced && <button
            onClick={() => {
              setPlusOpen(false);
              setNewChatOpen(true);
            }}
            role="menuitem"
            className={plusItem}
          >
            <MessageSquarePlus size={16} className="text-ink-secondary" />
            {t("sidebar.newChat.title")}
          </button>}
          {!advanced && plusBot && <><button role="menuitem" className={plusItem} onClick={() => { setPlusOpen(false); dispatch({ type: "newTask", botId: plusBot.id }); }}><SquarePen size={16} className="shrink-0 text-ink-secondary" /><span className="min-w-0 truncate" title={plusBot.name}>{t("sidebar.newConversationWith", { name: plusBot.name })}</span></button><div role="separator" className={MENU_ITEM_SEPARATOR} /></>}{plusRoom && <><button role="menuitem" data-plus-room-thread={plusRoom.id} disabled={plusRoomBusy} title={plusRoomBusy ? t("task.newBusy") : undefined} className={cn(plusItem, "disabled:opacity-40")} onClick={() => { setPlusOpen(false); dispatch({ type: "newGroupTask", groupId: plusRoom.id }); }}><SquarePen size={16} className="shrink-0 text-ink-secondary" /><span className="min-w-0 truncate" title={groupDisplayName(plusRoom)}>{t("sidebar.newThreadIn", { name: groupDisplayName(plusRoom) })}</span></button><div role="separator" className={MENU_ITEM_SEPARATOR} /></>}
          {(teamSettingsAllowed !== false || state.config?.team) && <NewBotItems itemClass={plusItem} advanced={advanced} onClose={closePlus} onNewBot={newBot} onChoosing={setPlusPlaces} />}
          <button
            onClick={() => {
              setPlusOpen(false);
              setNewRoom(true);
            }}
            role="menuitem"
            className={plusItem}
          >
            <Users size={16} className="text-ink-secondary" />{t("sidebar.newChannel.title")}
          </button>
          {!remoteClient && <TeamMenuActions itemClass={plusItem} onClose={closePlus} onNavigate={phone ? onClose : undefined} />}
          {!remoteClient && (advanced || !state.config?.team) && <>{teamSettingsAllowed !== false && <button onClick={() => { setPlusOpen(false); setNewTeam(true); }} role="menuitem" className={plusItem}><FolderPlus size={16} className="text-ink-secondary" />{t("sidebar.addDepartment")}</button>}{advanced && teamSettingsAllowed !== false && !oneList?.mirror && <RemoveEmptyDepartmentsItem itemClass={plusItem} onClose={closePlus} onFeedback={setTeamFeedback} extraBotsBySection={oneList?.placedCounts(allSidebarBots, placedAll)} />}
          {((state.sections?.length ?? 0) >= 1 || state.departmentMeta.coordination.enabled) && <button onClick={() => { setPlusOpen(false); setInterDeptOpen(true); }} role="menuitem" className={plusItem}><Network size={16} className="shrink-0 text-ink-secondary" /><span className="min-w-0 truncate">{t("team.coordination.menu")}</span></button>}
          {teamSettingsAllowed !== false && <button
            onClick={() => { setPlusOpen(false); setTeamLibraryOpen(true); }}
            role="menuitem"
            className={plusItem}
          >
            <LayoutTemplate size={16} className="text-ink-secondary" />
            {t("sidebar.teamLibrary")}
          </button>}
          {teamSettingsAllowed !== false && <button onClick={() => { setPlusOpen(false); setImportUrl(""); }} role="menuitem" className={plusItem}><FolderInput size={16} className="text-ink-secondary" />{t("sidebar.import")}</button>}
          {advanced && archivedBots.length > 0 && (
            <button
              onClick={() => {
                setPlusOpen(false);
                setArchivedBotsOpen(true);
              }}
              role="menuitem"
              className={plusItem}
            >
              <Archive size={16} className="text-ink-secondary" />
              <span className="flex-1">{t("sidebar.archived.title")}</span>
              <span className="text-[12px] text-ink-secondary">{archivedBots.length}</span>
            </button>
          )}
          </>}
        </div>
      </>
    )}
    </div>
  );

  return (
    <aside
      ref={sidebarRef} data-look="sidebar" data-sidebar-root={!phone || open ? "" : undefined}
      tabIndex={-1}
      aria-label={t("sidebar.aria")}
      data-native-view-overlay
      data-sidebar
      // The rail is a handle: resting on it pulls the whole sidebar in, as the window's left edge does.
      onPointerEnter={rail && focus ? () => armEdge("left") : undefined} onPointerLeave={rail && focus ? () => disarmEdge("left") : undefined}
      onClick={(event) => {
        // The phone's list covers the whole screen: choosing the bot that is already open has to dismiss it too.
        if (phone && open && event.target instanceof Element && !(event.target instanceof HTMLInputElement) && event.target.closest("[data-sidebar-bot-row], [data-sidebar-hero]")) onClose();
      }}
      style={{ "--sidebar-width": `${sizing.width}px`, "--sidebar-max": sidePanelOpen ? "280px" : "calc(100vw - 320px)" } as CSSProperties}
      className={cn(
        "relative flex h-full shrink-0 flex-col border-r-[0.5px] border-edge bg-panel max-md:[--scroll-fade-surface:var(--color-app)]",
        sizing.resizing && !sizing.snapping ? "transition-none" : "transition-[width] duration-200 ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none",
        density === "icons" ? rail ? "w-[68px]" : "w-[80px]" : "w-[280px] md:w-[var(--sidebar-width)]",
        "md:max-w-[var(--sidebar-max)]",
        // max-md: rather than an md: cancel: Tailwind v4 emits the native `translate`, and any value but `none` makes
        // this a containing block for its `fixed` descendants.
        "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-full max-md:bg-app",
        "max-md:transition-transform max-md:duration-200",
        open ? "max-md:translate-x-0" : "max-md:-translate-x-full", hidden && "md:w-11! md:min-w-11! md:[&>:not([data-sidebar-hidden])]:hidden",
      )}
    >
      {hidden && <SidebarShowStrip>{liveCall(true)}</SidebarShowStrip>}<GlassScrollFrame className="flex-1" fade><PlaceTint />
      <GlassBar edge="top" className="z-20">
      <div
        data-sidebar-top-row={corner ? "corner" : simpleDesk ? "simple" : true}
        className={cn(
          "flex items-center",
          density === "icons" ? "flex-col gap-1 px-2 pt-3.5 pb-1" : corner ? "relative h-12 ps-5 pe-3" : simpleDesk ? "relative h-[60px] px-4 py-3" : inlineSearch ? "relative gap-2 px-3 py-3" : "relative pl-4 pr-2",
          density !== "icons" && !simpleDesk && !lights && !inlineSearch && "h-12 max-md:h-16",
        )}
        style={corner ? undefined : density !== "icons" && lights && !simpleDesk ? { ...windowDragStyle, height: MAC_TRAFFIC_LIGHT_CENTER_Y * 2 } : windowDragStyle}
      >
        {phone ? (
          <div className="shrink-0" style={windowNoDragStyle}><SidebarProfileMenu iconOnly circle /></div>
        ) : lights ? (
          // The traffic lights span 16-76px of the window; nothing clickable starts before 88px, with the window's rail
          // beside the page or not.
          <div aria-hidden="true" data-traffic-light-space className={density === "icons" ? "h-5 w-full" : "w-[72px] shrink-0 md:w-[calc(72px_-_var(--rail-beside,0px))]"} />
        ) : null}
        {density !== "icons" && (simpleDesk ? <div data-sidebar-top-slot className={cn("me-2 min-w-0 flex-1", !framed && "ms-2.5")} style={windowNoDragStyle}>{!lights && searchPill}</div> : (
          <div data-sidebar-top-slot className={cn("@container/sidebar-top flex min-w-0 flex-1 items-center", simple && "justify-end")}>
            {inlineSearch ? <div className="min-w-0 flex-1" style={windowNoDragStyle}>{searchPill}</div> : !simple && <div data-sidebar-top-spacer className="min-w-0 flex-1 @min-[96px]/sidebar-top:min-w-6" />}
            <div data-sidebar-top-switcher className={simple ? "flex min-w-0 items-center" : "flex min-w-0 max-w-[140px] items-center"}>
              {!placeList?.coversRail && <DesktopWorkspaceSwitcher inline pill={simple} cloudHome={state.config?.cloudHome === true} place={state.config?.team?.name} owner={cloudOwner} howTo={state.cloudHowTo} onMenuClosed={endHowTo} />}
            </div>
          </div>
        ))}
        {!rail && <div
          data-sidebar-top-buttons
          className={cn("relative flex shrink-0 items-center", density === "icons" ? "flex-col gap-1" : simpleDesk ? "gap-1" : simple ? "gap-1 pl-0.5" : inlineSearch ? "gap-1" : "ms-0.5 gap-0.5")}
          style={windowNoDragStyle}
        >{focus && <KeepOpen edge="left" />}{!phone && !framed && density !== "icons" && !(simpleDesk && !lights) && <ViewHistoryButtons button={simpleDesk ? SIMPLE_DESK_BUTTON : undefined} />}
          {simpleDesk && <SidebarInboxButton className={SIMPLE_DESK_BUTTON} iconSize={16} running={inboxRunning} />}
          {density === "icons" && <SidebarIconsSearch onClick={openCommandPalette} />}
          {advanced && inboxSupport === "no" && <SidebarActiveThreads entries={attention} icons={density === "icons"} phone={phone} dispatch={dispatch} />}
          {(!lights || density === "icons") && viewMenu}{plusControl}
        </div>}
      </div>

      {density === "icons" && !rail && !placeList?.coversRail && <DesktopWorkspaceSwitcher compact cloudHome={state.config?.cloudHome === true} place={state.config?.team?.name} owner={cloudOwner} howTo={state.cloudHowTo} onMenuClosed={endHowTo} />}
      <OrganizationIdentity compact={density === "icons"} />
      {!phone && density !== "icons" && !inlineSearch && (!simple || lights) && (
        <div className={simple ? "px-4 pb-2" : "px-3 pb-2 pt-1"}>{lights ? <div className="flex items-center gap-1"><div className="min-w-0 flex-1">{searchPill}</div>{viewMenu}</div> : searchPill}</div>
      )}
      {!q && <TeamSideSwitch compact={density === "icons"} listOnly={phone} />}{!q && !simpleDesk && !rail && <SidebarInboxRow icons={density === "icons"} large={!advanced} running={inboxRunning} onOpened={phone ? onClose : undefined} />}
      {universalPins && pinnedBots.length > 0 && !simpleDesk && (
        <SidebarPinnedArea resizable={pinnedCircles && density !== "icons" && !phone}>
          {density !== "icons" && !pinnedCircles && (
            <div className="px-2 pb-1 pt-1 text-[12px] font-medium leading-4 text-ink-secondary">
              {t("sidebar.section.pinned")}
            </div>
          )}
          <PinnedBotRoster
            bots={pinnedBots}
            density={density}
            circles={pinnedCircles}
            row={botRow}
            listItem={BotListItem}
          />
        </SidebarPinnedArea>
      )}

      {attentionPinned && density !== "icons" && (
        <SidebarAttentionPanel
          entries={attention}
          onUnpin={() => setAttentionPinned(false)}
          onJump={(entry) => attentionJump(dispatch, entry, state)}
          collapsed={sectionCollapsed(ATTENTION_SECTION_ID)}
          onToggle={layoutInteractive ? () => toggleSection(ATTENTION_SECTION_ID) : undefined}
        />
      )}

      {tiles && <SidebarTileGrid primary={primary} pinned={pinnedBots} row={botRow} dispatch={dispatch} pinnable={!remoteClient && !filterOpen} />}{!filterInList && filterRow}
      </GlassBar>

      {!collapseToIcons && !phone && <SidebarResizeHandle sizing={sizing} sidebarRef={sidebarRef} avatars={density === "icons"} avatarsWidth={rail ? 68 : 80}
        onAvatars={(avatars) => (focus ? setEdgePin("left", !avatars) : setSidebarDensity(avatars ? "icons" : "comfortable"))} style={windowNoDragStyle} />}

      <GlassScroller {...unpinDrop.props} data-unpin-drop={unpinDrop.over ? "" : undefined}
        className={cn("overscroll-y-none [scrollbar-width:none]", !rail && "px-2", unpinDrop.enabled && DROP_ZONE, unpinDrop.over && "bg-ink/[0.04]")}>
        <div className={cn("flex flex-col", simpleDesk ? cn("gap-0.5 pb-2", !tiles && "pt-2") : advanced ? "gap-0.5" : "gap-1 pb-2 pt-2")}>
          {!filterOpen && <SidebarViewNotice viewing={viewing} empty={matchingBots.length === 0 && visibleGroups.length === 0 && !placed.length} />}
          {matchingBots.length === 0 && visibleGroups.length === 0 && !placed.length && q && q.length < MIN_QUERY && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">{t("sidebar.noMatch", { query })}</div>
          )}
          {!filterOpen && <>{!narrowed && <NeedsYouButton compact={rail} />}{!narrowed && <SidebarPeople teamSide={onTeamSide} compact={rail} onOpened={phone ? onClose : undefined} />}{everyoneGroup ? groupRow(everyoneGroup) : standIns && !state.groups.some(teamHub) && !state.departmentMeta.everyoneRemoved && <TeamHubDefaultRow bots={state.bots} sections={state.sections} draw={groupRow} onOpened={phone ? onClose : undefined} />}
          {unsectionedChief && (!placeList || placeList.chiefAsBefore) && (phone && !advanced ? (
            <PhoneHero bot={unsectionedChief} selected={botRow(unsectionedChief).selected} onOpen={() => openBotRow(dispatch, unsectionedChief, showThreads, botRow(unsectionedChief).selected)} onMenu={setMenu} />
          ) : (
            <div className="mb-1.5">
              <BotListItem {...botRow(unsectionedChief)} />
            </div>
          ))}
          {open && simple && !narrowed && (!sideLists.switchable || !onTeamSide) && <SidebarChiefTopics rows={saved} dispatch={dispatch} onOpened={phone ? onClose : undefined} />}{advanced && !narrowed && density !== "icons" && <SidebarRecentConversations bots={sideLists.bots} groups={sideLists.groups} routineRuns={state.routineRuns} viewerEmail={viewerEmail} welcoming={welcoming} selectedId={state.activeView === "chat" && state.newChat?.botId !== state.selectedId ? state.selectedId : null} onOpen={(target) => { if (openThread(dispatch, target, state, showThreads, phone ? "reveal" : "preserve") && phone) onClose(); }} />}{placeList && <PlaceListTop list={placeList} simple={simple} dispatch={dispatch} />}</>}
          <SidebarFold open={filterOpen || (placeList?.ownShown ?? true)} className="flex flex-col gap-0.5">
          {!filterOpen && placeList?.grouped && unsectionedChief && <BotListItem {...botRow(unsectionedChief)} />}
          {(filterOpen ? sectionIds.filter((id) => id === PINNED_SECTION_ID) : sectionIds).map((id, index) => {
            const sectionName = userSectionName(id), editable = oneList?.mirror ? null : sectionName;
            const sectionChiefItems = sectionName
              ? sectionChiefs.filter((bot) => bot.section === sectionName)
              : [];
            const sectionGroupItems = (roomDrag.list(id === CHANNELS_SECTION_ID
                ? unsectionedRooms
                : id === BOT_CHATS_SECTION_ID
                  ? botChats
                  : sectionName
                    ? sectionedRooms.filter((group) => group.section === sectionName)
                    : [])); const departmentGroup = sectionName ? sectionGroupItems.find((group) => group.defaultKind === "department") : undefined;
            const sectionBotItems =
              id === PINNED_SECTION_ID
                ? pinnedBots
                : id === UNREAD_SECTION_ID
                  ? unreadBots
                  : id === BOTS_SECTION_ID
                  ? unsectionedBots
                  : sectionName
                    ? sectionedBots.filter((bot) => bot.section === sectionName)
                    : [];
            const headless = (simple || placeList?.grouped) && id === BOTS_SECTION_ID && index === 0;
            const collapsed = !headless && sectionCollapsed(id);
            const queued = collapsed ? [...sectionChiefItems, ...sectionBotItems].flatMap((bot) =>
              sidebarBotActivityTasks(bot, state.pendingQueued).filter((task) => task.queued).map((task) => `${bot.name}: ${task.title}`)) : [];
            const attention = collapsed
              ? sidebarSectionAttention(
                  [...sectionChiefItems, ...sectionBotItems],
                  sectionGroupItems,
                )
              : undefined;
            const carded = simpleDesk && sectionName !== null;
            return (
              <div
                key={id} data-sidebar-section-id={id} {...drops.zone(id, layout.zone(id))}
                {...(carded && { role: "group", "aria-label": sectionLabel(id), title: sectionLabel(id), "data-sidebar-card": "" })} style={departmentCardTint(carded && sectionName ? state.departmentMeta.colors?.[sectionName] : undefined)}
                className={cn(
                  "flex flex-col", "gap-1",
                  density !== "icons" && index > 0 && "pt-2", carded && "rounded-xl", carded && drops.into(sectionName) && "outline outline-2 -outline-offset-2 outline-accent/70",
                )}
              >
                {rail && index > 0 && <SidebarRailSeparator />}
                {layout.dropLine(id, "before")}
                {density !== "icons" && !headless && (
                  <SidebarSectionHeader
                    name={sectionLabel(id)}
                    line={simple || sectionName !== null} reserveMenu={simple && !remoteClient}
                    onMenu={!remoteClient && editable ? (button) => {
                      const rect = button.getBoundingClientRect();
                      openTeamMenu(editable, rect.right - 256, rect.bottom + 4, button);
                    } : undefined}
                    menuOpen={teamMenu !== null && teamMenu.name === sectionName}
                    onContextMenu={!remoteClient && layoutInteractive && editable ? (event) => {
                      event.preventDefault();
                      openTeamMenu(editable, event.clientX, event.clientY, event.currentTarget.querySelector<HTMLElement>("button") ?? event.currentTarget);
                    } : undefined}
                    collapsed={collapsed}
                    attention={attention}
                    onToggle={layoutInteractive ? () => toggleSection(id) : undefined}
                    {...layout.header(id)} {...(id === UNREAD_SECTION_ID && { ...(unreadCount > 0 && { count: unreadCount }), reorderable: false })} naming={drops.naming(sectionName)} dropInto={drops.into(sectionName)} department={sectionName !== null} color={sectionName ? state.departmentMeta.colors?.[sectionName] : undefined}
                    onAddBots={!remoteClient && onTeamSide && editable && canManageDepartment(editable) && layoutInteractive
                      ? () => void (oneList?.realize(editable) ?? Promise.resolve()).then(() => setMoveToTeam(editable), () => {}) : undefined}
                  />
                )}
                {collapsed && queued.length > 0 && <button type="button" onClick={() => toggleSection(id)}
                  title={`${t("task.queued")} · ${queued.join(", ")}`} aria-label={`${t("sidebar.section.expand", { name: sectionLabel(id) })} · ${t("task.queued")} · ${queued.join(", ")}`}
                  className="mx-3 mb-1 inline-flex h-7 items-center self-start rounded-full bg-raised/50 px-3 text-[13px] font-medium leading-4 text-ink-secondary hover:text-ink">{t("task.queued")} · {queued.length}</button>}
                <SidebarFold open={!collapsed}>
                    {id === BOTS_SECTION_ID && drops.slot}{departmentGroup && departmentRoomShown(departmentGroup, state.selectedId) && roomDrag.wrap(departmentGroup.id, groupRow(departmentGroup))}
                    {sectionChiefItems.map((bot) => <BotListItem key={bot.id} {...botRow(bot)} />)}
                    {sectionGroupItems.map((group) => group !== departmentGroup && roomDrag.wrap(group.id, groupRow(group)))}
                    {id === PINNED_SECTION_ID ? (
                      <PinnedBotRoster
                        bots={sectionBotItems}
                        density={density}
                        circles={pinnedCircles}
                        row={botRow}
                        listItem={BotListItem}
                      />
                    ) : sectionBotItems.map((bot) => <BotListItem key={bot.id} {...botRow(bot)} />)}
                </SidebarFold>
                {id === PINNED_SECTION_ID && filterInList && filterRow}{!filterOpen && layout.dropLine(id, "after")}
              </div>
            );
          })}
          </SidebarFold>
          <PlacedBotMenuHost />{filterOpen ? <SidebarUnreadFilterList rows={filter.rows} line={simple} item={(row) => row.group ? groupRow(row.group) : <BotListItem key={row.bot.id} {...botRow(row.bot)} />} /> : <>{placeList && <PlaceGroups list={placeList} simple={simple} dispatch={dispatch} row={botRow} Item={BotListItem} />}<OtherPlaceLine query={query} icons={density === "icons"} /><MovedBotRows bots={state.bots} /><MovedToMyCloudRow bots={state.bots} /><MovedToPlaceRows bots={state.bots} />{query.trim().length >= MIN_QUERY && <SearchResults query={query} onLanded={() => { setQuery(""); setSearchOpen(false); }} />}
          {showPinnedCircleThreads && (
            <PinnedCircleThreadSection
              bots={pinnedBots}
              collapsed={pinnedCircleThreadsCollapsed}
              onToggle={() => setPinnedCircleThreadsCollapsed((collapsed) => !collapsed)}
              row={botRow}
            />
          )}</>}
        </div>
      </GlassScroller>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {sections.announcement}
      </p>

      <GlassBar edge="bottom">
      {liveCall(density === "icons")}

      {rail ? <SimpleRailFooter
        owner={cloudOwner}
        archived={archivedEntry}
      /> : phone ? <SidebarPhoneBar query={query} onQuery={setQuery} /> : <SidebarFooter density={density} simple={simpleDesk} owner={cloudOwner} archived={archivedEntry} toolsCollapsed={sectionCollapsed(TOOLS_SECTION_ID)} onToggleTools={() => toggleSection(TOOLS_SECTION_ID)} />}
      </GlassBar>
      </GlassScrollFrame>

      <BotContextMenu
          menu={menu}
          onClose={() => setMenu(null)}
          onArchive={(bot) => void archiveBot(bot)}
          onDelete={(bot) => setConfirm({ kind: "delete", bot })}
          onMoveToSection={(botId) => {
            if (!menu) return;
            setSectionPicker({ botId, x: menu.x, y: menu.y });
          }}
          onNewFolder={setNewFolderBotId}
          onNewTaskFolder={setNewTaskFolderBotId}
          onRename={(botId) => setRenameRequest((current) => ({ botId, nonce: (current?.nonce ?? 0) + 1 }))}
          onNewSection={density === "icons" ? undefined : (botId) => botDrag.startNew([botId])}
          tiles={simpleDesk ? { primary: primary?.id ?? null } : undefined}
        />
      {showThreads && newFolderBotId && state.bots.find((bot) => bot.id === newFolderBotId) && <BotProjectDialog bot={state.bots.find((bot) => bot.id === newFolderBotId)!} onClose={() => setNewFolderBotId(null)} />}
      {showThreads && newTaskFolderBot && <NewTaskFolderDialog bot={newTaskFolderBot} onClose={() => setNewTaskFolderBotId(null)} onReturnFocus={() => {
        sidebarRef.current?.querySelector<HTMLElement>(`[data-sidebar-bot-row="${CSS.escape(newTaskFolderBot.id)}"]`)?.focus();
      }} />}
      <ConfirmDialog {...botConfirmProps(confirm, state.bots, { archive: (bot) => { setConfirm(null); void archiveBot(bot); }, remove: (bot) => { setConfirm(null); dispatch({ type: "deleteBot", botId: bot.id }); },
        archiveInstead: teamSettingsAllowed === false ? undefined : (bot) => { setConfirm(null); void archiveBotWithNotice(bot, { bots: state.bots, selectedId: state.selectedId, dispatch, showThreads, notify: setTeamFeedback }); } })}
        onCancel={cancelConfirm} returnFocusRef={sidebarRef} />
      <OwnerPickerHost />
      {newTeam && <TeamDialog onClose={() => setNewTeam(false)} />}
      {renameTeam && <TeamDialog section={renameTeam} rename onRenamed={(from, to) => { oneList?.renamed(from, to); sections.renamed(from, to); }} onClose={() => setRenameTeam(null)} />}
      <TeamContextMenu menu={teamMenu} onClose={closeTeamMenu}>
        {(shown) => <TeamMenuItems
          department={oneList?.virtual(shown.name) ? undefined : shown.name} onRead={closeTeamMenu} onGroupChat={!remoteClient && !oneList?.virtual(shown.name) && canOpenDepartment(shown.name) ? () => { closeTeamMenu(); void openDepartmentRoom(dispatch, shown.name, state.groups); if (phone) onClose?.(); } : undefined} onAddBots={canManageDepartment(shown.name) ? () => { closeTeamMenu(); const name = shown.name; void (oneList?.realize(name) ?? Promise.resolve()).then(() => setMoveToTeam(name), () => {}); } : undefined}
          onManagePeople={canManageDepartment(shown.name) && !oneList?.virtual(shown.name) ? () => { closeTeamMenu(); setPeopleDepartment(shown.name); } : undefined}
          onMoveUp={phone && sections.interactive ? () => { layout.header(userSectionId(shown.name)).onMove(-1); } : undefined}
          onMoveDown={phone && sections.interactive ? () => { layout.header(userSectionId(shown.name)).onMove(1); } : undefined}
          onRename={teamSettingsAllowed !== false ? () => { closeTeamMenu(); (advanced && !oneList?.virtual(shown.name) ? setRenameTeam : botDrag.startRename)(shown.name); } : undefined}
          onShare={teamSettingsAllowed !== false && !oneList?.virtual(shown.name) ? () => { closeTeamMenu(); setShareTeam(shown.name); } : undefined}
          onDelete={teamSettingsAllowed !== false ? () => { closeTeamMenu(); setDeletingTeam(shown.name); } : undefined}
          onSetForAll={teamSettingsAllowed === true && !oneList?.virtual(shown.name) ? () => { closeTeamMenu(); setTeamSettings(shown.name); } : undefined}
        />}
      </TeamContextMenu>
      <ConfirmDialog open={deletingTeam !== null} title={t("team.deleteTitle", { name: deletingTeam ?? "" })}
        body={t("team.deleteKeepBotsSimple")} confirmLabel={t("team.delete")} returnFocusRef={sidebarRef}
        pending={teamDeletePending}
        onCancel={() => { if (!teamDeleteRunning.current) setDeletingTeam(null); }} onConfirm={() => {
          const name = deletingTeam;
          if (!name || teamDeleteRunning.current) return;
          teamDeleteRunning.current = true;
          setTeamDeletePending(true);
          const remove = () => api<{ sections: string[] }>(`/api/sidebar-sections?section=${encodeURIComponent(name)}`, { method: "DELETE" }); void (oneList ? oneList.deleteDepartment(name, remove) : remove())
            .then(({ sections }) => { dispatch({ type: "sectionDeleted", section: name, sections }); setDeletingTeam(null); })
            .catch(cause => setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) }))
            .finally(() => { teamDeleteRunning.current = false; setTeamDeletePending(false); });
        }} />
      {moveToTeam && <TeamDialog section={moveToTeam} onClose={() => setMoveToTeam(null)} />}<SidebarDepartmentDialogs peopleDepartment={peopleDepartment} onClosePeople={() => setPeopleDepartment(null)} interDeptOpen={interDeptOpen} onCloseInterDept={() => setInterDeptOpen(false)} />
      {shareTeam !== null && <ShareTemplateDialog target={{ department: shareTeam }} onClose={() => setShareTeam(null)} />}
      {teamSettings !== null && <TeamSettingsDialog team={teamSettings} onClose={() => setTeamSettings(null)} />}
      <SectionPicker
          current={sectionPicker ? state.bots.find((b) => b.id === sectionPicker.botId)?.section : undefined}
          anchor={sectionPicker}
          onClose={() => setSectionPicker(null)}
          onAssign={(section) => { if (sectionPicker) moveBotsToSection(dispatch, [sectionPicker.botId], section); }}
        />
      <RoomContextMenu
          menu={roomMenu}
          onClose={() => setRoomMenu(null)}
          onMoveToSection={(groupId) => {
            if (!roomMenu) return;
            setRoomSectionPicker({ groupId, x: roomMenu.x, y: roomMenu.y });
          }}
          onDelete={(groupId) => {
            sidebarRef.current?.focus();
            setDeletingRoomId(groupId);
          }}
        />
      <ConfirmDialog
        open={deletingRoom !== undefined}
        {...roomDeleteCopy(deletingRoom ?? { name: "" })}
        icon={<Trash2 size={18} />}
        returnFocusRef={sidebarRef}
        onCancel={() => setDeletingRoomId(null)}
        onConfirm={() => {
          // Read the room from live state: it may have been removed while the dialog was open.
          const groupId = deletingRoom?.id;
          setDeletingRoomId(null);
          if (groupId) dispatch({ type: "deleteGroup", groupId });
        }}
      />
      <SectionPicker
          current={roomSectionPicker ? state.groups.find((g) => g.id === roomSectionPicker.groupId)?.section : undefined}
          anchor={roomSectionPicker}
          onClose={() => setRoomSectionPicker(null)}
          onAssign={(section) => {
            if (!roomSectionPicker) return;
            dispatch({ type: "patchGroup", groupId: roomSectionPicker.groupId, patch: { section } });
          }}
        />
      {newRoom && <NewRoomPanel onClose={() => setNewRoom(false)} />}
      {/* Portaled: below md the sidebar's translate makes it the containing block for fixed children. */}
      {newChatOpen && createPortal(
        <SidebarNewChatPanel
          anchor={sidebarRef.current}
          style={windowNoDragStyle}
          onClose={() => setNewChatOpen(false)}
          onNewBot={teamSettingsAllowed === false && !state.config?.team ? undefined : () => { setNewChatOpen(false); dispatch({ type: "newBot" }); }}
          onNewGroup={() => { setNewChatOpen(false); setNewRoom(true); }}
        />,
        document.body,
      )}
      {!remoteClient && archivedBotsOpen && (
        <ArchivedBotsPanel
          bots={archivedBots}
          onClose={() => setArchivedBotsOpen(false)}
          onRestored={(message) => setTeamFeedback({ error: false, text: message })}
        />
      )}
      {!remoteClient && teamLibraryOpen && (
        <TeamLibraryPanel
          returnFocusRef={importReturnRef}
          onClose={() => setTeamLibraryOpen(false)}
          onImported={(result) => {
            setTeamLibraryOpen(false);
            setTeamFeedback({
              error: false,
              text:
                (result.members === 0 && result.presets
                  ? t("sidebar.presetsImported", { count: result.presets })
                  : result.members === 1
                  ? t("sidebar.teamImportedOne")
                  : t("sidebar.teamImportedMany", { count: result.members })) +
                (result.connections ? ` · ${t("sidebar.connectionsToFinish", { count: result.connections })}` : ""),
            });
          }}
        />
      )}
      {!remoteClient && importUrl !== null && <ImportDialog initialUrl={importUrl || undefined} onClose={() => setImportUrl(null)}
        onAdded={(line) => { setImportUrl(null); setTeamFeedback({ error: false, text: line }); }} />}
      {teamFeedback &&
        createPortal(
          <div
            role="status"
            className={cn(
              "fixed bottom-4 left-[calc(var(--rail-beside,0px)_+_1rem)] z-[60] max-w-[300px] rounded-xl border px-3.5 py-2.5 text-[13px] shadow-xl",
              teamFeedback.error
                ? "border-danger/30 bg-card text-danger"
                : "border-hairline/50 bg-card text-ink",
            )}
          >
            <div className="flex items-center gap-3">
              <span>{teamFeedback.text}</span>
              {pendingUndo && (
                <button
                  onClick={() => { setTeamFeedback(null); void pendingUndo(); }}
                  className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
                >
                  {t("common.undo")}
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </aside>
  );
});
