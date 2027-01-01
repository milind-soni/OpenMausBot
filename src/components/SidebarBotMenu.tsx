import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppWindowMac, Archive, ArrowRightLeft, BellDot, Check, CheckCheck, ChevronRight, ClipboardCopy, Copy, Crown, Folder, FolderMinus, FolderOpen, FolderPlus, List, Loader2, MoreHorizontal, Pause, Pencil, Pin, PinOff, Play, SquarePen, Star, TextCursorInput, Trash2, Upload, Users } from "lucide-react";
import { openChatWindow } from "@/lib/chat-popout";
import { isPlaceId } from "@/lib/place-chat";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { isBotHeld, isEveryBotPaused, isPausedHere, setEveryBotPaused, setPaused } from "@/lib/bot-pause";
import { api, openBot, type Bot } from "@/state/store";
import { botWindowThread } from "@/state/thread-navigation";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { cn } from "@/lib/cn";
import { useHeldMenuMotion } from "./MenuMotion";
import { t } from "@/lib/i18n";
import { copyText } from "@/lib/copy-text";
import { allThreadRows, BotDeleteMenuItem, closedThreadRows, useDeleteAllThreads } from "./BotMenuDelete";
import { lacksRuns } from "@/state/held-runs";
import { DemoteDefaultBotItem, HideDefaultBotItem } from "./DefaultBotControls";
import { navigateThreadMenu } from "./BotProjects";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { userBotMenu } from "@/lib/own-team-bot";
import { botShowsUnread } from "@/lib/bot-unread";
import { botUnreadThreadIds, markBotRead } from "@/lib/folder-read";
import { ownerMenuLabel, pickOwnerOf } from "./TeamOwner";
import { mayChangeOwner, mayRename, offersChief, useTeamPeople } from "@/state/team-people";
import { MENU_ITEM, MENU_ITEM_SEPARATOR, MENU_SHEET } from "./menu-recipe";
import { useShowThreads } from "@/lib/thread-preferences";
import { submenuPosition } from "./SidebarPopoverMenu";
import { submenuIntent, type SubmenuIntent } from "@/lib/submenu-intent";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useMoveToMyCloud } from "./MoveToMyCloud";
import { useMoveToPlace } from "./MoveToPlace";
import { moveActions, moveToRows } from "./MoveTo";
import { useMoveToTeam } from "./MoveToTeam";
import type { MenuState } from "./Sidebar";
import { departmentNames, moveBotsToSection, useMayMoveBots } from "./bot-sections";
import { tilePinned } from "@/lib/sidebar-layout";
import { withSidebarMove } from "./sidebar-move";
import { openBotSettings } from "./bot-panel/panel-link";
import { ShortcutHint } from "./ShortcutHint";
import { isArchived } from "./SidebarThreadRow";
import { usePublishChoices } from "./publish-template";
import { openWorkingFolderProblem, useOpenWorkingFolder } from "@/lib/working-folder";

const EMPTY_DEPARTMENTS: string[] = [];
const sameStrings = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

type Flyout = "more" | "move" | "publish" | "place";

export function BotContextMenu({
  menu,
  onClose,
  onArchive,
  onDelete,
  onMoveToSection,
  onNewFolder,
  onNewTaskFolder,
  onRename,
  onNewSection,
  tiles,
}: {
  menu: MenuState | null;
  onClose: () => void;
  onArchive: (bot: Bot) => void;
  onDelete: (bot: Bot) => void;
  onMoveToSection: (botId: string) => void;
  onNewFolder: (botId: string) => void;
  onNewTaskFolder: (botId: string) => void;
  onRename?: (botId: string) => void;
  /** Simple: "New department…" names a department in the sidebar, with this bot in it. */
  onNewSection?: (botId: string) => void;
  /** Where the sidebar draws tiles (Simple, desktop): the main tile's bot, so Pin and Unpin follow the tiles. */
  tiles?: { primary: string | null };
}) {
  const motion = useHeldMenuMotion(menu);
  const simpleMenu = !useAdvancedMode();
  const moreRef = useRef<HTMLButtonElement>(null);
  const moveRef = useRef<HTMLButtonElement>(null);
  const publishRef = useRef<HTMLButtonElement>(null);
  const placeRef = useRef<HTMLButtonElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const hoveredRow = useRef<Element | null>(null);
  const [flyout, setFlyout] = useState<Flyout | null>(null);
  const [moreEngaged, setMoreEngaged] = useState(false);
  const moreIntent = useRef<SubmenuIntent | null>(null);
  moreIntent.current ??= submenuIntent({
    open: (key) => setFlyout(key as Flyout),
    close: () => { setFlyout(null); setMoreEngaged(false); },
    submenuBox: () => flyoutRef.current?.getBoundingClientRect() ?? null,
  });
  const flyoutRows = { more: moreRef, move: moveRef, publish: publishRef, place: placeRef };
  const flyoutRow = (key: Flyout | null) => (key ? flyoutRows[key].current : null);
  const rowFlyout = (row: Element | null): Flyout | null => (row && (Object.keys(flyoutRows) as Flyout[]).find((key) => flyoutRows[key].current === row)) || null;
  const more = moreIntent.current;
  const shown = motion.value;
  const store = useStoreRef();
  const dispatch = useStoreDispatch();
  const { capabilities } = useDesktopCapabilities();
  const { bot, deleting, engine, visibleBotCount, selectedIsBot, onScreen, config } = useStoreSelector((state) => {
    if (!shown) return { bot: undefined, deleting: false, engine: undefined, visibleBotCount: 0, selectedIsBot: false, onScreen: false, config: undefined };
    const found = state.bots.find((b) => b.id === shown.botId);
    return {
      bot: found,
      deleting: found ? state.deletingBots[found.id] === true : false,
      engine: found ? state.instances.find((instance) => instance.instanceId === found.modelSelection.instanceId) : undefined,
      visibleBotCount: state.bots.filter((candidate) => !candidate.hidden).length,
      selectedIsBot: found ? state.selectedId === found.id : false,
      onScreen: found ? state.activeView === "chat" && state.selectedId === found.id : false,
      config: state.config,
    };
  }, sameFields);
  const pinned = bot ? (tiles ? tilePinned(bot, tiles.primary) : Boolean(bot.pinned)) : false;
  const departments = useStoreSelector(
    (state) => (shown ? departmentNames(state) : EMPTY_DEPARTMENTS),
    sameStrings,
  );
  const showThreads = useShowThreads();
  const admin = useOwnerOrAdmin();
  const member = admin === false;
  const mayMove = useMayMoveBots();
  const clearThreads = useDeleteAllThreads(simpleMenu), moveToTeam = useMoveToTeam({ blocked: (candidate) => (candidate.defaultBot ? t("teamMove.blockedDefault", { name: candidate.name }) : candidate.chiefOfStaff ? t("teamMove.blockedChief") : store.state().bots.filter((entry) => !entry.hidden).length <= 1 ? t("teamMove.blockedLast") : undefined) });
  const moveToCloud = useMoveToMyCloud(), moveToPlace = useMoveToPlace();
  const publishChoices = usePublishChoices();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const team = useTeamPeople();
  const menuRef = useRef<HTMLDivElement>(null);
  const latestMenu = useRef(menu);
  useLayoutEffect(() => { latestMenu.current = menu; }, [menu]);
  const readInFlight = useRef(false);
  const [readingBotId, setReadingBotId] = useState<string | null>(null);
  const [readError, setReadError] = useState<{ botId: string; message: string } | null>(null);
  useEffect(() => { setReadError(null); }, [menu?.botId]);
  const [folderProblem, setFolderProblem] = useState<string | null>(null);
  const workingFolder = useOpenWorkingFolder(bot);
  const readAll = async (owner: Bot) => {
    if (readInFlight.current) return;
    readInFlight.current = true;
    setReadingBotId(owner.id);
    setReadError(null);
    const openedMenu = menu;
    try {
      await markBotRead(owner, api, (updated) => dispatch({ type: "botPatched", bot: updated }));
      if (latestMenu.current === openedMenu) onClose();
    } catch (error) {
      const guidance = t("sidebar.bot.markAllReadFailed");
      setReadError({ botId: owner.id, message: error instanceof Error ? `${guidance} ${error.message}` : guidance });
    } finally {
      readInFlight.current = false;
      setReadingBotId(null);
    }
  };
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element || !shown) return;
    const place = () => {
      const { width, height } = element.getBoundingClientRect();
      element.style.top = `${Math.max(8, Math.min(shown.y, window.innerHeight - height - 8))}px`;
      element.style.left = `${Math.max(8, Math.min(shown.x, window.innerWidth - width - 8))}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  });
  // Kept apart from the listeners: onClose is fresh every render, and re-running this would pull focus back to the
  // first item.
  useEffect(() => {
    if (!menu) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    menuRef.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-bot-menu]")) onClose();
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
  useEffect(() => {
    moreIntent.current?.reset();
    hoveredRow.current = null;
    setFlyout(null);
    setMoreEngaged(false);
    setFolderProblem(null);
  }, [menu]);
  useEffect(() => () => moreIntent.current?.reset(), []);
  useLayoutEffect(() => {
    const sheetOut = flyoutRef.current, row = flyoutRow(flyout), sheet = menuRef.current;
    if (!sheetOut || !row || !sheet) return;
    const place = submenuPosition(sheet.getBoundingClientRect(), row.getBoundingClientRect(), { width: sheetOut.offsetWidth, height: sheetOut.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
    sheetOut.style.left = `${place.left}px`;
    sheetOut.style.top = `${place.top}px`;
  });

  if (!motion.shown || !bot || !shown) return <>{clearThreads.dialog}{moveToTeam.dialog}{moveToCloud.dialog}{moveToPlace.dialog}</>;
  const canCoordinate = engine?.capabilities?.agentsMcp === true;
  const archiveBlocked = Boolean(bot.chiefOfStaff) || visibleBotCount <= 1;
  const archiveHint = bot.chiefOfStaff
    ? t("sidebar.bot.archiveBlockedChief")
    : visibleBotCount <= 1
      ? t("sidebar.bot.archiveBlockedLast")
      : undefined;
  const user = userBotMenu(bot, team?.me?.email), ownEdit = Boolean(team) && user.duplicate;
  const ownDelete = () => !team || !user.delete ? []
    : user.delete === "shared" ? [item(<Trash2 size={16} />, t("sidebar.bot.delete"), undefined, { danger: true, disabled: true, hint: t("sidebar.bot.deleteSharedAdminOnly") })]
      : [<BotDeleteMenuItem key="delete" deleting={deleting} className={MENU_ITEM} onClick={() => { onClose(); onDelete(bot); }} />];
  const chiefItem = () => item(
    <Crown size={16} className={bot.chiefOfStaff ? "text-accent" : "text-ink-secondary"} />,
    bot.chiefOfStaff ? t("sidebar.bot.removeChief") : t("sidebar.bot.makeChief"),
    () => dispatch({ type: "updateBot", botId: bot.id, patch: { chiefOfStaff: !bot.chiefOfStaff } }),
    member ? { disabled: true, hint: t("sidebar.bot.chiefAdminOnly") }
      : { disabled: !bot.chiefOfStaff && !canCoordinate, hint: !bot.chiefOfStaff && !canCoordinate ? t("sidebar.bot.chiefNeedsEngine") : undefined },
  );
  const openForSettings = () => {
    if (selectedIsBot) dispatch({ type: "select", id: bot.id });
    else openBot(dispatch, bot, showThreads);
  };
  const item = (
    icon: React.ReactNode,
    label: string,
    onClick?: () => void,
    opts?: { danger?: boolean; disabled?: boolean; hint?: string; keepOpen?: boolean; trailing?: React.ReactNode },
  ) => (
    <button
      key={label}
      type="button"
      role="menuitem"
      disabled={opts?.disabled}
      onClick={() => {
        onClick?.();
        if (!opts?.keepOpen) onClose();
      }}
      title={opts?.hint}
      className={cn(
        MENU_ITEM,
        opts?.danger ? "text-danger" : "text-ink",
        opts?.disabled ? "cursor-default opacity-40" : "hover:bg-menu-hover",
      )}
    >
      {icon}
      {label}
      {opts?.trailing && <span className="ms-auto">{opts.trailing}</span>}
    </button>
  );
  const divider = (key: string) => <div key={key} role="separator" className={MENU_ITEM_SEPARATOR} />;
  // This computer's chat, on a desktop that opens one in a window of its own: the conversation the bot's row opens.
  const openWindow = remoteClient || isPlaceId(bot.id) ? null : openChatWindow(capabilities);
  const openInWindow = () => openWindow ? item(
    <AppWindowMac size={16} className="text-ink-secondary" />,
    t("sidebar.bot.openWindow"),
    () => openWindow(botWindowThread(bot, showThreads, onScreen), bot.id),
  ) : null;
  // The menu stays until the folder is open, so a folder that isn't there can say so where it was asked for.
  const openFolder = async () => {
    const openedMenu = menu;
    const result = await workingFolder.open();
    if (latestMenu.current !== openedMenu) return;
    if (result === "opened") onClose();
    else setFolderProblem(openWorkingFolderProblem(result));
  };
  const openFolderItem = workingFolder.shown && admin === true
    ? item(<Folder size={16} className="text-ink-secondary" />, t("sidebar.bot.openWorkingFolder"), () => { void openFolder(); }, { keepOpen: true })
    : null;
  const folderProblemNote = folderProblem && <p key="folder-problem" role="alert" className="px-2 py-1.5 text-[12px] text-danger">{folderProblem}</p>;

  // Only the owner or an admin pauses; a bot paused with its department is resumed from the department's menu.
  const pausedHere = isPausedHere(config, "bot", bot.id), everyBotPaused = isEveryBotPaused(config);
  const pause = admin !== true ? null : item(pausedHere ? <Play size={16} className="text-ink-secondary" /> : <Pause size={16} className="text-ink-secondary" />,
    t(pausedHere ? "pause.resumeBot" : "pause.pauseBot"),
    () => { void setPaused("bot", bot.id, !pausedHere).catch((error: unknown) => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) })); },
    !pausedHere && isBotHeld(config, bot.id) ? { disabled: true, hint: t(everyBotPaused ? "pause.byAll" : "pause.byDepartment") } : undefined);
  const pauseAll = admin !== true ? null : item(everyBotPaused ? <Play size={16} className="text-ink-secondary" /> : <Pause size={16} className="text-ink-secondary" />,
    t(everyBotPaused ? "pause.resumeAll" : "pause.pauseAll"),
    () => { void setEveryBotPaused(!everyBotPaused).catch((error: unknown) => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) })); });

  const newThreadHint = selectedIsBot ? <ShortcutHint id="new-thread" /> : undefined;

  const showFlyout = (key: Flyout, focus: boolean) => {
    more.openNow(key);
    if (focus) requestAnimationFrame(() => flyoutRef.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus());
  };
  const flyoutButton = (key: Flyout, ref: React.RefObject<HTMLButtonElement | null>, icon: React.ReactNode, label: string) => (
    <button
      key={key}
      ref={ref}
      type="button"
      role="menuitem"
      data-bot-menu-more={key === "more" ? "" : undefined}
      data-bot-menu-move={key === "move" ? "" : undefined}
      data-bot-menu-publish={key === "publish" ? "" : undefined}
      data-bot-menu-place={key === "place" ? "" : undefined}
      aria-haspopup="menu"
      aria-expanded={flyout === key}
      onClick={(event) => (flyout === key ? more.closeNow() : showFlyout(key, event.detail === 0))}
      onKeyDown={(event) => {
        if (event.key !== "ArrowRight") return;
        event.preventDefault();
        showFlyout(key, true);
      }}
      className={cn(MENU_ITEM, "text-ink hover:bg-menu-hover", flyout === key && moreEngaged && "bg-menu-active")}
    >
      {icon}
      <span className="flex-1">{label}</span>
      <ChevronRight size={15} aria-hidden="true" className="text-ink-secondary rtl:-scale-x-100" />
    </button>
  );
  const publishItems = publishChoices(bot).map((choice) => item(<span className="flex text-ink-secondary">{choice.icon}</span>, choice.label, choice.onSelect));
  const publishRow = publishItems.length ? flyoutButton("publish", publishRef, <Upload size={16} className="text-ink-secondary" />, t("template.publish")) : null;
  // With moves between places on, one "Move to" lists every place this bot can go (today's Move to My Cloud among them),
  // and while it is on its way, Try again and Cancel take its place. Off, Move to My Cloud is where it always was.
  const placeRows = moveToRows({ bot, toCloud: moveToCloud, toPlace: moveToPlace, onPicked: onClose });
  const placeEntry = moveToPlace.on ? [...moveActions(moveToPlace.move(bot)).map((action) => item(action.icon, action.label, action.run)),
    placeRows.length ? flyoutButton("place", placeRef, <ArrowRightLeft size={16} className="text-ink-secondary" />, t("placeMove.moveTo")) : null] : [];
  const flatMoves = moveToPlace.on ? [] : [...moveToCloud.items(bot, item), ...moveToPlace.items(bot, item)];
  const flyoutPointer = {
    onPointerOver: (event: React.PointerEvent) => {
      const row = event.target instanceof Element ? event.target.closest('[role="menuitem"]') : null;
      if (!row || row === hoveredRow.current) return;
      const left = rowFlyout(hoveredRow.current);
      if (left) more.leaveRow(left);
      hoveredRow.current = row;
      const key = rowFlyout(row);
      more.enterRow(key ?? "row", key !== null, { x: event.clientX, y: event.clientY });
    },
    onPointerMove: (event: React.PointerEvent) => more.move({ x: event.clientX, y: event.clientY }, flyoutRow(flyout)?.contains(event.target as Node) === true),
    onPointerLeave: () => {
      const left = rowFlyout(hoveredRow.current);
      if (left) more.leaveRow(left);
      hoveredRow.current = null;
      more.leaveMenu();
    },
  };
  const flyoutSheet = (rows: Partial<Record<Flyout, React.ReactNode[]>>) => flyout && createPortal(
    <div
      ref={flyoutRef}
      data-bot-menu
      data-bot-menu-flyout={flyout}
      data-sidebar
      role="menu" data-look="menu"
      aria-label={flyout === "more" ? t("sidebar.bot.more") : flyout === "move" ? t("sidebar.bot.moveToSection") : flyout === "place" ? t("placeMove.moveTo") : t("template.publish")}
      onPointerEnter={() => { more.enterSubmenu(); setMoreEngaged(true); }}
      onPointerLeave={() => setMoreEngaged(false)}
      onFocus={() => setMoreEngaged(true)}
      onBlur={(event) => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setMoreEngaged(false); }}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          const row = flyoutRow(flyout);
          more.closeNow();
          row?.focus();
          return;
        }
        navigateThreadMenu(event);
      }}
      style={{ top: shown.y, left: shown.x }}
      className={cn("fixed z-40 max-h-[calc(100dvh-16px)] w-max min-w-[180px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain", MENU_SHEET)}
    >
      {rows[flyout]}
    </div>,
    document.body,
  );

  if (simpleMenu) {
    const copyId = item(<ClipboardCopy size={16} className="text-ink-secondary" />, t("sidebar.copyConversationId"), () => { void copyText(bot.threadId); });
    const current = bot.section?.trim() ?? "";
    const moveItems = [
      ...departments.map((name) => item(
        <span className="flex size-4 shrink-0 items-center justify-center">{name === current && <Check size={15} className="text-accent" />}</span>,
        name, () => moveBotsToSection(dispatch, [bot.id], name), { disabled: name === current },
      )),
      ...(departments.length ? [divider("move-new")] : []),
      ...(onNewSection ? [item(<FolderPlus size={16} className="text-ink-secondary" />, t("sidebar.section.newContext"), () => onNewSection(bot.id))] : []),
      ...(current ? [item(<FolderMinus size={16} className="text-ink-secondary" />, t("sidebar.section.removeFromDepartment"), () => moveBotsToSection(dispatch, [bot.id], ""))] : []),
    ];
    const moveToSection = mayMove ? flyoutButton("move", moveRef, <FolderPlus size={16} className="text-ink-secondary" />, t("sidebar.bot.moveToSection")) : null;
    const rename = onRename && (team ? mayRename(bot, team) : !config?.team) && item(<TextCursorInput size={16} className="text-ink-secondary" />, t("sidebar.bot.rename"), () => onRename(bot.id));
    const editProfile = item(<Pencil size={16} className="text-ink-secondary" />, t("sidebar.bot.simple.editProfile"), () => {
      openForSettings();
      if (!store.state().settingsOpen) dispatch({ type: "toggleSettings", open: true });
    });
    const owner = team && mayChangeOwner(bot, team) ? item(<Users size={16} className="text-ink-secondary" />, ownerMenuLabel(bot, team), () => pickOwnerOf(bot, team, shown)) : null;
    const rows = member ? [] : allThreadRows(bot), unheld = !member && lacksRuns(bot);
    const threadDeletes = [
      ...(rows.length + (unheld ? 1 : 0) >= 2 ? [item(<Trash2 size={16} />, t("task.deleteAllConversations"), () => clearThreads.ask(bot.id), { danger: true })] : []),
      ...(unheld || closedThreadRows(rows).length > 0 ? [item(<Trash2 size={16} />, t("task.deleteClosedConversations"), () => clearThreads.ask(bot.id, "closed"), { danger: true })] : []),
    ];
    const deleteAll = threadDeletes.length > 0 ? [divider("more-threads"), ...threadDeletes] : [];
    const readState = readingBotId === bot.id || botShowsUnread(bot)
      ? item(
        readingBotId === bot.id ? <Loader2 size={16} className="animate-spin text-ink-secondary" /> : <CheckCheck size={16} className="text-ink-secondary" />,
        readingBotId === bot.id ? t("sidebar.bot.markingAllRead") : t("sidebar.bot.simple.markRead"),
        () => { void readAll(bot); },
        { disabled: readingBotId !== null, keepOpen: true },
      )
      : item(<BellDot size={16} className="text-ink-secondary" />, t("sidebar.bot.simple.markUnread"), () => dispatch({ type: "markUnread", botId: bot.id }));
    const moreItems = remoteClient ? [editProfile, owner, copyId, ...deleteAll] : [
      editProfile,
      openFolderItem,
      pause,
      pauseAll,
      offersChief(bot, team) ? chiefItem() : null,
      member && !ownEdit ? null : item(<Copy size={16} className="text-ink-secondary" />, t("sidebar.bot.duplicate"), () => dispatch({ type: "duplicateBot", botId: bot.id })),
      owner,
      ...moveToTeam.items(bot, item),
      ...flatMoves,
      copyId,
      openInWindow(),
      ...deleteAll,
    ];
    // Simple view hides the thread list: start one, see them all (the panel's Threads page), and choose the one it opens.
    const newThread = bot.yourAccess === "view" ? null : item(<SquarePen size={16} className="text-ink-secondary" />, t("task.newShort"), () => dispatch({ type: "newTask", botId: bot.id }), { trailing: newThreadHint });
    const viewThreads = item(<List size={16} className="text-ink-secondary" />, t("sidebar.bot.simple.viewThreads"), () => {
      openForSettings();
      openBotSettings(dispatch, "history", { botId: bot.id, page: "threads" });
    });
    const openTask = selectedIsBot ? bot.tasks?.find((task) => task.threadId === bot.threadId) : undefined;
    const setMain = remoteClient || admin !== true || !openTask || openTask.routineRunId || openTask.private || isArchived(openTask) ? null : item(
      <Star size={16} className="text-ink-secondary" />, t("sidebar.bot.simple.setMainThread"),
      () => dispatch({ type: "updateBot", botId: bot.id, patch: { mainThreadChoice: bot.threadId } }),
      bot.mainThreadId === bot.threadId ? { disabled: true, hint: t("sidebar.bot.simple.isMainThread") } : undefined,
    );
    const threads = [divider("threads"), newThread, viewThreads, setMain];
    const moreRow = flyoutButton("more", moreRef, <MoreHorizontal size={16} className="text-ink-secondary" />, t("sidebar.bot.more"));
    const leave = bot.defaultBot ? [<HideDefaultBotItem key="hide" bot={bot} onDone={onClose} className={MENU_ITEM} />, ...(member ? [] : [<DemoteDefaultBotItem key="demote" bot={bot} onDone={onClose} className={MENU_ITEM} />])] : member ? ownDelete() : [
      item(<Archive size={16} className="text-ink-secondary" />, t("sidebar.bot.archive"), () => onArchive(bot), { disabled: archiveBlocked, hint: archiveHint }),
      <BotDeleteMenuItem key="delete" deleting={deleting} className={MENU_ITEM} onClick={() => { onClose(); onDelete(bot); }} />,
    ];
    return <>{clearThreads.dialog}{moveToTeam.dialog}{moveToCloud.dialog}{moveToPlace.dialog}{createPortal(
      <div
        ref={menuRef}
        data-bot-menu
        data-sidebar
        role="menu" data-look="menu"
        aria-label={t("sidebar.bot.actions", { name: bot.name })}
        onKeyDown={navigateThreadMenu}
        {...flyoutPointer}
        style={{ top: shown.y, left: shown.x }}
        className={cn("fixed z-40 max-h-[calc(100dvh-16px)] w-max min-w-[198px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain", MENU_SHEET, motion.className)} {...motion.exitProps}
      >
        {remoteClient ? [moveToSection, ...threads, ...(rename ? [divider("rename"), rename] : []), divider("copy"), publishRow, moreRow] : [
          item(
            pinned ? <PinOff size={16} className="text-ink-secondary" /> : <Pin size={16} className="text-ink-secondary" />,
            pinned ? t("sidebar.bot.unpin") : t("sidebar.bot.pin"),
            () => withSidebarMove(() => dispatch({ type: "updateBot", botId: bot.id, patch: { pinned: !pinned } })),
          ),
          moveToSection,
          ...placeEntry,
          readState,
          ...threads,
          ...(rename ? [divider("rename"), rename] : []),
          divider("copy"),
          publishRow,
          moreRow,
          ...(leave.length ? [divider("leave"), ...leave] : []),
        ]}
        {readError?.botId === bot.id && <p role="alert" className="px-2 py-1.5 text-[12px] text-danger">{readError.message}</p>}
      </div>,
      document.body,
    )}{flyoutSheet({ more: [...moreItems, folderProblemNote], move: moveItems, publish: publishItems, place: placeRows })}</>;
  }

  return <>{clearThreads.dialog}{moveToTeam.dialog}{moveToCloud.dialog}{moveToPlace.dialog}{createPortal(
    <div
      ref={menuRef}
      data-bot-menu
      data-sidebar
      role="menu" data-look="menu"
      aria-label={t("sidebar.bot.actions", { name: bot.name })}
      onKeyDown={navigateThreadMenu}
      {...flyoutPointer}
      style={{ top: shown.y, left: shown.x }}
      className={cn("fixed z-40 max-h-[calc(100dvh-16px)] w-max min-w-[198px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain [&>button]:touch:min-h-10 [&>button]:whitespace-normal [&>button>svg]:shrink-0", MENU_SHEET, motion.className)} {...motion.exitProps}
    >
      {showThreads && <>
        {item(<SquarePen size={16} className="text-ink-secondary" />, t("task.newShort"), () => dispatch({ type: "newTask", botId: bot.id }), { trailing: newThreadHint })}
        {admin && item(<FolderOpen size={16} className="shrink-0 text-ink-secondary" />, t("task.folder.new"), () => onNewTaskFolder(bot.id))}
        {item(<FolderPlus size={16} className="text-ink-secondary" />, t("folder.new"), () => onNewFolder(bot.id))}
      </>}
      {showThreads && divider("threads")}
      {team && mayChangeOwner(bot, team) && item(<Users size={16} className="text-ink-secondary" />, ownerMenuLabel(bot, team), () => pickOwnerOf(bot, team, shown))}
      {remoteClient ? [
        mayMove && item(<FolderPlus size={16} className="text-ink-secondary" />, t("sidebar.bot.moveToSection"), () => {
          onClose();
          onMoveToSection(bot.id);
        }),
        item(<Pencil size={16} className="text-ink-secondary" />, t("sidebar.bot.editProfile"), () => {
          openForSettings();
          if (!store.state().settingsOpen) dispatch({ type: "toggleSettings", open: true });
        }),
        publishRow,
        item(<ClipboardCopy size={16} className="text-ink-secondary" />, t("sidebar.copyConversationId"), () => {
          void copyText(bot.threadId);
        }),
      ] : [
        item(
          pinned ? <PinOff size={16} className="text-ink-secondary" /> : <Pin size={16} className="text-ink-secondary" />,
          pinned ? t("sidebar.bot.unpin") : t("sidebar.bot.pin"),
          () => withSidebarMove(() => dispatch({ type: "updateBot", botId: bot.id, patch: { pinned: !pinned } })),
        ),
        offersChief(bot, team) ? chiefItem() : null,
        mayMove && item(<FolderPlus size={16} className="text-ink-secondary" />, t("sidebar.bot.moveToSection"), () => {
          onClose();
          onMoveToSection(bot.id);
        }),
        item(<BellDot size={16} className="text-ink-secondary" />, t("sidebar.bot.markUnread"), () =>
          dispatch({ type: "markUnread", botId: bot.id }),
        ),
        item(
          readingBotId === bot.id ? <Loader2 size={16} className="animate-spin text-ink-secondary" /> : <CheckCheck size={16} className="text-ink-secondary" />,
          readingBotId === bot.id ? t("sidebar.bot.markingAllRead") : t("sidebar.bot.markAllRead"),
          () => { void readAll(bot); },
          { disabled: readingBotId !== null || botUnreadThreadIds(bot).length === 0, keepOpen: true },
        ),
        divider("d1"),
        item(<Pencil size={16} className="text-ink-secondary" />, t("sidebar.bot.editProfile"), () => {
          openForSettings();
          if (!store.state().settingsOpen) dispatch({ type: "toggleSettings", open: true });
        }),
        openFolderItem,
        (!member || ownEdit) && item(<Copy size={16} className="text-ink-secondary" />, t("sidebar.bot.duplicate"), () =>
          dispatch({ type: "duplicateBot", botId: bot.id }),
        ),
        pause,
        pauseAll,
        divider("d2"),
        publishRow,
        item(<ClipboardCopy size={16} className="text-ink-secondary" />, t("sidebar.copyConversationId"), () => {
          void copyText(bot.threadId);
        }),
        openInWindow(),
        divider("d3"), ...moveToTeam.items(bot, item), ...flatMoves, ...placeEntry,
        ...(bot.defaultBot ? [<HideDefaultBotItem key="hide" bot={bot} onDone={onClose} className={MENU_ITEM} />, ...(member ? [] : [<DemoteDefaultBotItem key="demote" bot={bot} onDone={onClose} className={MENU_ITEM} />])] : member ? ownDelete() : [
          item(<Archive size={16} className="text-ink-secondary" />, t("sidebar.bot.archive"), () => onArchive(bot), { disabled: archiveBlocked, hint: archiveHint }),
          <BotDeleteMenuItem key="delete" deleting={deleting} className={MENU_ITEM} onClick={() => { onClose(); onDelete(bot); }} />,
        ]),
      ]}
      {!member && divider("thread-removal")}
      {!member && item(<Trash2 size={16} />, t("task.deleteAll"), () => clearThreads.ask(bot.id), { danger: true })}
      {!member && (lacksRuns(bot) || closedThreadRows(allThreadRows(bot)).length > 0) && item(<Trash2 size={16} />, t("task.deleteClosed"), () => clearThreads.ask(bot.id, "closed"), { danger: true })}
      {folderProblemNote}
      {readError?.botId === bot.id && <p role="alert" className="px-2 py-1.5 text-[12px] text-danger">{readError.message}</p>}
    </div>,
    document.body,
  )}{flyoutSheet({ publish: publishItems, place: placeRows })}</>;
}
