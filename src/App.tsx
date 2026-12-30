import { CliUpdatesProvider } from "./components/CliUpdateState";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, Loader2, Menu } from "lucide-react";
import { CLOUD_LINK_SETTINGS, openBot, StoreProvider } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { nextShortcutBot, shortcutBots, shownBotIds } from "@/lib/sidebar-shortcut-order";
import { useShowThreads } from "@/lib/thread-preferences";
import { useWelcomeViewer } from "@/components/onboarding/welcome-viewer";
import { PageViewerContext } from "@/lib/cloud-sign-in";
import {
  LazyAppNotices, LazyCliUpdateCorner, LazyConversationShareDialogs, LazyFirstConversationTour, LazyGuidedTour,
  LazyMausBotWelcome, LazyPublishTemplateHost, LazyTeamFirstRun, LazyWelcomeGate,
} from "@/components/lazy-overlays";
import { NewBotNameHost } from "@/components/NewBotName";
import { CloudTimeZoneSync } from "@/components/CloudTimeZone";
import { cloudSignInDue, noEnginesDue, spotlightsQuiet, workedEarlier, type WelcomeViewer } from "@/lib/onboarding";
import { LiveCallHost } from "@/components/LiveCallHost";
import { ThreadRefsProvider } from "@/components/ThreadRefs";
import { initAnalytics } from "@/lib/analytics";
import { serverPrivacyArrived } from "@/lib/usage-data";
import { useAutomationsSeenOnLeave } from "@/lib/use-automations-seen";
import { useAppLoadSignal } from "@/lib/app-load";
import { cloudAccountBridge, openCloudOnWeb } from "@/lib/cloud-add-web";
import { parseComputerHelp } from "@/lib/computer-control";
import { viewerClosedRelease } from "@/components/computer-takeover";
import { Sidebar } from "@/components/Sidebar";
import { SidebarLinksLayer } from "@/components/SidebarLinksLayer";
import { TeamStrip } from "@/components/team/TeamStrip"; import { ROUND_BUTTON } from "@/components/team/look";
import { TeamSheets } from "@/components/team/TeamSheets";
import { TeamSidebar } from "@/components/team/TeamSidebar";
import { TeamBotDirectory } from "@/components/TeamBotDirectory";
import { DirectMessages } from "@/components/DirectMessages";
import { ChatView } from "@/components/ChatView";
import { HandoffExchangeHost } from "@/components/HandoffExchange";
import { useRoomFeed } from "@/components/room-feed/use-room-feed";
import { useFeedThreadFull } from "@/components/room-feed/feed-fit";
import { PHONE_LAYOUT, SIDEBAR_AND_BOT_PANEL_FIT, SIDEBAR_AND_NARROW_PANEL_FIT, SIDEBAR_AND_PANEL_FIT, SIDEBAR_INLINE, TOUCH_SCREEN, TWO_SIDE_PANELS_FIT, useMediaQuery } from "@/lib/use-media-query";
import { anySidePanel, panelsMovingSidebar, sidebarFoldsForPanel, sidePanelFloats, type OpenSidePanels } from "@/lib/sidebar-fold";
import { preloadConnectedApps } from "@/lib/connected-apps";
import {
  ActivityPanel, AnnouncementsPage, BotSettingsDialog, CloudAddDialog, ComputerPanel, FilesView, InboxPanel, InspectorPanel, KeyboardShortcutsModal, LocalVmWorkspace,
  PluginsPanel, preloadScreens, PublishedAppsPage, RemoteAgentSettingsPanel, SkillBurgersPage, SkillsFinderPage, RemoteDesktopPanel, RoomPanel, SettingsModal, TeamFilesPage, TeamMapPage, TriggersPage,
} from "@/components/lazy-screens";
import {
  AppsPage, CloudEngineSignIn, CloudIntent, CloudWelcome, ForkPanel, GroupView, MemberApps, NoEngines, preloadTeamViews, RoomFeedView, TeamPage, TeamWelcome, WebPanelPage, WorkPanel,
} from "@/components/lazy-views";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useLayoutKnown } from "@/lib/layout-known";
import { closeRoomPanel, useRoomPanelShown } from "@/lib/room-panel";
import { closeAppPreview, useAppPreview } from "@/lib/app-preview";
import { closeFilePreview, previewHoldsChatSide, useFilePreview } from "@/lib/file-preview";
import { WorkspaceBackupRecovery } from "@/components/WorkspaceBackupRecovery";
import { NotificationRail, NotificationsPanel } from "@/components/NotificationsPanel";
import { useNotificationFeed } from "@/lib/notification-preferences";
import { shareNotificationChoices } from "@/lib/notify";
import { UpdateBanner } from "@/components/UpdateBanner";
import { CliLoginCard } from "@/components/CliLoginCard";
import { ExtensionLoginCard } from "@/components/ExtensionLoginCard";
import { AppGrantNotice } from "@/components/AppGrantPrompt";
import { BotLimitPopup } from "@/components/BotLimitPopup";
import { CloudAsleepStrip } from "@/components/CloudAsleepStrip";
import { LiveConnectionStrip } from "@/components/LiveConnectionStrip";
import { CloudSendStrip } from "@/components/CloudSendStrip";
import { HomeLine } from "@/components/HomeLine";
import { useTeamChats } from "@/state/team-chats";
import { useDirectChats } from "@/state/direct-chats";
import { useTeamListReady } from "@/state/team-list-ready";
import { useTeamLook, useTeamShell } from "@/lib/team-shell"; import { useTeamRule } from "@/lib/team-rules";
import { needsYouVersion, useTeamPeopleLoader } from "@/state/team-people";
import { newChatBot } from "@/state/new-chat";
import { useTeamPresence } from "@/state/team-presence";
import { closeInbox, inboxVersion, useInboxLoader, useInboxPanel, useInboxReady } from "@/state/inbox";
import { RailFootRelay } from "@/components/RailFoot";
import { NewLocalFromMenu } from "@/components/PlaceAddSheet";
import { CloudHowTo } from "@/components/CloudHowTo";
import { DesktopCapabilitiesProvider, useCaptionChrome, useDesktopCapabilities, WindowDragStrip, windowFramed } from "@/components/DesktopCapabilities";
import { WindowCaptionButtons } from "@/components/WindowCaptionButtons";
import { WindowFrameBar } from "@/components/WindowFrameBar";
import { EdgePull } from "@/components/EdgePull";
import { cn } from "@/lib/cn";
import { cloudIntentDue, cloudIntentShown, useCloudIntent } from "@/lib/cloud-intent";
import { CloudSetup } from "@/components/CloudSetup";
import { invitedToTeam, teamWelcomeDue, useTeamWelcomeRecord } from "@/lib/team-welcome";
import { WelcomeKeeper } from "@/components/cloud-welcome/WelcomeKeeper";
import { cloudFirstRun, cloudWelcomeVisible, useCloudWelcome } from "@/lib/cloud-welcome";
import { engineReady } from "@/components/EngineLibrary";
import { CommandPalette } from "@/components/CommandPalette";
import { t } from "@/lib/i18n";
import { botCycleStep, isFocusComposerShortcut, shouldOpenKeyboardShortcuts, viewHistoryStep } from "@/lib/keyboard-shortcuts"; import { stepViewHistory, useRecordViewHistory } from "@/hooks/use-view-history";
import { isStartFreshShortcut, startFreshRefusal } from "@/lib/start-fresh";
import { useThreadCycleKeys } from "@/components/thread-cycle";
import { usePanelKeys } from "@/hooks/use-panel-keys";
import { useAppsPage } from "@/hooks/use-apps-page";
import { effectiveLanguage, useLanguageChoice, usePageLanguage } from "@/lib/language-preference";
import { botUnreadCount, showBrowserUnread } from "@/lib/bot-unread";
import { phonePairingSettingsAction, takePhonePairingRequest } from "@/lib/phone-pairing"; import { useConnectLink } from "@/lib/use-connect-link";
import { isSettingsPage } from "@/components/settings/settings-pages";
import { useBotListDrawer, useFocusPastList } from "@/hooks/use-bot-list-drawer";
import { useSwitchHold } from "@/hooks/use-switch-hold";
import { usePrefetchedSwitch, useReadAhead } from "@/state/use-thread-prefetch";
import { PhoneBack } from "@/hooks/use-phone-back";
import { useRememberedSidePanel } from "@/hooks/use-remembered-side-panel";
import { closeSidePanels } from "@/lib/page-open";
import { phoneBackStep, phoneBackSteps } from "@/lib/phone-back";
import { useDesktopNotificationOpens, useExternalChatLinks } from "@/hooks/use-external-chat-links"; import { useNewBotFromOtherPlace } from "@/lib/places-together"; import { isPlaceId } from "@/lib/place-chat"; import { PlaceChatKeeper } from "@/components/PlacedBotMenu"; import { PlacedBotPanel } from "@/components/PlacedBotPanel";
import { useUsageSnapshot } from "@/hooks/use-usage-snapshot";
import { useReadShownChatOnFocus } from "@/hooks/use-read-shown-chat";
import { usePresence } from "@/hooks/use-presence"; import { useFeature } from "@/lib/use-feature";
import { ChatNotice } from "@/components/ChatErrorBanner";
import { loadingLine } from "@/lib/app-loading";
import { useAiSwitchKeeper } from "@/lib/ai-switch";
import { followKeptAnswers } from "@/lib/kept-answers";
import { useSessionEnded } from "@/lib/session-ended";
import { PairPage } from "./pair/PairPage";
import { AppPreviewPanel } from "@/components/published-apps/AppPreviewPanel";
import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { refreshPublishedApps } from "@/lib/own-published-apps";
import { serverFetch } from "@/lib/relay-server";
import { followUnsentSender } from "@/lib/unsent-sender";
import { replaceUrl } from "@/lib/replace-url";
import { ownChatFailedToOpen, ownChatWaitEnded, popoutAddress, popoutChat } from "@/lib/chat-popout";
import { productName } from "@/lib/brand";
import { api } from "@/state/api";

function Shell({ viewer }: { viewer: WelcomeViewer | null }) {
  const store = useStoreRef();
  const dispatch = store.dispatch;
  const popout = popoutAddress();
  const {
    config, bots, groups, notifications, forkPanel, hydrated, connected, cloudAdd,
    activeView, directPeer, selectedId, newChat, pluginsOpen, settingsOpen, notificationsOpen,
    computerOpen, inspectorOpen, activityOpen, routinesFocus, instances,
    shortcutsOpen, webPanelId, appSettingsOpen, notice, skillsFinder,
  } = useStoreSelector((s) => ({
    config: s.config,
    bots: s.bots,
    groups: s.groups,
    notifications: s.notifications,
    forkPanel: s.forkPanel,
    hydrated: s.hydrated,
    connected: s.connected,
    cloudAdd: s.cloudAdd,
    activeView: s.activeView, directPeer: s.directPeer,
    skillsFinder: s.skillsFinder,
    selectedId: s.selectedId,
    newChat: s.newChat,
    pluginsOpen: s.pluginsOpen,
    settingsOpen: s.settingsOpen,
    notificationsOpen: s.notificationsOpen,
    computerOpen: s.computerOpen,
    inspectorOpen: s.inspectorOpen,
    activityOpen: s.activityOpen,
    routinesFocus: s.routinesFocus,
    instances: s.instances,
    shortcutsOpen: s.shortcutsOpen,
    webPanelId: s.webPanelId,
    appSettingsOpen: s.appSettingsOpen,
    notice: s.notice,
  }), sameFields);
  useRecordViewHistory({ activeView, selectedId, bots, groups, webPanelId, newChat, forkPanel, config }, dispatch);
  const shell = useTeamShell(), layoutKnown = useLayoutKnown(config);
  useTeamLook(shell);
  useTeamChats(config, shell);
  const listReady = useTeamListReady(shell, config?.team?.id ?? "");
  const directs = useDirectChats();
  const needsYou = needsYouVersion(bots, groups, notifications);
  useTeamPeopleLoader(config, needsYou);
  useInboxLoader(`${inboxVersion(bots) ?? ""}|${needsYou}`);
  useEffect(() => { refreshPublishedApps(); }, []);
  const inboxReady = useInboxReady();
  const inboxPanel = useInboxPanel();
  const inboxShown = inboxPanel.open && (shell || inboxReady);
  // A Switch AI pick lands once its stopped turn's chat is idle, wherever the person is by then.
  useAiSwitchKeeper({ bots, groups, sidePanel: forkPanel, dispatch });
  const showThreads = useShowThreads();
  const { capabilities } = useDesktopCapabilities();
  const captionChrome = useCaptionChrome();
  const unreadCount =
    bots.filter((bot) => !bot.hidden && !isPlaceId(bot.id)).reduce((sum, bot) => sum + botUnreadCount(bot), 0) +
    groups.filter((group) => group.unread).length + directs.filter((direct) => direct.unread).length;
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const twoSidePanelsFit = useMediaQuery(TWO_SIDE_PANELS_FIT, true);
  const sidebarAndPanelFit = useMediaQuery(SIDEBAR_AND_PANEL_FIT, true);
  const sidebarAndNarrowPanelFit = useMediaQuery(SIDEBAR_AND_NARROW_PANEL_FIT, true);
  const sidebarAndBotPanelFit = useMediaQuery(SIDEBAR_AND_BOT_PANEL_FIT, true);
  const sidebarInline = useMediaQuery(SIDEBAR_INLINE, false), roomFeed = useRoomFeed(groups.find((candidate) => candidate.id === selectedId));
  useEffect(() => {
    if (!sidebarInline && forkPanel && !roomFeed) dispatch({ type: "closeForkPanel" });
  }, [sidebarInline, forkPanel, roomFeed, dispatch]);
  useRememberedSidePanel({ activeView, computerOpen, inspectorOpen, appSettingsOpen }, dispatch, { enabled: sidebarInline, inspector: !remoteClient });
  useEffect(() => {
    if (!window.ogb?.environments) return;
    const open = (computerId?: string | null) => {
      if (computerId) {
        const target = new URL(window.location.href);
        target.searchParams.set("share-computer", computerId);
        replaceUrl(`${target.pathname}${target.search}${target.hash}`);
      }
      dispatch({ type: "toggleAppSettings", open: true, section: "desktopWorkspaces" });
    };
    const url = new URL(window.location.href);
    const requestedSettings = url.searchParams.get("desktop-settings");
    const cloud = ["cloud", "cloud-settings", "cloud-add", "cloud-add-howto"].includes(requestedSettings ?? "");
    if (requestedSettings === "workspaces" || (requestedSettings === "organization" && window.ogb.organization && !remoteClient) ||
      (cloud && window.ogb.cloudAccount && !remoteClient)) {
      url.searchParams.delete("desktop-settings");
      replaceUrl(`${url.pathname}${url.search}${url.hash}`);
      if (requestedSettings === "organization") dispatch({ type: "toggleAppSettings", open: true, section: "organization" });
      else if (requestedSettings === "cloud") dispatch(CLOUD_LINK_SETTINGS);
      else if (requestedSettings === "cloud-settings") dispatch({ type: "toggleAppSettings", open: true, section: "cloudAccount" });
      else if (requestedSettings === "cloud-add" || requestedSettings === "cloud-add-howto") dispatch({ type: "openCloudAdd", source: requestedSettings === "cloud-add" ? "app_menu" : "app_howto" });
      else open();
    }
    return window.ogb.environments.onOpenSettings?.(open);
  }, [dispatch]);
  useEffect(() => {
    const rest = takePhonePairingRequest(window.location.href);
    if (rest === null) return;
    replaceUrl(rest);
    dispatch(phonePairingSettingsAction());
  }, [dispatch]);
  useConnectLink(dispatch, config);
  const finderBack = useRef<((leaving?: boolean) => void) | null>(null);
  const dismissFinder = useCallback((leaving?: boolean) => {
    if (finderBack.current) finderBack.current(leaving);
    else dispatch({ type: "closeSkills" });
  }, [dispatch]);
  const leaveFinder = useCallback(() => dismissFinder(true), [dismissFinder]);
  useExternalChatLinks({ hydrated, read: store.state }, dispatch, leaveFinder);
  useDesktopNotificationOpens({ hydrated, read: store.state }, dispatch, leaveFinder);
  useEffect(() => shareNotificationChoices(), []);
  useNewBotFromOtherPlace(hydrated === true, useCallback(() => dispatch({ type: "newBot" }), [dispatch]));
  usePresence({ hydrated, language: config?.language, read: store.state }, dispatch);
  usePageLanguage(effectiveLanguage(useLanguageChoice(), config?.language), true);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Stays mounted once opened: a Cloud bought in it can arrive after the sheet is closed.
  const cloudAddOpened = useRef(false);
  cloudAddOpened.current ||= Boolean(cloudAdd && cloudAccountBridge());
  // A layout effect runs inside the tap that asked, so a browser lets it open a tab.
  useLayoutEffect(() => {
    if (!cloudAdd || cloudAccountBridge()) return;
    openCloudOnWeb(cloudAdd, { cloudHome: config?.cloudHome === true, teamCloudPage: config?.team?.cloudPage });
    dispatch({ type: "closeCloudAdd" });
  }, [cloudAdd]);
  const [localVmWorkspaceBotId, setLocalVmWorkspaceBotId] = useState<string | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const previousViewRef = useRef(activeView);
  const freshPending = useRef(new Set<string>());
  const calendarOriginRef = useRef<"chat" | "team-map" | "web-panel">("chat");
  const loading = loadingLine({ connected, hydrated: hydrated === true, developer: import.meta.env.DEV });
  const group = groups.find((g) => g.id === selectedId);
  const bot = group ? undefined : (bots.find((b) => b.id === selectedId) ?? bots[0]);
  // A chat's own window is named for the chat it was opened for, from its first moment.
  const ownChat = popout ? popoutChat() : null;
  const ownBot = ownChat ? bots.find((candidate) => candidate.id === ownChat.bot) : undefined;
  const chatBot = useMemo(() => bot && newChatBot(bot, newChat), [bot, newChat]);
  // A switch to a conversation still being read keeps the chat on screen until it lands (hooks/use-switch-hold).
  const drawnChat = usePrefetchedSwitch(chatBot);
  useReadAhead(store.state);
  const shownChat = useSwitchHold(activeView === "chat" ? drawnChat : undefined, (id) => bots.find((held) => held.id === id)) ?? drawnChat;
  // Until a chat's own window shows the chat it was opened for, it draws no other chat: not the one the page loaded on,
  // nor the one a switch still being read keeps on screen. The chat ends the wait, and so does its bot saying it is gone,
  // or the page's switch to it failing: the window then shows the chat its bot has, with what went wrong.
  const drawn = shownChat ?? bot;
  const reachedOwnChat = useRef(false);
  const switching = (ownBot ?? bot)?.switchingTo;
  const ownChatUnreachable = notice?.kind === "thread-gone" || notice?.kind === "bot-gone" || (ownChatFailedToOpen() && switching === undefined);
  const waitingForOwnChat = ownChat !== null && !reachedOwnChat.current && !ownChatUnreachable && !(drawn?.threadId === ownChat.thread && drawn.switchingTo === undefined);
  useEffect(() => {
    if (waitingForOwnChat) return;
    reachedOwnChat.current = true;
    if (ownChat !== null) ownChatWaitEnded();
  }, [waitingForOwnChat, ownChat]);
  // A chat's own window is named for the chat it was opened for from its first moment, then for the chat it shows.
  useEffect(() => {
    if (popout) document.title = [waitingForOwnChat ? ownBot?.name : (group?.name ?? bot?.name), productName()].filter(Boolean).join(" · ");
  }, [popout, waitingForOwnChat, group?.name, ownBot?.name, bot?.name]);
  const { open: drawerOpen, show: openDrawer, hide: hideDrawer, leave: leaveDrawer, noteAction: noteDrawerAction, back: drawerBack, backSteps: drawerBackSteps } = useBotListDrawer({ selectedId, botThread: chatBot?.threadId, groupThread: group?.threadId,
    view: `${activeView} ${directPeer ?? ""}`, pluginsOpen, settingsOpen });
  const closeDrawer = useCallback(() => { hideDrawer(); menuButtonRef.current?.focus(); }, [hideDrawer]);
  const notificationFeed = useNotificationFeed() && !remoteClient;
  const advanced = useAdvancedMode(), skillBurger = useFeature("skillBurger");
  useTeamPresence({ activeView, selectedId, bots, groups, newChat, skillsFinder, feed: roomFeed, panel: sidebarInline || roomFeed ? forkPanel : null });
  // A thread opened from a room's feed sits beside it while both fit, and takes the feed's place when they don't.
  const feedThreadFull = useFeedThreadFull(group && roomFeed && forkPanel?.kind === "group" && forkPanel.ownerId === group.id ? forkPanel.threadId : null);
  const roomPanelOpen = useRoomPanelShown({ group, state: { selectedId, activeView, settingsOpen }, simple: !advanced && !remoteClient });
  const appPreview = useAppPreview();
  const filePreview = useFilePreview();
  const previewBeside = previewHoldsChatSide(activeView, appPreview, filePreview);
  const sidePanels: OpenSidePanels = {
    simple: !advanced, team: shell, remoteClient, bot: Boolean(bot) && settingsOpen, room: roomPanelOpen, inbox: inboxShown, inboxWide: inboxPanel.wide === true,
    notifications: notificationFeed && notificationsOpen,
    wide: (Boolean(bot) && (computerOpen || inspectorOpen || activityOpen)) || Boolean(forkPanel) || previewBeside,
  };
  const panelOpen = anySidePanel(sidePanels);
  const phoneLayout = useMediaQuery(PHONE_LAYOUT, false), touchScreen = useMediaQuery(TOUCH_SCREEN, false);
  const listCovers = shell && phoneLayout && drawerOpen;
  useFocusPastList(listCovers, menuButtonRef);
  const calendarFocus = activeView === "routines" && routinesFocus.view === "calendar";
  const preview = activeView === "chat" && (appPreview !== null || filePreview !== null);
  const backPlace = { calendar: calendarFocus, drawerOpen, panelOpen, preview, appsPage: pluginsOpen, drawerSteps: drawerBackSteps };
  const stepBack = () => {
    if (skillsFinder) return dismissFinder();
    const step = phoneBackStep(backPlace);
    if (step === "calendar") return dispatch({ type: "showRoutines", view: "list", botId: routinesFocus.botId });
    if (step === "apps-page") dispatch({ type: "togglePlugins", open: false });
    if (step !== "panels") return drawerBack();
    closeSidePanels(dispatch);
    dispatch({ type: "toggleNotifications", open: false });
    dispatch({ type: "closeForkPanel" });
    closeRoomPanel();
    closeInbox();
    closeAppPreview();
    closeFilePreview();
  };
  // A 320 panel leaves room for the open sidebar from 1040 up; a wider one from 1280. Narrower, the sidebar folds.
  const collapseSidebar = sidebarFoldsForPanel(sidePanels, { wide: sidebarAndPanelFit, narrow: sidebarAndNarrowPanelFit });
  // Open beside a panel below 1280, the sidebar keeps to 280 so the chat keeps its 440; Simple's bot panel never moves it.
  const sidebarBesidePanel = anySidePanel(panelsMovingSidebar(sidePanels)) && !sidebarAndPanelFit;
  const notificationTray = notificationFeed && !calendarFocus;
  const panelFloats = sidePanelFloats(sidePanels, sidebarAndBotPanelFit);

  // Only engines truly absent, never status checks that could not finish on a busy machine (onboarding.ts).
  const noEngines = noEnginesDue({ connected, instances });
  const cloudSignIn = cloudSignInDue(viewer, { connected, instances }, (instance) => engineReady(instance) || instance.snapshot.busy === true || (workedEarlier(instance) && instance.snapshot.authenticated !== false));
  const cloudIntent = useCloudIntent();
  const cloudAsk = cloudIntentShown(cloudIntentDue({
    viewer, connected, enginesKnown: instances.length > 0,
    onboarding: config?.onboarding, reopened: false,
  }), cloudIntent);
  const cloudJobWaiting = Boolean(viewer?.cloudHome && viewer.canSave && cloudIntent.pending);
  const welcome = useCloudWelcome();
  const welcomeOnScreen = !shell && cloudWelcomeVisible({ viewer, connected, enginesKnown: instances.length > 0, onboarding: config?.onboarding }, welcome)
    && activeView === "chat" && !(!remoteClient && localVmWorkspaceBotId);
  const firstRun = shell && group ? null : cloudFirstRun({ welcome: welcomeOnScreen, intent: cloudAsk, signIn: cloudSignIn || cloudJobWaiting });
  const team = config?.team ?? null;
  const invited = invitedToTeam(viewer);
  const teamWelcomeRecord = useTeamWelcomeRecord(team && invited ? team.id : null);
  const teamWelcomeOn = !shell && teamWelcomeDue({ team, invited, record: teamWelcomeRecord }) && activeView === "chat";
  const makesBots = useTeamRule("makeBots");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || shortcutsOpen || skillsFinder) return;
      if (shouldOpenKeyboardShortcuts(e)) {
        e.preventDefault();
        dispatch({ type: "toggleShortcuts", open: true });
        return;
      }
      if (isFocusComposerShortcut(e)) {
        // Only when there is a composer to go to: anywhere else the key stays the browser's.
        const composer = document.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea:not([disabled])');
        if (composer) { e.preventDefault(); requestAnimationFrame(() => composer.focus()); }
        return;
      }

      const historyStep = viewHistoryStep(e);
      if (historyStep !== null) {
        e.preventDefault();
        if (historyStep !== 0 && !e.repeat) stepViewHistory(historyStep);
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const visibleBots = shortcutBots(bots.filter((b) => !b.hidden), shownBotIds(document.querySelector("[data-sidebar-root]")));
      const step = e.shiftKey ? botCycleStep(e) : null;
      const newThreadKey = e.key.toLowerCase() === "t" && !e.shiftKey && !e.altKey;
      if (isStartFreshShortcut(e)) {
        const selected = bots.find((candidate) => candidate.id === selectedId && !candidate.hidden);
        if (
          !e.repeat && selected && chatBot && activeView === "chat"
          && selected.yourAccess !== "view" && !chatBot.switchingTo && startFreshRefusal(chatBot) === null
          && !freshPending.current.has(selected.id)
        ) {
          e.preventDefault();
          freshPending.current.add(selected.id);
          void api(`/api/bots/${selected.id}/start-fresh`, {
            method: "POST",
            body: JSON.stringify({ threadId: chatBot.threadId }),
          })
            .catch((cause: unknown) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }))
            .finally(() => freshPending.current.delete(selected.id));
        }
        return;
      }
      if ((e.key.toLowerCase() === "n" || newThreadKey) && !e.altKey) {
        e.preventDefault();
        if (e.shiftKey || newThreadKey) {
          const selected = bots.find((candidate) => candidate.id === selectedId && !candidate.hidden);
          if (!e.repeat && selected && selected.yourAccess !== "view") dispatch({ type: "newTask", botId: selected.id });
        } else if (makesBots) {
          dispatch({ type: "newBot" });
        }
      } else if (/^[1-9]$/.test(e.key)) {
        const target = visibleBots[Number(e.key) - 1];
        if (target) {
          e.preventDefault();
          openBot(dispatch, target, showThreads);
        }
      } else if (step !== null) {
        const next = nextShortcutBot(visibleBots, selectedId, step);
        if (next) {
          e.preventDefault();
          openBot(dispatch, next, showThreads);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bots, selectedId, activeView, shortcutsOpen, skillsFinder, chatBot, showThreads, makesBots, dispatch]);

  useThreadCycleKeys();
  usePanelKeys({ notifications: notificationTray, uncover: drawerOpen ? closeDrawer : hideDrawer });
  useReadShownChatOnFocus(Boolean(skillsFinder));
  useEffect(() => {
    if (window.ogb?.setUnreadCount) window.ogb.setUnreadCount(unreadCount);
    else showBrowserUnread(unreadCount);
  }, [unreadCount]);

  useEffect(() => {
    if (!connected) return;
    void preloadConnectedApps(false, true).catch(() => {}); // a background read: a reconnect is nobody using a Cloud home
  }, [connected]);
  useUsageSnapshot();

  useEffect(() => preloadScreens(), []);
  const forTeam = shell || !layoutKnown;
  useEffect(() => (forTeam ? preloadTeamViews() : undefined), [forTeam]);

  useAppsPage(shell && pluginsOpen, `${activeView}:${selectedId}:${group?.threadId ?? chatBot?.threadId}`, dispatch);
  useAutomationsSeenOnLeave(activeView, dispatch);
  useEffect(() => {
    if (activeView === "routines" && previousViewRef.current !== "routines") {
      calendarOriginRef.current = previousViewRef.current === "team-map" || previousViewRef.current === "web-panel" ? previousViewRef.current : "chat";
    }
    previousViewRef.current = activeView;
  }, [activeView]);

  useEffect(() => {
    if (
      localVmWorkspaceBotId &&
      (activeView !== "chat" || selectedId !== localVmWorkspaceBotId)
    ) {
      setLocalVmWorkspaceBotId(null);
    }
  }, [localVmWorkspaceBotId, activeView, selectedId]);

  const openLocalVmWorkspace = (botId: string) => {
    dispatch({ type: "toggleComputer", open: false });
    setLocalVmWorkspaceBotId(botId);
  };

  const openComputerFromWorkspace = (botId: string) => {
    setLocalVmWorkspaceBotId(null);
    dispatch({ type: "select", id: botId });
    dispatch({ type: "toggleComputer", open: true });
  };

  const closeCalendar = useCallback(() => {
    if (calendarOriginRef.current === "team-map") {
      dispatch({ type: "showTeamMap" });
      return;
    }
    if (calendarOriginRef.current === "web-panel" && webPanelId) {
      dispatch({ type: "showWebPanel", id: webPanelId });
      return;
    }
    dispatch({ type: "select", id: selectedId });
  }, [dispatch, selectedId, webPanelId]);
  const openCalendarRoom = useCallback((id: string) => {
    dispatch({ type: "select", id });
  }, [dispatch]);

  const nativeViewOverlayOpen =
    drawerOpen ||
    paletteOpen ||
    Boolean(skillsFinder) ||
    settingsOpen ||
    computerOpen ||
    inspectorOpen ||
    activityOpen ||
    appSettingsOpen ||
    pluginsOpen;

  useEffect(() => {
    return window.ogb?.onOpenAppSettings?.(section => dispatch(section === "phone" ? phonePairingSettingsAction() : (section === "cloud-add" || section === "cloud-add-howto") && window.ogb?.cloudAccount && !remoteClient
      ? { type: "openCloudAdd", source: section === "cloud-add" ? "app_menu" : "app_howto" }
      : section === "cloud" && window.ogb?.cloudAccount && !remoteClient
        ? CLOUD_LINK_SETTINGS
        : section === "cloud-settings" && (window.ogb?.cloudAccount || window.ogb?.cloudPlan) && !remoteClient
          ? { type: "toggleAppSettings", open: true, section: "cloudAccount" }
          : { type: "toggleAppSettings", open: true, ...((section === "organization" && window.ogb?.organization && !remoteClient) || isSettingsPage(section) ? { section } : {}) }));
  }, [dispatch]);

  useEffect(() => {
    return window.ogb?.desktopViewer?.onState((viewer) => {
      if (viewer.open || !viewer.contextId) return;
      const botId = viewer.contextId, release = viewerClosedRelease(botId);
      if (release) void serverFetch(`/api/bots/${botId}/computer/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(release),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((snap) => {
          if (snap) dispatch({ type: "computerControl", botId, held: snap.held === true, helpReason: snap.helpReason ?? null, help: parseComputerHelp(snap.help) });
        })
        .catch(() => {});
      void serverFetch(`/api/bots/${botId}/computer/viewer-close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }).catch(() => {});
    });
  }, [dispatch]);

  const framed = windowFramed(capabilities);
  const memberApps = Boolean(team) && viewer?.canSave === false;
  // The sidebar is on screen, so its update button is too. In Simple that button is the one; the top bar leaves its own out.
  const sidebarShown = !popout && !calendarFocus && (sidebarInline || drawerOpen);
  const lines = <>
    <CloudAsleepStrip />
    <LiveConnectionStrip connected={connected} hydrated={hydrated === true} brief={shell} />
    <CloudSendStrip cloudHome={config?.cloudHome === true} />
    <HomeLine />
  </>;
  const strips = <>
    <UpdateBanner sidebarIndicator={framed || sidebarShown} />
    {shell ? <TeamStrip>{lines}</TeamStrip> : lines}
    <LazyAppNotices quiet={paletteOpen || Boolean(skillsFinder) || drawerOpen || Boolean(localVmWorkspaceBotId)} viewer={viewer} />
    <CliLoginCard />
    <LazyCliUpdateCorner />
    <ExtensionLoginCard />
  </>;
  if (!layoutKnown) return <div data-look="app" aria-busy="true" className="h-full bg-app" />;
  return (
    <div data-look="app" className={cn("flex h-full flex-col", framed && "bg-frame")} onClickCapture={drawerOpen ? noteDrawerAction : undefined} onKeyDownCapture={drawerOpen ? noteDrawerAction : undefined}>
      {/* The team layout counts Skills Finder with the other open dialogs. */}
      <PhoneBack enabled={phoneLayout || (shell && touchScreen)} layered={shell} steps={(phoneLayout ? phoneBackSteps(backPlace) : 0) + (skillsFinder && !shell ? 1 : 0)} onBack={stepBack} />
      <WindowFrameBar notifications={notificationTray} sidebarUpdate={!advanced && sidebarShown} />
      <BotLimitPopup />
      <LazyConversationShareDialogs />
      <LazyPublishTemplateHost />
      {!framed && strips}
      <div className="relative flex min-h-0 flex-1 overflow-x-clip">
      {!popout && !calendarFocus && <button
        type="button"
        ref={menuButtonRef}
        data-under-panels=""
        aria-label={t("app.openBotList")}
        aria-expanded={drawerOpen}
        onClick={openDrawer}
        className={shell ? `absolute start-3 top-3 z-30 md:hidden ${ROUND_BUTTON}` : "absolute left-3 top-3 z-30 rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink max-md:flex max-md:size-9 max-md:touch:size-10 max-md:items-center max-md:justify-center max-md:rounded-full max-md:border max-md:border-hairline max-md:bg-card max-md:p-0 max-md:text-ink md:hidden"}
      >
        <Menu size={18} className="max-md:hidden" />
        <ChevronLeft size={20} aria-hidden="true" className={cn("hidden max-md:block", shell && "rtl:-scale-x-100")} />
      </button>}
      {drawerOpen && !calendarFocus && (
        <div
          aria-hidden
          onMouseDown={(e) => e.target === e.currentTarget && hideDrawer()}
          className="absolute inset-0 z-30 bg-black/50 md:hidden"
        />
      )}
      <RailFootRelay />
      <NewLocalFromMenu />
      {/* A framed window: the sidebar sits on the frame with the top bar and the rail, one field in one colour, and the
          chat or page sits in a rounded card beside it. The sidebar and the frame share a colour, so a card around the
          sidebar too would round corners nobody can see. The card runs to the window's right and bottom edges. */}
      {!popout && !calendarFocus && (shell ? <TeamSidebar ready={listReady} open={drawerOpen} onClose={closeDrawer} onLeave={leaveDrawer} collapseToIcons={collapseSidebar} /> : <Sidebar
        collapseToIcons={collapseSidebar}
        besidePanel={sidebarBesidePanel}
        open={drawerOpen}
        onClose={closeDrawer}
      />)}
      {!popout && !calendarFocus && <SidebarLinksLayer enabled={sidebarShown} />}
      <div inert={listCovers} data-window-card={framed ? "" : undefined} data-chat-card={framed && !advanced ? "" : undefined}
        data-look={framed ? "window" : undefined} className={framed ? "relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-t-[12px] rounded-bl-[12px] bg-app" : "contents"}>
      {framed && strips}
      <div className={framed ? "relative flex min-h-0 flex-1 overflow-x-clip" : "contents"}>
      {team && !popout && <DirectMessages teamId={team.id} active={activeView === "direct" && !(shell && pluginsOpen)} />}
      {shell && pluginsOpen ? <AppsPage /> : shell && activeView === "team" ? <TeamPage /> : activeView === "team-bots" && team ? <TeamBotDirectory /> : activeView === "direct" && team ? null : activeView === "team-map" ? (
        <TeamMapPage />
      ) : activeView === "files" ? (
        <FilesView />
      ) : activeView === "web-panel" ? (
        <WebPanelPage />
      ) : activeView === "skill-burgers" && skillBurger ? (
        <SkillBurgersPage />
      ) : activeView === "published-apps" ? (
        <PublishedAppsPage />
      ) : activeView === "announcements" ? (
        <AnnouncementsPage />
      ) : activeView === "team-files" && config?.team ? (
        <TeamFilesPage />
      ) : activeView === "routines" ? (
        <TriggersPage onBack={closeCalendar} onOpenRoom={openCalendarRoom} />
      ) : !remoteClient && localVmWorkspaceBotId ? (
        <LocalVmWorkspace
          primaryBotId={localVmWorkspaceBotId}
          overlayOpen={nativeViewOverlayOpen}
          onClose={() => setLocalVmWorkspaceBotId(null)}
          onOpenComputer={openComputerFromWorkspace}
        />
      ) : teamWelcomeOn && team ? (
        <TeamWelcome team={team} invitedBy={teamWelcomeRecord?.invitedBy ?? null} />
      ) : firstRun === "welcome" ? (
        <CloudWelcome />
      ) : firstRun === "intent" ? (
        <CloudIntent />
      ) : firstRun === "sign-in" ? (
        <CloudEngineSignIn />
      ) : waitingForOwnChat ? (
        <main data-own-chat-waiting className="relative flex h-full min-w-0 flex-1 flex-col bg-app" />
      ) : group && roomFeed ? (
        feedThreadFull ? <ForkPanel full /> : <RoomFeedView key={group.id} group={group} />
      ) : group ? (
        <GroupView key={group.id} group={group} />
      ) : bot ? (
        <HandoffExchangeHost bot={shownChat ?? bot}><ChatView bot={shownChat ?? bot} /></HandoffExchangeHost>
      ) : noEngines ? (
        <NoEngines />
      ) : (
        <main data-app-loading={loading.text} className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-app text-ink-secondary">
          <WindowDragStrip />
          <div className="w-full max-w-md"><ChatNotice notice={notice} /></div>
          {loading.busy && <Loader2 size={20} className="animate-spin" />}
          <div className="text-[14px]">{t(loading.text)}</div>
          {loading.command && (
            <div className="text-[12px]">
            {t("app.loading.startServer")} <code className="rounded bg-raised px-1.5 py-0.5">pnpm dev:server</code>
            </div>
          )}
        </main>
      )}
      {/* Sibling panels need distinct keys: two keyed `bot.id` collide in React's keyed reconciliation. */}
      <PlaceChatKeeper />{(settingsOpen || computerOpen) && bot && isPlaceId(bot.id) && <PlacedBotPanel key={`placed:${bot.id}`} bot={bot}
        overlay={(notificationFeed && notificationsOpen && !twoSidePanelsFit) || panelFloats} />}{settingsOpen && bot && !isPlaceId(bot.id) && (
        remoteClient
          ? <RemoteAgentSettingsPanel bot={bot} overlay={computerOpen && !twoSidePanelsFit} />
          : <BotSettingsDialog key="settings" bot={bot} overlay={((inspectorOpen || computerOpen || (notificationFeed && notificationsOpen)) && !twoSidePanelsFit) || panelFloats} />
      )}
      {computerOpen && bot && !isPlaceId(bot.id) && (
        remoteClient ? (
          <RemoteDesktopPanel key={`computer:${bot.id}`} bot={bot} />
        ) : (
          <ComputerPanel
            key={`computer:${bot.id}`}
            bot={bot}
            onOpenVmWorkspace={openLocalVmWorkspace}
          />
        )
      )}
      <AppPreviewPanel />
      <FilePreviewPanel threadId={group?.threadId ?? bot?.threadId} />
      {forkPanel && sidebarInline && !feedThreadFull && <ForkPanel />}
      {!forkPanel && roomPanelOpen && group && (
        <RoomPanel key={`room:${group.id}`} group={group} overlay={(notificationFeed && notificationsOpen && !twoSidePanelsFit) || panelFloats} />
      )}
      {!remoteClient && !forkPanel && inspectorOpen && bot && !isPlaceId(bot.id) && <InspectorPanel key={bot.threadId} bot={bot} />}
      {!remoteClient && activityOpen && bot && <ActivityPanel key={`activity:${bot.id}`} bot={bot} />}
      {inboxShown && (shell ? <WorkPanel overlay={(sidePanels.wide && !twoSidePanelsFit) || panelFloats} /> : <InboxPanel overlay={sidePanels.wide && !twoSidePanelsFit} />)}
      {notificationTray && notificationsOpen && <NotificationsPanel />}
      {notificationTray && !framed && <NotificationRail />}
      </div>
      </div>
      {appSettingsOpen && <SettingsModal />}
      {skillsFinder && <SkillsFinderPage backRef={finderBack} initialBotId={skillsFinder.botId} />}
      {cloudAddOpened.current && <CloudAddDialog />}
      <CloudHowTo />
      {shell ? <LazyTeamFirstRun viewer={viewer} /> : <CloudSetup viewer={viewer} welcomeShown={welcomeOnScreen} />}
      <WelcomeKeeper viewer={viewer} />
      {pluginsOpen && !shell && (memberApps ? <MemberApps /> : <PluginsPanel />)}
      {shell && <TeamSheets />}
      <AppGrantNotice />
      {shortcutsOpen && (
        <KeyboardShortcutsModal
          open={shortcutsOpen}
          onClose={() => dispatch({ type: "toggleShortcuts", open: false })}
        />
      )}
      <CommandPalette onOpenChange={setPaletteOpen} />
      {/* Blink resolves -webkit-app-region in DOM order, so this no-drag twin after the headers cuts the drawer button back out. */}
      {!popout && !calendarFocus && <span
        aria-hidden
        data-drawer-button-no-drag
        style={captionChrome.noDragStyle}
        className="pointer-events-none absolute left-3 top-3 size-[30px] md:hidden"
      />}
      </div>
      {/* After the headers, which drag the window: an edge over one has to take the cursor (no-drag, resolved in DOM order). */}
      {!advanced && !shell && !phoneLayout && <EdgePull top={false} botPanel={settingsOpen && Boolean(bot) && !remoteClient}
        canOpenBotPanel={activeView === "chat" && Boolean(bot) && !remoteClient && !isPlaceId(bot?.id ?? "")} captionRoom={captionChrome.windowsCaption ? 140 : 0} />}
      {/* Last child on purpose: Blink resolves -webkit-app-region in DOM order, so no-drag buttons must follow every drag region. */}
      <WindowCaptionButtons
        visible={capabilities.windowChrome === "win-caption" && Boolean(window.ogb?.windowControls)}
      />
    </div>
  );
}

function AppLoadSignal() {
  useAppLoadSignal();
  return null;
}

/** Tells this page's analytics what the server's privacy switches are, each time its settings arrive. */
function ServerPrivacy() {
  const { loaded, sent, offTheGrid, usageData, usageDataForcedBy, dailyCheckin } = useStoreSelector((s) => ({ loaded: s.config !== null, sent: Boolean(s.config?.privacy),
    offTheGrid: s.config?.privacy?.offTheGrid === true, usageData: s.config?.privacy?.usageData !== false, usageDataForcedBy: s.config?.privacy?.usageDataForcedBy,
    dailyCheckin: s.config?.privacy?.dailyCheckin !== false }), sameFields);
  useEffect(() => {
    if (loaded) serverPrivacyArrived(sent ? { offTheGrid, usageDataChoice: usageData, dailyCheckinChoice: dailyCheckin, usageData, dailyCheckin,
      ...(usageDataForcedBy ? { usageDataForcedBy } : {}) } : undefined);
  }, [loaded, sent, offTheGrid, usageData, usageDataForcedBy, dailyCheckin]);
  return null;
}

function Application() {
  useEffect(() => {
    initAnalytics();
  }, []);
  useEffect(followUnsentSender, []);
  useEffect(followKeptAnswers, []);
  const viewer = useWelcomeViewer();
  return (
    <DesktopCapabilitiesProvider>
      <StoreProvider>
        <AppLoadSignal />
        <ServerPrivacy />
        <ThreadRefsProvider>
          <CliUpdatesProvider>
            <PageViewerContext value={viewer}><Shell viewer={viewer} /></PageViewerContext>
          </CliUpdatesProvider>
        </ThreadRefsProvider>
        <LazyWelcomeGate viewer={viewer} />
        <LazyMausBotWelcome viewer={viewer} />
        <NewBotNameHost />
        <CloudTimeZoneSync viewer={viewer} />
        <LazyGuidedTour />
        <LiveCallHost />
        <LazyFirstConversationTour quiet={spotlightsQuiet(viewer)} />
      </StoreProvider>
    </DesktopCapabilitiesProvider>
  );
}

export default function App() {
  const ended = useSessionEnded();
  if (ended) return <PairPage initialCode={null} reason={t("pair.sessionEnded")} />;
  return <WorkspaceBackupRecovery><Application /></WorkspaceBackupRecovery>;
}
