import { launchRecord } from "./launch-record-main.mjs"; import { app, autoUpdater as nativeAutoUpdater, BrowserWindow, Tray, WebContentsView, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, net, powerMonitor, powerSaveBlocker, safeStorage, screen, session, shell, systemPreferences, utilityProcess, nativeTheme, webContents as electronWebContents } from "electron"; import { createBrowserPanes, fromAppWindow } from "./browser-pane-main.mjs";
import { installPlacePage, isPlacePage, pageOf, pageSize, pageToWindow, pageViewWanted, placePage, placePageIn, placePageIsLocal, placeWindowPreferences, windowOf } from "./place-page.mjs"; import { watchRendererSmoke } from "./renderer-smoke.mjs"; import { recoverWindowPage } from "./page-recovery.mjs";
import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildErrorPage, desktopViewerErrorPage, showBootFailure } from "./error-pages.mjs";
import { createRegistryRecovery } from "./registry-recovery.mjs";
import { startCua, stopCua, registerCuaIpc, requestComputerUse, setCuaStateListener, grantLocalComputer, macPermissionPromptsDisabled } from "./cua.mjs";
import { createAndroidDeviceController } from "./android-device.mjs";
import { finishSpeech, speechBusy, speechMicStatus, speechTurn, startSpeech, stopSpeech } from "./speech.mjs";
import { createMacEnrollment } from "./speech-enrollment.mjs"; import { promptMacApproval } from "./speech-enrollment-prompt.mjs"; import { installTalk, isTalkPanel, pointAtMenu } from "./talk-main.mjs"; import { createChatBubble, isChatBubble } from "./chat-bubble.mjs";
import { openBlankTerminal } from "./terminal-launch.mjs";
import { configureLinuxGraphics, linuxDisablesGpu, SOFTWARE_RENDERING_ARG } from "./linux-gpu.mjs";
import { contextMenuTemplate, createMediaDownloads, installMediaClicks } from "./context-menu.mjs";
import { attachUpdaterWindow, startUpdater, registerUpdaterIpc, sendUpdaterState, reopenedOutOfSight, quietSignals, unattendedUpdates } from "./updater.mjs"; import { installAlwaysOnHome } from "./always-on-home.mjs";
import {
  appendDesktopCrashRecord,
  buildDiagnosticsReport,
  diagnosticsFileName,
  formatDesktopCrashRecord,
  installDesktopCrashListeners,
  readSafeLogTail,
} from "./diagnostics.mjs";
import { migrateWorkspaceConfigFile, workspaceCredentialEnv } from "./workspace-credentials.mjs";
import { evictStartupCacheOnce } from "./startup-cache-eviction.mjs"; import { analyticsSilenced, desktopLaunchAnalytics } from "./launch-analytics.mjs"; import { installDesktopActive } from "./desktop-active.mjs";
import { activateExistingWindow, releaseSingleInstanceLock } from "./single-instance.mjs";
import { bootFailureMessage, bootTimeoutFor, listeningSignal, pollServerIdentity, restoreWaitRanOut, SERVER_LISTENING_GRACE_MS } from "./server-boot-probe.mjs"; import { createRestoreStarts, restorePlace } from "./restore-start.mjs"; import { createRestoringPage } from "./restore-page.mjs";
import { createServerSupervisor } from "./server-supervisor.mjs";
import { serverChildLaunch, serverPoolEnvironment } from "./server-child-launch.mjs"; import { postDesktopMutationToken } from "./desktop-mutation-token.mjs";
import { packageUrlFromCommandLine, packageUrlFromDeepLink } from "./package-link.mjs";
import { chatLinkFrom, chatLinkFromCommandLine, sendToHomePage } from "./chat-link.mjs"; import { installDesktopNotifications } from "./desktop-notifications.mjs"; import { createWindowlessNotifications } from "./windowless-notifications.mjs"; import { createMacWidgets } from "./mac-widgets.mjs";
import { createOrganizationEntry, isOrganizationDeepLink, takeOrganizationDeepLink, organizationRestartIntent, withOrganizationRestartIntent, withoutOrganizationRestartIntent } from "./organization-entry.mjs";
import { windowBackground, windowChromeOptions } from "./window-chrome.mjs";
import { createAllWindowsClosedQuit } from "./window-all-closed.mjs";
import { createStartupScreen } from "./startup-screen.mjs";
import { createSystemTray } from "./system-tray.mjs";
import { createLendingIndicator } from "./lending-indicator.mjs";
import { createLendingDialogs } from "./lending-dialogs.mjs";
import { createActivityWindow } from "./lending-activity-window.mjs";
import { missingPermissions } from "./lent-screen-failures.mjs";
import { installQuitTrace } from "./quit-trace.mjs"; import { createScreenControl } from "./screen-control.mjs"; import { createAskPrompt } from "./ask-prompt.mjs"; installQuitTrace({ app, log: (line) => { try { fs.appendFileSync(path.join(app.getPath("logs"), "server.log"), `[${new Date().toISOString()}] ${line}\n`); } catch {} } });
let startupScreen = null;
let desktopTray = null, linuxTray = null; // Linux: an Open/Quit icon the window never hides into, since not every desktop shows it.
import { collisionFreeDownloadPath, defaultSaveName, openFolder, openHtmlCopy, openLogsFolder, revealDownloadWhenDone, revealInFolder, withSavableFile } from "./save-file.mjs";
import { installFolderPickers } from "./folder-pickers.mjs";
import { desktopViewerPermissionAllowed } from "./desktop-viewer-permissions.mjs";
import { receiveLocation } from "./desktop-location.mjs";
import { appPermissionHandlers, externalLinkUrl } from "./app-permissions.mjs";
import { appFrameNavigationAllowed } from "./app-frame-guard.mjs";
import { writeClipboardText } from "./clipboard-write.mjs";
import {
  managedComposioAccess,
  managedComposioBrokerUrl,
  managedComposioChildEnvironment,
  createManagedComposioRegistration,
} from "./managed-composio.mjs";
import {
  createManagedCompanionTunnel,
  managedCompanionTunnelAccess,
  resolveCloudflaredBinary,
  resolveManagedCompanionGuardian,
} from "./managed-companion-tunnel.mjs";
import { createSecureCredentialState } from "./secure-credential-state.mjs";
import {
  createPhoneSecretSaveCoordinator,
  createPhoneSecretIdentity,
  createPhoneSecretSaveReceiver,
  phoneSecretPrivateKeyMessage,
  readPhoneSecretIdentity,
  withPhoneSecretIdentity,
} from "./phone-secret-identity.mjs";
import {
  desktopCompanionAccess,
  desktopCompanionRendererArguments,
  pairDesktopCompanion,
  startPairedDesktop, pairedDesktopSession,
  withDesktopCompanionAccess,
  withoutDesktopCompanionAccess,
} from "./desktop-companion-client.mjs";
import { isKnownSkin, skinChrome } from "./skin-overlay.cjs";
import { installCredentialStoreIpc, readSecureCredentials } from "./secure-credentials.mjs";
import { createControlPlaneClient } from "./control-plane-client.mjs";
import {
  companionAccountCleanupPending, companionTunnelRetired,
  createCompanionAccountService,
  managedEndpointNeed,
  resolveCompanionControlPlaneURL,
} from "./companion-account-service.mjs";
import capabilitiesModule from "./capabilities.cjs";
import environmentsModule from "./environments.cjs";
import { pairingPageUrl, preparePlainHttpServers } from "./server-address.mjs"; import { createServerConnect } from "./server-probe.mjs"; import { extensionIds } from "./extension-grants.mjs"; import { installExtensionLogin } from "./extension-login-host.mjs"; import { createTailnetShare, remotePolicyAllows } from "./tailnet-share.mjs"; import { createPhoneLinkPolicy } from "./phone-link-policy.mjs"; import { checkTailscale, listTailscalePeers } from "./tailscale-check.mjs"; import { DEFAULT_HTTPS_SERVE_PORTS, onTailnet } from "./tailnet.mjs"; import { accountCloudOrigins, checkServer, createServerStatus, installServerStatus } from "./server-status.mjs"; import { installUpdateAll } from "./update-all.mjs"; import { setUpServerInstall } from "./server-install-main.mjs"; import { chatPopoutWindows, createChatWindowSizes, installChatPopoutWindows, isChatPopoutWindow } from "./chat-popout-windows.mjs"; import { createAppWindowSizes, installLocalAppWindows, isLocalAppWindow } from "./local-app-windows.mjs"; import { createDesktopAppInstaller, installAppInstall } from "./app-install/ipc.mjs"; import { createAppLaunches } from "./app-launches.mjs";
import localOriginModule from "./local-origin.cjs";
import { buildApplicationMenu } from "./menu.mjs"; import { createServerMenuPlaces } from "./server-menu-places.mjs"; import { createSettingsFile, localPageShown } from "./settings-file.mjs";
import { createComputerSharing, isHomeFolder, validateSharedFolders } from "./computer-sharing.mjs"; import { isSystemDrive } from "./shared-drives.mjs"; import { installServerLending } from "./server-lending.mjs"; import { ownEnvironmentIds } from "./lent-mcp.mjs";
import { createHostScreenLease } from "./host-screen-lease.mjs";
import { acquireDataDirLease } from "./data-dir-lease.mjs"; import { acquireOwnFolderLease } from "./own-folder-lease.mjs";
import { reviveAfterFailedSwitch, switchLocalEnvironment } from "./environment-switch.mjs";
import { createManagedDesktopClient, createManagedDesktopRelay, createManagedDesktopStore } from "./managed-desktop.mjs";
import { CHECKOUT_SOURCES, cloudMenuSublabel, cloudTarget, createCloudAccountClient as cloudAccountClient, createCloudAccountStore } from "./cloud-account.mjs";
import { installCloudPlanIpc } from "./cloud-plan-ipc.mjs";
import { cloudLinkOpensSheet, colorDotIcons, createCloudLook, createCloudReadyNotice, installCloudBuy, lookFile } from "./cloud-buy.mjs"; import { unreadBadgeIcon } from "./color-dot.mjs";
import { createTrialNotices } from "./cloud-trial-notice.mjs"; import { createAppZoom } from "./app-zoom.mjs";
import { createDesktopText, DESKTOP_PORTS, jsonFile, registerDesktopPrefs, relabelDesktop } from "./desktop-prefs.mjs"; import { CLOUD_FOCUS_WAKE_FILE, createCloudFocusWake } from "./cloud-focus-wake.mjs";
import { createDesktopIncludedX } from "./included-x.mjs"; import { createDesktopIncludedPages } from "./included-pages.mjs"; import { createPhoneLinkFact } from "./phone-link-fact.mjs"; import { createLinkCommandsFact } from "./link-commands-fact.mjs"; import { createPhonePushAccessSync } from "./phone-push-access.mjs";
import { cloudPageSenderAllowed, cloudPlanDisk, cloudUnreachableText, createCloudPowerGate, cloudHomeSignedIn, isCloudHomeEntry, myCloudOrigin, rememberedCloudHome, savedCloudHomeOrigin, signInCloudSession, withCloudHome } from "./cloud-home.mjs";
import { installCloudFiles } from "./cloud-sync-main.mjs"; import { installMainStalls } from "./main-stalls.mjs";
import { createCloudEntry } from "./cloud-entry.mjs"; import { installTeamJoin } from "./team-join-main.mjs";
import { createLendingTarget } from "./lending-target.mjs"; import { createOpenAtLogin, HIDDEN_ARG, installOpenAtLogin } from "./open-at-login.mjs";
import { cleanWorkspaceDir, createCleanWorkspace, profileDir, profilesDir } from "./clean-workspace.mjs"; import { createLocalProfiles, createProfileRegistry } from "./local-profiles.mjs"; import { createPlaceSwitch, samePlaceAlreadyShown } from "./place-switch.mjs"; import { installOneHome } from "./one-home-main.mjs"; import { handSaved, installOwnHome } from "./own-home-main.mjs"; import { createNewBotThere, installNewBotThere } from "./new-bot-there.mjs"; import { reopenSavedServer, reopenSavedServerAtLaunch, serverOpens } from "./saved-server.mjs"; import { installTwoPlacesMain } from "./two-places-main.mjs";
import { askForMicrophone, openPrivacySettings } from "./privacy-settings.mjs";
import { createHomeWindow, installHomeWindowIpc, HOME_SCREEN_PATH } from "./home-window.mjs"; import { createLocalSignInRepair } from "./local-sign-in-repair.mjs";
import { createTeamProfileSeeds } from "./team-profile-seed.mjs";
import { createHomePlaces } from "./home-places.mjs"; import { openStartPlace } from "./start-place.mjs"; import { createDesktopRing, installAccounts } from "./accounts-main.mjs"; import { createAddedCloudNotice, installCloudRail, railPlaces } from "./cloud-rail.mjs"; import { createPlaceInboxWatch } from "./place-inbox-watch.mjs"; import { homeLook, otherOwnClouds, withoutOldCloudHome } from "./cloud-list.mjs"; import { installPlaceLook } from "./place-look.mjs"; import { CHROME_RAIL_PATH, createChromeRail } from "./chrome-rail.mjs"; import { openComputerSettings } from "./open-computer-settings.mjs"; import { installSettingsPlaceMenu } from "./settings-place-menu.mjs"; import { createPlacesTogether, installPlacesTogether, PLACES_TOGETHER_FILE, START_QUIET_MS, togetherComputer, togetherPrefFile } from "./places-together.mjs"; import { createBotLinkMain } from "./bot-link-main.mjs"; import { createPlaceChatMain, PLACE_SESSIONS_FILE, placeSessionsFile } from "./place-chat-main.mjs"; import { createTogetherBackground } from "./together-background.mjs"; import { createProviderKeysSync, PROVIDER_KEYS_SYNC_FILE } from "./provider-keys-sync.mjs";
import { createWindowStateFile } from "./window-state-file.mjs"; import { createSystemNetworkFetch, createSystemProxyCache } from "./system-proxy.mjs"; import { createBootHeadStart } from "./boot-head-start.mjs";
import { createEnvironmentsFile, ENVIRONMENTS_SAVE_FAILED } from "./environments-file.mjs";
import { createOrgLibrary } from "./org-library.mjs";
import { createCompanyBackups } from "./company-backups.mjs"; import { boatSignInEnv, createBoatSignInStore } from "./boat-sign-in-store.mjs"; import { createMcpSignInKey } from "./mcp-sign-in-key.mjs";
import { createCompanyBackupSchedule } from "./company-backup-schedule.mjs";
import { installServerSessions, reportOwnListeners } from "./server-session.mjs"; import { createQuietCloudFetch } from "./cloud-quiet-fetch.mjs";

const { desktopCapabilities, nativeDesktopActions } = capabilitiesModule;
const nativeActions = nativeDesktopActions(process.platform);
const require = createRequire(import.meta.url);
const { createDisplayMediaGuard, invokeDisplayMediaCallback, selectCaptureSource } = require(
  "./screen-preview.cjs",
);
const { desktopViewerUrl, sameDesktopViewerOrigin } = require("./desktop-viewer.cjs");
const { createDesktopWorkspaceManager } = require("./desktop-workspace.cjs");
const { createTrustedApprovalModeCoordinator } = require("./approval-trusted-mode.cjs");
const { DESKTOP_MUTATION_HEADER, desktopServerHeaders } = require("./desktop-server-auth.cjs");
const { MIN_BOUNDS, normalizeUnreadCount, resolveWindowState } = require("./window-state.cjs");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// vite binds IPv4; a bare "localhost" can resolve to ::1.
const DEV_URL = process.env.ELECTRON_START_URL ?? "http://127.0.0.1:5199";
let SERVER_PORT = 8799;
const APP_ICON = path.join(__dirname, "resources/app-icon.png");
let desktopViewerWindow = null;
let desktopViewerOwner = null;
let desktopViewerContextId = null;
let desktopWorkspaceManager = null;
let desktopWorkspaceOwner = null;
let pendingOrganizationEntry = takeOrganizationDeepLink(process.argv);
function appWindows() {
  return BrowserWindow.getAllWindows().filter((win) => !isTalkPanel(win) && !isChatBubble(win) && !isLocalAppWindow(win) && !isChatPopoutWindow(win));
}
const cloudEntry = createCloudEntry({
  reveal: () => { if (!desktopTray?.show()) activateExistingWindow(appWindows()); },
  open: async () => {
    let delivered = false;
    await workspaceMenuAction(async () => { delivered = await openCloudEntry(); });
    return delivered;
  },
});
cloudEntry.fromLaunch(process.argv); const teamLinks = installTeamJoin({ argv: process.argv, account: () => (app.isPackaged && !desktopRemoteAccess ? ensureCloudAccount() : null), addAccount: () => accountRing()?.addBrowser() ?? Promise.resolve(), openTeam: team => workspaceMenuAction(async () => { homeWindow.cancel(); await showHome({ place: { team: team.id, name: team.name } }); }), confirm: async (message, detail, button) => (await dialog.showMessageBox({ type: "question", buttons: [button, nativeT("native.common.cancel")], defaultId: 0, cancelId: 1, message, detail })).response === 0, t: (key, params) => nativeT(key, params), reveal: () => { if (!desktopTray?.show()) activateExistingWindow(appWindows()); }, store: jsonFile(path.join(app.getPath("userData"), "team-landing.json")), ownPlace: () => Boolean(homeWindow.cloudOrigin()) || Boolean(homePlaces.remembered()), log: line => slog(line) });
let pendingPackageInstallUrl = pendingOrganizationEntry ? null : packageUrlFromCommandLine(process.argv);
let pendingChatLink = pendingOrganizationEntry ? null : chatLinkFromCommandLine(process.argv); const appLaunches = createAppLaunches(); appLaunches.fromArgs(process.argv);
let organizationEntryReady = false;
let mainWindow = null; installPlacePage({ window: () => mainWindow, BrowserWindow, webContents: electronWebContents, createView: pageViewWanted(app.commandLine) ? (options) => new WebContentsView(options) : null, quitting: () => desktopShutdownStarted, quit: () => app.quit(), placed: (win, page) => launchRecord.watchPage(win, page) }); const browserPanes = createBrowserPanes({ createView: (options) => new WebContentsView(options), createPopup: (options) => new BrowserWindow(options), createParking: () => new BrowserWindow({ show: false, width: 1280, height: 800, skipTaskbar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } }), keepsRunning: () => process.platform === "darwin" || hiddenStart || alwaysOnHome.on(), quitting: () => desktopShutdownStarted, fromPartition: (name) => session.fromPartition(name), owner: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null), chromeVersion: process.versions.chrome, log: (line) => slog(line) }); const appZoom = createAppZoom({ prefs: () => desktopPrefs, target: () => mainWindow });
const serverUnavailableWindows = new WeakSet();
let unreadCount = 0;
let unreadOverlayIcon;

const windowStateFile = createWindowStateFile({ file: () => path.join(app.getPath("userData"), "window-state.json"), log: message => slog(message) }); const chatBubble = createChatBubble({ BrowserWindow, screen, nativeImage, iconPath: APP_ICON, store: jsonFile(path.join(app.getPath("userData"), "chat-bubble.json")), app, onOpen: () => openFromBubble(), onChange: () => { refreshApplicationMenu(); desktopTray?.relabel(); linuxTray?.relabel(); }, t: (...args) => nativeT(...args), log: message => slog(message) });

function applyUnreadBadge(win = mainWindow) {
  const count = normalizeUnreadCount(unreadCount);
  if (process.platform === "win32") {
    if (!win || win.isDestroyed()) return;
    if (unreadOverlayIcon === undefined) unreadOverlayIcon = unreadBadgeIcon(nativeImage); // a dot: the overlay sits on the app's own icon
    win.setOverlayIcon(
      count > 0 ? unreadOverlayIcon : null,
      count > 0 ? nativeT(count === 1 ? "native.badge.one" : "native.badge.many", { count }) : nativeT("native.badge.none"),
    );
    return;
  }
  if (process.platform === "darwin" || process.platform === "linux") app.setBadgeCount(count);
}

// GNOME groups the window with its desktop entry only when both identities match; set before ready.
// A launch with --disable-gpu (a desktop entry or a user workaround) renders on the CPU too.
const linuxSoftwareRendering = process.platform === "linux" && (linuxDisablesGpu() || app.commandLine.hasSwitch("disable-gpu"));
if (linuxSoftwareRendering) app.disableHardwareAcceleration();
if (process.platform === "linux") { app.setDesktopName("com.openmausbot.app.desktop"); configureLinuxGraphics(app.commandLine); }

if (!app.requestSingleInstanceLock()) {
  console.log("[desktop] OpenMausBot is already running — focusing that window");
  process.exit(0);
}

// Only an update-driven quit emits before-quit-for-update (the vendored electron-updater re-emits it
// before app.quit()). The new build can start before before-quit cleanup ends, so release the lock here.
nativeAutoUpdater.on("before-quit-for-update", () => releaseSingleInstanceLock(app));

function sendToPage(win, channel, value) {
  return sendToHomePage(win, channel, value, { pageOf, home: homeWindow.cloudOrigin(), local: rendererOrigin,
    goHome: () => void showHome({ place: "cloud" }), goLocal: () => { if (activeRemote(environmentsState)) void workspaceMenuAction(() => switchEnvironment(LOCAL_ID)); } });
}

function deliverPackageInstall(win = mainWindow) {
  if (pendingPackageInstallUrl && sendToPage(win, "package:install", pendingPackageInstallUrl)) pendingPackageInstallUrl = null;
}

function deliverChatLink(win = mainWindow) {
  if (pendingChatLink && sendToPage(win, "chat:open", pendingChatLink)) pendingChatLink = null;
}

let openWindowForLink = null; let bubbleOpenWaiting = false; /* The bubble shows before the server starts: an Open with no window to show waits until one can be made. */ function openFromBubble() { bubbleOpenWaiting = !revealForLink(); }

/** macOS open-url does not fire activate, so a link that finds no window opens one. */
function revealForLink() {
  if (desktopTray?.show()) return true;
  const appWindow = !startupScreen && mainWindow && !mainWindow.isDestroyed() ? [mainWindow] : appWindows();
  if (activateExistingWindow(appWindow)) return true;
  if (!openWindowForLink) return false; openWindowForLink(); return true;
}

function queuePackageInstall(rawLink) {
  const packageUrl = packageUrlFromDeepLink(rawLink);
  if (!packageUrl) return false;
  pendingPackageInstallUrl = packageUrl;
  revealForLink();
  deliverPackageInstall();
  return true;
}

function queueChatLink(rawLink) {
  const link = chatLinkFrom(rawLink);
  if (!link) return false;
  pendingChatLink = link;
  revealForLink();
  deliverChatLink();
  return true;
}

app.on("open-url", (event, url) => {
  if (!teamLinks.fromUrl(url) && !queueOrganizationEntry(url) && !cloudEntry.fromUrl(url) && !queuePackageInstall(url) && !appLaunches.fromUrl(url) && !queueChatLink(url)) return;
  event.preventDefault();
});

app.on("second-instance", (_event, commandLine) => {
  if (takeOrganizationDeepLink(commandLine)) {
    queueOrganizationEntry("openmausbot://organization");
    return;
  }
  if (cloudEntry.fromArgs(commandLine)) return; if (teamLinks.fromArgs(commandLine)) return; if (appLaunches.fromArgs(commandLine)) return; if (commandLine.includes(HIDDEN_ARG)) return; // a second login entry stays out of sight
  const packageUrl = packageUrlFromCommandLine(commandLine);
  if (packageUrl) pendingPackageInstallUrl = packageUrl;
  const chatLink = chatLinkFromCommandLine(commandLine);
  if (chatLink) pendingChatLink = chatLink;
  revealForLink();
  deliverPackageInstall();
  deliverChatLink();
});

let serverProc = null;
let serverReady = !app.isPackaged;
let secureCredentials = {};
let secureCredentialState = null;
let desktopDataDirLease = null;
// The folder this process leases; environmentsState.activeId can name a remote server instead.
let runningDataDir = null;
let localSwitchInFlight = false;
let managedDesktop = null;
let cloudAccount = null, updatesConsent = null, desktopPrefs = null, ownHome = null, twoPlaces = null, botLink = null, providerKeysSync = null, windowFrameMade = null;
let cloudAccountStarted = Promise.resolve();
let cloudAccountRestoring = false;
let cloudSignInRestored = false;
function cloudAccountRestored() {
  return Promise.race([cloudAccountStarted, new Promise(resolve => setTimeout(resolve, 5_000).unref?.())]);
}
let orgLibrary = null;
let companyBackupController = null;
let companyBackupState = { busy: false };
let preparedCompanyRestore = null;
let companyBackupSchedule = null;
let companyBackupClientStateRequest = null;
let companyRestoreCommitting = false;
let companyBackupConfigurationRevision = 0;
const managedDesktopRelay = createManagedDesktopRelay();
const includedMeeting = createDesktopIncludedX({ account: () => cloudAccount, server: () => serverProc, log: slog, meeting: true }), includedX = createDesktopIncludedX({ account: () => cloudAccount, server: () => serverProc, log: slog }), includedPages = createDesktopIncludedPages({ account: () => cloudAccount, server: () => serverProc, log: slog }), linkCommandsFact = createLinkCommandsFact({ server: () => (serverReady ? serverProc : null), log: slog }), phoneLinkFact = createPhoneLinkFact({ retired: () => companionTunnelRetired(secureCredentialState?.read() ?? secureCredentials), server: () => (serverReady ? serverProc : null), log: slog }), phonePushAccess = createPhonePushAccessSync({ server: () => (serverReady ? serverProc : null), credentials: () => secureCredentialState?.read() ?? secureCredentials, controlPlane: () => resolveCompanionControlPlaneURL({ isPackaged: app.isPackaged, environment: process.env }), log: slog });
const cloudPower = createCloudPowerGate({ power: () => cloudAccount?.power() ?? null, wanted: () => Boolean(cloudSync?.running() || computerSharing?.lendingToCloud()), read: { verifiedAt: () => cloudAccount?.state().verifiedAt ?? null, refresh: () => cloudAccount?.refresh(), failingUntil: () => cloudAccount?.failingUntil?.() ?? 0 } }); const quietCloudFetch = createQuietCloudFetch({ mine: () => myCloud(), gate: cloudPower, wordOf: origin => cloudAccount?.powerOf?.(origin) ?? null, log: line => slog(line) }); const focusWakeFile = () => jsonFile(path.join(app.getPath("userData"), CLOUD_FOCUS_WAKE_FILE)), cloudFocusWake = createCloudFocusWake({ account: () => cloudAccount, pref: { read: () => focusWakeFile().read(), write: (value) => focusWakeFile().write(value) }, log: slog });
const utilityServerExits = new WeakMap(), systemProxy = createSystemProxyCache(), bootHeadStart = createBootHeadStart({ credentials: () => launchRecord.span("keychain", () => loadSecureCredentials()), proxy: () => systemProxy.refresh() }); launchRecord.mark("mainImported"); // A Mac app opened from Finder never gets the shell's proxy.
const UTILITY_SERVER_STOP_TIMEOUT_MS = 9_500; // the server's shutdown deadline (8 s, server/graceful-shutdown.ts) and its 1 s log flush
const trustedApprovalMode = createTrustedApprovalModeCoordinator({ randomId: randomUUID, t: (...args) => nativeT(...args) });
const desktopMutationToken = randomBytes(32).toString("base64url");
const desktopLaunchId = randomUUID();
const companionMutationToken = randomBytes(32).toString("base64url"); launchRecord.setLaunchId(desktopLaunchId);
const serverSupervisor = createServerSupervisor({
  restart: () => startServerOn(SERVER_PORT),
  stop: stopUtilityServer, keepTrying: () => alwaysOnHome.on(),
  onReady(proc) {
    serverProc = proc;
    serverReady = true;
    serverStartConflictOnly = false;
    slog(`server ready pid=${proc.pid} port=${SERVER_PORT}`); launchRecord.serverReady();
    void readCloudOfferBrand();
    syncManagedComposioCredentials(); includedX.serverStarted(); includedMeeting.serverStarted(); includedPages.serverStarted(); phoneLinkFact.serverStarted(); linkCommandsFact.serverStarted(); phonePushAccess.serverStarted(); try { placesTogether.scopeChanged(); void botLink?.serverChanged(); providerKeysSync?.kick(); } catch {} railChanged(); void systemProxy.refresh();
    reportOwnListeners(proc);
    orgLibrary?.runtimeReady();
    if (managedDesktop) void managedDesktop.refresh().catch(() => {});
    routineWake.start();
    for (const win of appWindows()) {
      if (!serverUnavailableWindows.has(win) || activeRemote(environmentsState)) continue;
      void pageOf(win).loadURL(`http://127.0.0.1:${SERVER_PORT}`).then(() => {
        serverUnavailableWindows.delete(win);
      }).catch((error) => {
        slog(`recovered server window failed to load: ${error?.message ?? error}`);
      });
    }
  },
  onUnavailable() {
    serverReady = false;
    serverProc = null;
    companyBackupSchedule?.reconcile();
    routineWake.stop();
  },
  onExhausted() {
    slog("server recovery paused after repeated failures; quit and reopen to retry");
    dialog.showErrorBox(
      nativeT("native.dialog.serverStopped.title"),
      nativeT("native.dialog.serverStopped.body", { log: path.join(LOG_DIR, "server.log") }),
    );
  },
  log: slog,
});

function desktopDataDir() {
  // An empty OMB_DATA_DIR falls back here too; server/config.ts would not, so the child gets this path.
  return process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".openmausbot");
}

async function stopUtilityServer(proc, timeoutMs = UTILITY_SERVER_STOP_TIMEOUT_MS) {
  if (!proc) return true;
  const exited = utilityServerExits.get(proc);
  if (!exited) return false;
  try {
    proc.kill();
  } catch {
  }
  let timer;
  return Promise.race([
    exited.then(() => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}
let phoneSecretIdentity = null;
let companionE2E = null;
let desktopRemoteAccess = null;
let desktopCompanionRelay = null;

const CREDENTIALS_FILE = path.join(app.getPath("userData"), "credentials.bin");

const nativeText = createDesktopText(app), nativeT = nativeText.t; const signInFetch = createSystemNetworkFetch({ app, net }), createCloudAccountClient = options => cloudAccountClient({ fetch: signInFetch, ...options, t: nativeT });
/** True when the store could not be read, which is not the same as nothing saved. */
let credentialStoreUnavailable = false;

async function loadSecureCredentials() {
  const result = await readSecureCredentials({
    exists: () => fs.existsSync(CREDENTIALS_FILE),
    isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    readFile: () => fs.readFileSync(CREDENTIALS_FILE),
    decrypt: (buffer) => safeStorage.decryptStringAsync(buffer),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  credentialStoreUnavailable = result.status === "unavailable";
  if (credentialStoreUnavailable) {
    slog(`credential store unreadable after retries (${result.error}); saved keys are not loaded this launch`);
  }
  return result.credentials;
}

async function saveSecureCredentials(credentials) {
  // Writing from an unread store would drop the secrets it could not read.
  if (credentialStoreUnavailable) {
    throw new Error("The operating-system credential store could not be read this launch");
  }
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error("The operating-system credential store is unavailable");
  }
  fs.mkdirSync(path.dirname(CREDENTIALS_FILE), { recursive: true });
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(credentials));
  const temporary = `${CREDENTIALS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, encrypted, { mode: 0o600 });
  fs.renameSync(temporary, CREDENTIALS_FILE);
}

async function secureComposioConfig() {
  const dataDir = desktopDataDir();
  const configPath = path.join(dataDir, "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!config?.composio || typeof config.composio !== "object") return;
    let changed = false;
    const apiKey = config?.composio?.apiKey;
    if (typeof apiKey === "string" && apiKey.trim().startsWith("ak_")) {
      if (!secureCredentials.composioApiKey) {
        secureCredentials.composioApiKey = apiKey.trim();
        await saveSecureCredentials(secureCredentials);
      }
      config.composio.apiKey = "";
      changed = true;
    } else if (typeof apiKey === "string" && apiKey.trim()) {
      config.composio.apiKey = "";
      changed = true;
    }
    // Unread legacy fields, removed so an unused secret is not left in plaintext.
    for (const field of ["key", "url"]) {
      if (Object.hasOwn(config.composio, field)) {
        delete config.composio[field];
        changed = true;
      }
    }
    if (!changed) return;
    const temporary = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, configPath);
  } catch (error) {
    if (error?.code !== "ENOENT") slog(`credential migration failed: ${error?.message ?? error}`);
  }
}

async function secureWorkspaceConfig() {
  secureCredentials = await migrateWorkspaceConfigFile({
    configPath: path.join(desktopDataDir(), "config.json"), credentials: secureCredentials, save: saveSecureCredentials, log: slog,
  });
}

function composioBrokerUrl() {
  return managedComposioBrokerUrl(process.env.OMB_COMPOSIO_BROKER_URL, app.isPackaged);
}

// Finder/Explorer launches have no usable stdio, so the server child's output goes to server.log here.
const LOG_DIR = app.getPath("logs");
const DESKTOP_CRASH_LOG = path.join(LOG_DIR, "desktop-crashes.log"); const macWidgets = createMacWidgets({ helper: app.isPackaged && process.platform === "darwin" && path.join(path.dirname(process.execPath), "widget-sync"), t: nativeT, log: slog });
const DESKTOP_CRASH_LOG_MAX_BYTES = 512 * 1024;
let logStream = null;
let desktopShutdownStarted = false;
import { companionAdvertisedHostedUrl, companionEnabledAtRest, companionOriginTarget, companionPairing, companionPairingRenew, companionDeviceRoutes, companionStartsAtLaunch, companionCloudDesktopAccess, companionRouteOn, dismissCompanionNotice, rememberCompanionRoute, setCompanionMigrationFacts,
  companionBrowserControlAccess, companionRevoke, companionRunning, companionSettings, companionState, rememberCompanionKeepAwake, setCompanionHostedUrl, setCompanionLifecycleListener, setCompanionProviderKeySaver, startCompanion, stopCompanion } from "./companion.mjs";
import { createDesktopCompanionE2E, deviceCounts } from "./companion-e2e-desktop.mjs"; import { startCheckedManagedConnection } from "./managed-companion-start.mjs";
import { autoStartCompanion } from "./companion-autostart.mjs"; import { createCompanionRecovery } from "./companion-restart.mjs";
import { createPhoneLinkRoutes } from "./phone-link-routes.mjs"; import { createCompanionKeepAwake, createKeepAwakeBlocker, reachableForKeepAwake } from "./keep-awake.mjs";
import { createRoutineWakeHold, rememberRoutineWake, routineWakeSettings } from "./routine-wake.mjs";
import { CREDENTIAL_PATCH, credentialSaveError, serveCredentialSaves } from "./credential-patch.mjs";

/** Second wall after preload's reduced bridge: computer-controlling IPC answers only the local server's UI.
 * Declared before any handler registration (temporal dead zone). */
const { isLocalSender: senderIsLocal, localOnly, localOnlySync, setLocalOrigin } = localOriginModule;
/** This computer's page, or My Cloud's own page once it is home (home-window.mjs), or the self-hosted server chosen as home (ownHomePage). */
const localOrHome = (channel, handler) => (event, ...args) => (homeWindow.homePage(event) || ownHomePage(event) ? handler : localOnly(channel, handler))(event, ...args);

const keepAwakeBlocker = createKeepAwakeBlocker({ electronBlocker: powerSaveBlocker, log: slog });
const syncCompanionKeepAwake = createCompanionKeepAwake(keepAwakeBlocker);

const routineWake = createRoutineWakeHold({
  fetchStatus: () => (serverReady && !desktopShutdownStarted
    ? fetch(`http://127.0.0.1:${SERVER_PORT}/api/routines/wake`, { signal: AbortSignal.timeout(5_000), redirect: "error", credentials: "omit" })
      .then((response) => (response.ok ? response.json() : null))
    : Promise.resolve(null)),
  isOnBattery: () => {
    try {
      return powerMonitor.isOnBatteryPower();
    } catch {
      return false;
    }
  },
  blocker: keepAwakeBlocker,
  settings: () => routineWakeSettings(app.getPath("userData")),
  log: (line) => slog(line),
});

function slog(line) {
  try {
    if (!logStream) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      logStream = fs.createWriteStream(path.join(LOG_DIR, "server.log"), { flags: "a" });
    }
    logStream.write(`[${new Date().toISOString()}] ${line}\n`);
  } catch {
  }
}

// Synchronous: a fatal exception can end Electron before an async write flushes.
// uncaughtExceptionMonitor observes Node's fatal path without handling it, so the process still exits.
const readLocalConfig = () => jsonFile(path.join(desktopDataDir(), "config.json")).read(), launchAnalytics = desktopLaunchAnalytics({ app, session, prefs: nativeText.prefs, readConfig: readLocalConfig }); installDesktopActive({ app, session, prefs: nativeText.prefs, windows: appWindows, readConfig: readLocalConfig }); const recordDesktopEvent = (event) => { appendDesktopCrashRecord(DESKTOP_CRASH_LOG, DESKTOP_CRASH_LOG_MAX_BYTES, formatDesktopCrashRecord(event)); launchAnalytics.crashed(event); }; installDesktopCrashListeners({
  appTarget: app,
  processTarget: process,
  record: recordDesktopEvent,
  isShuttingDown: () => desktopShutdownStarted,
  mainWebContents: () => placePage(),
}); const mainStalls = installMainStalls({ app, powerMonitor, record: recordDesktopEvent, focused: () => BrowserWindow.getFocusedWindow() !== null });

let managedCompanionConnector = null;
let companionAccountService = null;
let companionDesiredThisLaunch = false;
let companionLaunchGeneration = 0;
let advertisementTransition = Promise.resolve();

/** Every credential writer goes through this one serialized hook, so concurrent saves never overwrite each other. */
export async function updateSecureCredentialDocument(derive, afterPersist) {
  if (!secureCredentialState) throw new Error("Secure credentials are not ready");
  try {
    return await secureCredentialState.update(derive, afterPersist);
  } finally {
    secureCredentials = secureCredentialState.read(); phonePushAccess.sync();
  }
}

async function ensurePhoneSecretIdentity() {
  const existing = readPhoneSecretIdentity(secureCredentialState?.read() ?? secureCredentials);
  if (existing) {
    phoneSecretIdentity = existing;
    return existing;
  }
  try {
    const created = await createPhoneSecretIdentity();
    await updateSecureCredentialDocument((credentials) =>
      withPhoneSecretIdentity(credentials, created),
    );
    phoneSecretIdentity = created;
    return created;
  } catch (error) {
    phoneSecretIdentity = null;
    slog(`phone credential key unavailable: ${error?.message ?? error}`);
    return null;
  }
}

function publicManagedCompanionState() {
  const access = managedCompanionTunnelAccess(secureCredentials);
  const status = managedCompanionConnector?.getStatus();
  if (status) {
    const publicState = {
      status: status.status,
      configured: status.configured,
      ready: status.ready,
    };
    if (status.endpoint) publicState.url = status.endpoint;
    if (status.retryInMs) publicState.retryInMs = status.retryInMs;
    if (status.error) publicState.error = status.error;
    return publicState;
  }
  return access
    ? { status: "stopped", configured: true, ready: false, url: access.endpoint }
    : { status: "unconfigured", configured: false, ready: false };
}

function decorateDesktopCompanionState(state) {
  syncCompanionKeepAwake(!desktopShutdownStarted && (companionRecovery.active || reachableForKeepAwake(state, tailnetShare.state())), state.keepAwake === true);
  return { ...state, managedConnection: publicManagedCompanionState(), tailnetShare: tailnetShare.state(), relayToken: companionE2E?.relayToken ?? null };
}

async function desktopCompanionState() {
  const state = await companionState(), refusal = companionEnabledAtRest() ? managedRemoteAccessRefusal() : null; return decorateDesktopCompanionState(refusal ? { ...state, error: refusal } : state);
}

function companionLaunchOptions(hostedUrl = null) {
  return {
    resourcesPath: process.resourcesPath,
    harnessPort: SERVER_PORT,
    mutationToken: companionMutationToken,
    hostedUrl,
    // Only an embedded server receives the private half; a dev server must not advertise the public key.
    secretPublicKey: app.isPackaged && serverProc ? phoneSecretIdentity?.publicKey ?? null : null,
    log: slog,
  };
}

function ensureManagedCompanionConnector() {
  if (managedCompanionConnector) return managedCompanionConnector;
  managedCompanionConnector = createManagedCompanionTunnel({
    binaryPath: resolveCloudflaredBinary({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    }),
    guardianEntry: resolveManagedCompanionGuardian({ appPath: app.getAppPath() }),
    runtimeExecutable: process.execPath,
    runtimeRoot: path.join(app.getPath("userData"), "managed-companion-tunnel"),
    onChange: (status) => {
      slog(`managed companion connection ${status.status}`); companionAccountService?.connectorChanged(status);
      if (!companionDesiredThisLaunch) return;
      void reconcileCompanionAdvertisement(status.ready ? status.endpoint : null);
    },
    log: slog,
  });
  return managedCompanionConnector;
}

function reconcileCompanionAdvertisement(
  endpoint,
  ownedGeneration = companionLaunchGeneration,
) {
  const normalizedEndpoint = endpoint || null;
  const work = advertisementTransition.then(async () => {
    if (
      ownedGeneration !== companionLaunchGeneration ||
      !companionDesiredThisLaunch ||
      !companionRunning() ||
      companionAdvertisedHostedUrl() === normalizedEndpoint
    ) {
      return desktopCompanionState();
    }
    const updated = await setCompanionHostedUrl(normalizedEndpoint);
    return { ...updated, managedConnection: publicManagedCompanionState() };
  });
  advertisementTransition = work.then(
    () => {},
    () => {},
  );
  return work;
}

async function startManagedCompanionConnection({ waitForVerification = true } = {}) {
  if (companionAccountCleanupPending(secureCredentials)) {
    return publicManagedCompanionState();
  }
  const access = companionRouteOn("https") ? managedCompanionTunnelAccess(secureCredentials) : null;
  if (!access) return publicManagedCompanionState();
  const target = companionOriginTarget();
  if (!target) return publicManagedCompanionState();
  const operation = ensureManagedCompanionConnector().start({ ...access, originTarget: target });
  if (!waitForVerification) {
    void operation.catch(() => {});
    return publicManagedCompanionState();
  }
  const status = await operation;
  await reconcileCompanionAdvertisement(status.ready ? status.endpoint : null);
  return publicManagedCompanionState();
}

async function startDesktopCompanion({ waitForHosted = true, remember = true, recovery = false, routes = ["wifi", "relay"] } = {}) {
  const refusal = managedRemoteAccessRefusal(); if (refusal) throw new Error(refusal);
  if (!recovery) companionRecovery.cancel();
  companionDesiredThisLaunch = true;
  const generation = ++companionLaunchGeneration; const wasOn = companionSettings().routes;
  const localState = await startCompanion(companionLaunchOptions());
  if (!localState.enabled || localState.error) {
    if (generation === companionLaunchGeneration) companionDesiredThisLaunch = false; // else a newer start or stop decides
    return desktopCompanionState();
  }
  if (remember) for (const route of routes.filter((name) => ["wifi", "relay"].includes(name) && !(wasOn[name].on && !companionRouteOn(name)))) await rememberCompanionRoute(route, true);
  phoneLinkRoutes.touched();
  await startCheckedManagedConnection({ check: () => (companionRouteOn("https") && managedCompanionTunnelAccess(secureCredentials) ? companionAccountService?.checkStoredAddress() : null), start: startManagedCompanionConnection, wait: waitForHosted && routes.length > 0 && !companionRouteOn("relay"), desired: () => companionDesiredThisLaunch });
  return desktopCompanionState();
}

async function stopDesktopCompanion({ remember = true } = {}) {
  companionRecovery.cancel();
  companionDesiredThisLaunch = false;
  companionLaunchGeneration += 1;
  if (remember) { for (const route of ["wifi", "relay", "tailscale", "https"]) await rememberCompanionRoute(route, false); await tailnetShare.apply(companionSettings().routes.tailscale); }
  syncCompanionKeepAwake(false, false);
  await managedCompanionConnector?.stop();
  await stopCompanion();
  return desktopCompanionState();
}

const tailnetShare = createTailnetShare({ check: checkTailscale, allowed: () => remotePolicyAllows({ managed: app.isPackaged && !desktopRemoteAccess, client: managedDesktop }), markerFile: () => path.join(app.getPath("userData"), "tailnet-serve.marker"), httpsPorts: DEFAULT_HTTPS_SERVE_PORTS, log: slog }); const phoneLinkRoutes = createPhoneLinkRoutes({ shareChanged: () => tailnetShare.apply(companionSettings().routes.tailscale), rememberRoute: rememberCompanionRoute, routeOn: companionRouteOn, tailscaleRoute: () => companionSettings().routes.tailscale, dismissNotice: dismissCompanionNotice, state: () => desktopCompanionState(), running: companionRunning, log: slog, changed: (route, on) => (route !== "https" ? companionE2E?.reconcile() : on ? startManagedCompanionConnection({ waitForVerification: false }) : stopManagedCompanionEndpointLocally()),
  wake: () => (!companionRunning() && companionStartsAtLaunch({ remoteClient: Boolean(desktopRemoteAccess), serverReady }) ? startDesktopCompanion({ waitForHosted: false, remember: false }) : null), sleep: () => stopDesktopCompanion({ remember: false }) });
setCompanionMigrationFacts(() => ({ managedAddress: Boolean(managedCompanionTunnelAccess(secureCredentials)) }));

const companionRecovery = createCompanionRecovery({
  down: () => { companionDesiredThisLaunch = false; companionLaunchGeneration += 1; void managedCompanionConnector?.stop().catch(() => {}); },
  start: () => startDesktopCompanion({ waitForHosted: false, remember: false, recovery: true }),
  wanted: () => !desktopShutdownStarted && companionEnabledAtRest() && !companionRunning() && !managedRemoteAccessRefusal(),
  restarted: () => void companionE2E?.reconcile(), settled: () => void desktopCompanionState(), log: slog,
});
setCompanionLifecycleListener(companionRecovery.exited);

/** Stops advertising the hosted route but keeps the retry credentials until remote cleanup is scheduled. */
async function stopManagedCompanionEndpointLocally() {
  await managedCompanionConnector?.stop();
  if (companionDesiredThisLaunch) await reconcileCompanionAdvertisement(null);
  return publicManagedCompanionState();
}

async function activatePersistedManagedCompanionEndpoint() {
  if (companionDesiredThisLaunch) {
    return startManagedCompanionConnection({ waitForVerification: true });
  }
  return publicManagedCompanionState();
}

function installationDisplayName() {
  const hostname = [...os.hostname()]
    .filter((character) => character.codePointAt(0) >= 32 && character.codePointAt(0) !== 127)
    .join("")
    .trim();
  return hostname.slice(0, 80) || "This computer";
}

function ensureCompanionAccountService() {
  if (companionAccountService) return companionAccountService;
  const baseURL = resolveCompanionControlPlaneURL({
    isPackaged: app.isPackaged,
    environment: process.env,
  });
  let client = null;
  if (baseURL) {
    try {
      client = createControlPlaneClient({ baseURL, fetchImpl: signInFetch });
    } catch {
    }
  }
  companionAccountService = createCompanionAccountService({
    client,
    readCredentials: () => secureCredentialState?.read() ?? secureCredentials,
    updateCredentials: updateSecureCredentialDocument,
    identity: {
      name: installationDisplayName(),
      platform:
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "darwin"
            : "linux",
      appVersion: app.getVersion().slice(0, 64),
    },
    newClientInstanceId: randomUUID,
    activatePersistedEndpoint: activatePersistedManagedCompanionEndpoint,
    stopManagedEndpoint: stopManagedCompanionEndpointLocally,
    managedConnectionState: publicManagedCompanionState,
    companionIsOn: () => companionDesiredThisLaunch,
    autoRecover: true,
    onDemand: true,
    managedEndpointNeeded: async () =>
      companionRunning() ? managedEndpointNeed(await companionState().catch(() => null)) : null,
    relay: { capable: () => companionE2E?.enabled === true, legacyDevices: async () => (companionRunning() ? deviceCounts(await companionState().catch(() => null)).legacy : null) }, installationChanged: () => void companionE2E?.prime(),
    log: (line) => slog(line),
  });
  return companionAccountService;
}

// Everything the bug-report bundle needs: config is booleans only and the log is redacted, since it is pasted into public issues.
async function gatherDiagnostics() {
  const serverStatus = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/config`, {
    signal: AbortSignal.timeout(3_000),
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  const performance = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/diagnostics/performance`, { signal: AbortSignal.timeout(3_000) }).then((res) => (res.ok ? res.json() : null)).then((body) => (typeof body?.text === "string" ? body.text : "")).catch(() => "");
  const log = readSafeLogTail(path.join(LOG_DIR, "server.log"));
  const desktopLog = readSafeLogTail(DESKTOP_CRASH_LOG);
  const updaterLog = readSafeLogTail(path.join(LOG_DIR, "updater.log"));
  return buildDiagnosticsReport({
    appInfo: {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      node: process.versions.node,
      packaged: app.isPackaged,
      uptimeSeconds: Math.round(process.uptime()),
    },
    configSummary: serverStatus ?? {}, performance,
    desktopLogTail: desktopLog?.tail ?? "",
    updaterLogTail: updaterLog?.tail ?? "",
    logTail: log?.tail ?? "",
  });
}

let serverStartConflictOnly = false;

function syncPhoneSecretKey(proc) {
  const message = phoneSecretPrivateKeyMessage(phoneSecretIdentity);
  if (!message) return;
  try {
    proc.postMessage(message);
  } catch (error) {
    slog(`phone credential key sync failed: ${error?.message ?? error}`);
  }
}

const cloudEncryption = { available: async () => (await safeStorage.isAsyncEncryptionAvailable()) && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"), encrypt: value => safeStorage.encryptStringAsync(value), decrypt: value => safeStorage.decryptStringAsync(value) }; let activeSignIn = null; const cloudAccountStore = () => (activeSignIn ??= createCloudAccountStore({ file: path.join(app.getPath("userData"), cloudTarget(process.env).file), encryption: cloudEncryption }));
function ensureCloudAccount() {
  if (cloudAccount) return cloudAccount;
  if (!app.isPackaged || desktopRemoteAccess) throw new Error("MausBot Cloud sign-in requires the local desktop app.");
  cloudAccount = createCloudAccountClient({
    store: cloudAccountStore(),
    platform: process.platform, deviceName: os.hostname().slice(0, 100) || "My computer", appVersion: app.getVersion(), origin: cloudTarget(process.env).origin,
    openBrowser: url => shell.openExternal(url), awaitingWake: () => cloudPower.awaiting(), warn: slog, attended: () => { try { const win = mainWindow; return BrowserWindow.getFocusedWindow() !== null || Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) || oneHome.underWay(); } catch { return true; } }, // in front or visible (an inactive app's window too), or a move under way
    onState: state => {
      talk.placeChanged(); chromeRail.accountChanged(state.account?.id ?? null); cloudSync.accountChanged(state.account?.id ?? null); rememberCloudHome(state);
      rememberedHome = rememberedCloudHome(rememberedHome, state);
      sendUpdaterState();
      cloudPower.changed(); computerSharing?.cloudChanged(); try { placesTogether.scopeChanged(); } catch {} try { void botLink?.look(); providerKeysSync?.kick(); } catch {} try { void oneHome.kick(); void homeWindow.changed(); announceAddedCloud(state); railChanged(); } catch {}
      void includedX.onState(state); void includedMeeting.onState(state); void includedPages.onState(state); updatesConsent?.accountChanged(state); accounts.tell();
      try { extensionLogin.accountChanged(state); } catch { /* before main installs it: no sign-in of MausBot to end yet */ }
      refreshCloudMenus();
      announceCloudReady(state);
      if (placePage()?.mainFrame.url.startsWith(`${rendererOrigin()}/`) && !activeRemote(environmentsState) && !desktopRemoteAccess) placePage().send("cloud-account:state-changed", state);
    },
  });
  return cloudAccount;
}

/** The free trial's popup, at most once a day per notice across this computer's page and the Cloud's. */
let trialNotices = null;
function cloudTrialNotices() {
  return trialNotices ??= createTrialNotices(jsonFile(path.join(app.getPath("userData"), "cloud-trial-notices.json")));
}

let brandedBuild = null;
async function readCloudOfferBrand() {
  if (brandedBuild !== null || !app.isPackaged || desktopRemoteAccess) return;
  const status = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/brand`, { signal: AbortSignal.timeout(3_000) })
    .then(res => (res.ok ? res.json() : null)).catch(() => null);
  if (!status || brandedBuild !== null) return;
  brandedBuild = status.source === "file";
  refreshApplicationMenu();
}
function cloudOffersAllowed() {
  return app.isPackaged && !desktopRemoteAccess && brandedBuild === false;
}
async function cloudOffersReady() {
  if (brandedBuild === null && serverReady) await readCloudOfferBrand();
  return cloudOffersAllowed();
}
const menuDate = value => new Intl.DateTimeFormat(nativeText.intlTag(), { day: "numeric", month: "short" }).format(new Date(value));
function cloudHomeEntry() {
  const homeOrigin = cloudAccount?.homeTarget()?.origin ?? null;
  return environmentsState.environments.find(candidate => isCloudHomeEntry(candidate, { homeOrigin, remembered: rememberedHome })) ?? null;
}
function cloudMenuSublabels() {
  const entry = cloudHomeEntry();
  const line = entry ? cloudMenuSublabel(cloudAccount?.state(), menuDate, nativeT) : null;
  return entry && line ? { [entry.id]: line } : {};
}
const cloudColorDot = colorDotIcons(nativeImage);
function cloudMenuOptions(source = "app_menu") {
  return { sublabels: cloudMenuSublabels(), iconFor: cloudColorDot, ...(cloudOffersAllowed() ? { onAddCloud: () => void workspaceMenuAction(() => openCloudAdd(source)) } : {}) };
}
let cloudMenuKey = "";
function refreshCloudMenus() {
  const key = JSON.stringify([cloudOffersAllowed(), cloudMenuSublabels()]);
  if (key === cloudMenuKey) return;
  cloudMenuKey = key;
  refreshApplicationMenu();
}
/** Add a Cloud… is always the sheet on this computer's page, which says what is true now (setting up, one Cloud for now). */
async function openCloudAdd(source) {
  if (!cloudOffersAllowed() || !serverReady) return;
  await cloudAccountRestored();
  if (activeRemote(environmentsState)) persistEnvironments(withActive(environmentsState, LOCAL_ID));
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow({ deferNavigation: true });
  if (!desktopTray?.show()) activateExistingWindow(appWindows());
  const action = source === "app_howto" ? "cloud-add-howto" : "cloud-add";
  await openSettingsIn(win, action);
}
/** Settings `action` on this computer's page in `win`: said to the page when it shows that page, else loaded there. */
async function openSettingsIn(win, action) {
  const page = pageOf(win);
  if (!page.isLoadingMainFrame() && senderIsLocal({ sender: page })) page.send("app:open-settings", action);
  else await page.loadURL(`${rendererOrigin()}/?desktop-settings=${action}`);
}
const announceCloudReady = createCloudReadyNotice({ Notification, focused: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
  sheetOpen: () => cloudBuy.sheetOpen(), name: () => cloudLook.current().name, shown: () => cloudAccount?.checkoutDone(), t: nativeT,
  open: () => { if (!desktopTray?.show()) activateExistingWindow(appWindows()); void workspaceMenuAction(() => (homeWindow.cloudOrigin() ? showHome({ place: "cloud" }) : connectCloudHome())); } });

function ensureManagedDesktop() {
  if (managedDesktop) return managedDesktop;
  if (!app.isPackaged || desktopRemoteAccess) throw new Error("Organization sign-in requires the installed desktop app running on this computer.");
  const encryption = {
    available: async () => (await safeStorage.isAsyncEncryptionAvailable()) &&
      (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
    encrypt: value => safeStorage.encryptStringAsync(value),
    decrypt: value => safeStorage.decryptStringAsync(value),
  };
  const store = createManagedDesktopStore({ file: path.join(app.getPath("userData"), "company-connection.bin"), encryption });
  orgLibrary = createOrgLibrary({
    dataDir: path.join(desktopDataDir(), "org-library"),
    store: createManagedDesktopStore({ file: path.join(app.getPath("userData"), "company-library.bin"), encryption }),
    fetchBytes: (route, maxBytes, options) => managedDesktop.fetchLibraryBytes(route, maxBytes, options),
    relay: library => managedDesktopRelay.sendLibrary(serverProc, library),
    appVersion: app.getVersion(),
    log: message => slog(message),
  });
  managedDesktop = createManagedDesktopClient({
    store, platform: process.platform, deviceName: os.hostname().slice(0, 100) || "My computer",
    applyConnection: connection => managedDesktopRelay.send(serverProc, connection),
    applyPolicy: policy => managedDesktopRelay.sendPolicy(serverProc, policy),
    migrateIdentity: identity => managedDesktopRelay.sendIdentity(serverProc, identity),
    library: orgLibrary,
    appVersion: app.getVersion(),
    openBrowser: url => shell.openExternal(url),
    onState: state => {
      if (state.status === "license-expired") companyBackupController?.abort(); void phoneLinkPolicy.recheck();
      const lost = ["signed-out", "reauth-required"].includes(state.status), withoutStorage = state.status === "connected" && !state.cloudBackups;
      if (lost || withoutStorage) {
        companyBackupConfigurationRevision++;
        companyBackupController?.abort();
        preparedCompanyRestore = null;
        if (withoutStorage) void companyBackupSchedule?.forget().catch(() => {});
        publishCompanyBackupState({ busy: Boolean(companyBackupController) });
      }
      companyBackupSchedule?.reconcile();
      // Remote pages never receive local identity events, even in a window that once subscribed locally.
      if (placePage()?.mainFrame.url.startsWith(`${rendererOrigin()}/`) && !activeRemote(environmentsState) && !desktopRemoteAccess) placePage().send("organization:state-changed", state);
    },
  });
  companyBackupSchedule = createCompanyBackupSchedule({
    store: createManagedDesktopStore({ file: path.join(app.getPath("userData"), "company-backup-schedule.bin"), encryption }),
    scope: companyBackupScope,
    run: async (signal, scope) => {
      if (companyBackupController || preparedCompanyRestore || companyRestoreCommitting || desktopShutdownStarted) throw companyBackupDeferred();
      const proc = serverProc;
      const status = await localBackupStatus(proc);
      if (status.busy || status.pendingRestore) throw companyBackupDeferred();
      const clientState = await collectCompanyBackupClientState(signal, scope, proc);
      signal.throwIfAborted();
      const current = companyBackupScope();
      if (!current || current.key !== scope.key || current.generation !== scope.generation || proc !== serverProc || preparedCompanyRestore || companyRestoreCommitting) throw companyBackupDeferred();
      return runCompanyBackup("backup", { clientState }, { signal, scope });
    },
    onState: schedule => publishCompanyBackupState({ ...companyBackupState, schedule }),
  });
  return managedDesktop;
}

function companyBackupScope() {
  if (desktopShutdownStarted || desktopRemoteAccess || !serverReady || !serverProc || activeEnvironment(environmentsState)) return null;
  const client = managedDesktop, connection = client?.connection(), state = client?.state();
  if (!connection || state?.status !== "connected" || !state.cloudBackups || connection.expiresAt <= Date.now()) return null;
  const dataDir = path.resolve(desktopDataDir());
  return { key: JSON.stringify([connection.portalOrigin, connection.organizationId, connection.email, dataDir]),
    adopts: saved => {
      try {
        const value = JSON.parse(saved);
        return Array.isArray(value) && value.length === 5 && typeof value[3] === "string" && value[0] === connection.portalOrigin &&
          value[1] === connection.organizationId && value[2] === connection.email && value[4] === dataDir;
      } catch { return false; }
    },
    generation: client.backupGeneration() };
}

function companyBackupDeferred() {
  return Object.assign(new Error("Wait for this installation to be available for its daily backup."), { code: "workspace_busy" });
}

function collectCompanyBackupClientState(signal, scope, proc) {
  const win = mainWindow, contents = pageOf(win), frame = contents?.mainFrame;
  if (companyBackupClientStateRequest || !win || win.isDestroyed() || desktopRemoteAccess || activeEnvironment(environmentsState) ||
      !frame?.url.startsWith(`${rendererOrigin()}/`)) return Promise.reject(companyBackupDeferred());
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const finish = (error, value) => {
      if (companyBackupClientStateRequest?.requestId !== requestId) return;
      companyBackupClientStateRequest = null;
      clearTimeout(timer); signal.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => finish(companyBackupDeferred());
    const timer = setTimeout(abort, 10_000); timer.unref?.();
    companyBackupClientStateRequest = { requestId, win, contents, frame, url: frame.url, scope, proc, finish };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    try { contents.send("company-backups:collect-client-state", { requestId }); }
    catch { abort(); }
  });
}

function receiveCompanyBackupClientState(event, input) {
  const pending = companyBackupClientStateRequest;
  if (!pending || input?.requestId !== pending.requestId || event.sender !== pending.contents || event.senderFrame !== pending.frame) return;
  const scope = companyBackupScope();
  if (pending.win !== mainWindow || mainWindow.isDestroyed() || pending.url !== pending.frame.url ||
      !workspaceSenderAllowed(event, placePage(), environmentsState, rendererOrigin()) ||
      procUnavailable() || !scope || scope.key !== pending.scope.key || scope.generation !== pending.scope.generation) {
    pending.finish(companyBackupDeferred()); return;
  }
  function procUnavailable() { return pending.proc !== serverProc || !serverReady || desktopRemoteAccess || desktopShutdownStarted; }
  const value = input.clientState;
  if (input.unavailable || !value || typeof value !== "object" || Array.isArray(value) ||
      Object.values(value).some(entry => typeof entry !== "string") || Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 ** 2) {
    pending.finish(companyBackupDeferred()); return;
  }
  pending.finish(null, Object.fromEntries(Object.entries(value)));
}

function publishCompanyBackupState(value) {
  companyBackupState = { ...value, ...(companyBackupSchedule ? { schedule: companyBackupSchedule.state() } : {}) };
  if (!activeRemote(environmentsState) && !desktopRemoteAccess && placePage()?.mainFrame.url.startsWith(`${rendererOrigin()}/`)) placePage().send("company-backups:state-changed", companyBackupState);
}

function localBackupRequest(proc, route, init = {}) {
  if (!proc || proc !== serverProc || !serverReady || !/^\/api\/workspace-backup\/(?:status|export|upload|preview|restore|download\/[A-Za-z0-9_-]+)$/.test(route)) {
    throw new Error("This installation changed. Start this backup operation again.");
  }
  return fetch(`http://127.0.0.1:${SERVER_PORT}${route}`, { ...init, redirect: "error", credentials: "omit",
    headers: { ...Object.fromEntries(new Headers(init.headers)), [DESKTOP_MUTATION_HEADER]: desktopMutationToken } });
}

async function localBackupStatus(proc) {
  const response = await localBackupRequest(proc, "/api/workspace-backup/status", { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Local backup status is unavailable. Try again when this installation is ready.");
  const status = await response.json();
  if (proc !== serverProc || typeof status.busy !== "boolean" || typeof status.pendingRestore !== "boolean") throw new Error("This installation changed. Check backup status again.");
  return status;
}

async function runCompanyBackup(kind, input, scheduled = null) {
  if (companyBackupController || companyRestoreCommitting || desktopShutdownStarted || (scheduled && preparedCompanyRestore)) throw companyBackupDeferred();
  const client = ensureManagedDesktop(), connection = client.connection();
  if (!connection || !client.state().cloudBackups) throw new Error("Connect your organization and ask its administrator to enable cloud backups first.");
  const generation = client.backupGeneration();
  if (scheduled) {
    scheduled.signal.throwIfAborted();
    const scope = companyBackupScope();
    if (!scope || scope.key !== scheduled.scope.key || scope.generation !== scheduled.scope.generation) throw companyBackupDeferred();
  }
  const proc = serverProc, controller = new AbortController();
  const cancelScheduled = () => controller.abort();
  scheduled?.signal.addEventListener("abort", cancelScheduled, { once: true });
  const deadline = setTimeout(() => controller.abort(), 2 * 60 * 60_000); deadline.unref?.();
  companyBackupController = controller;
  preparedCompanyRestore = null;
  publishCompanyBackupState({ busy: true, kind });
  const progress = progress => publishCompanyBackupState({ busy: true, kind, progress });
  try {
    const status = await localBackupStatus(proc);
    if (status.pendingRestore) {
      publishCompanyBackupState({ busy: false, pendingRestore: true });
      throw new Error("Restart OpenMausBot to finish the pending restore before starting another backup operation.");
    }
    if (status.busy) throw companyBackupDeferred();
    const transfers = createCompanyBackups({
      tempRoot: path.join(app.getPath("temp"), "openmaus-company-backups"),
      localRequest: (route, init) => localBackupRequest(proc, route, init),
      portalRequest: (route, options) => client.requestBackup(route, { ...options, generation }),
      availableBytes: async temporary => {
        const volumes = await Promise.all([fs.promises.statfs(temporary), fs.promises.statfs(desktopDataDir())]);
        return Math.min(...volumes.map(volume => volume.bavail * volume.bsize));
      },
    });
    const result = kind === "backup" ? await transfers.backup({ ...input, appVersion: app.getVersion() }, controller.signal, progress)
      : await transfers.prepareRestore(input, controller.signal, progress);
    controller.signal.throwIfAborted();
    if (proc !== serverProc || client.backupGeneration() !== generation || client.connection()?.deviceId !== connection.deviceId) throw new Error("This installation or its organization connection changed.");
    if (kind === "restore") preparedCompanyRestore = { id: result.id, proc, deviceId: connection.deviceId };
    publishCompanyBackupState({ busy: false, ...(kind === "backup" ? { lastBackupAt: Date.now() } : {}) });
    return result;
  } catch (error) {
    const message = controller.signal.aborted ? "Cloud backup cancelled. This installation has not been replaced."
      : error?.name === "CompanyBackupError" ? error.message : "Cloud backup could not complete. Check your organization connection and available disk space, then try again.";
    publishCompanyBackupState({ busy: false, pendingRestore: companyBackupState.pendingRestore, message });
    throw Object.assign(new Error(message), error?.code === "workspace_busy" ? { code: "workspace_busy" } : {});
  } finally {
    clearTimeout(deadline);
    scheduled?.signal.removeEventListener("abort", cancelScheduled);
    if (companyBackupController === controller) companyBackupController = null;
  }
}

function syncDesktopMutationToken(proc) {
  postDesktopMutationToken(proc, desktopMutationToken, companionMutationToken, slog);
}

const savePhoneSecretOnce = createPhoneSecretSaveCoordinator((target, value) =>
  saveWorkspaceCredential(target, value),
);

const boatSignInStore = createBoatSignInStore({ packaged: app.isPackaged, read: () => secureCredentialState?.read() ?? secureCredentials, update: (derive) => updateSecureCredentialDocument(derive), log: slog });
const mcpSignInKey = createMcpSignInKey({ packaged: app.isPackaged, available: cloudEncryption.available, unreadable: () => credentialStoreUnavailable, read: () => secureCredentialState?.read() ?? secureCredentials, update: (derive) => updateSecureCredentialDocument(derive), log: slog }); const receivePhoneSecretSave = createPhoneSecretSaveReceiver(savePhoneSecretOnce, slog);

async function startServerOn(port, dataDir = runningDataDir ?? startupEnvironmentDir(environmentsState, desktopDataDir())) {
  if (desktopShutdownStarted) return { proc: null, abort: true };
  const { entry, compileCacheDir } = serverChildLaunch({
    resourcesPath: process.resourcesPath,
    userData: app.getPath("userData"),
  });
  const childEnv = managedComposioChildEnvironment(composioBrokerUrl(), secureCredentials, {
    // The parent owns the data-dir lease; a child only validates it, so fallback-port children never replace it.
    ...process.env, ...systemProxy.latest(), ...desktopDataDirLease.utilityServerLeaseEnvironment(),
    OMB_DATA_DIR: dataDir,
    // Fail-closed until this process sends the private connection; never a descriptor inherited from the shell.
    OMB_DESKTOP_PARENT: "1",
    OMB_EXTENSION_IDS: extensionIds(process.env, app.isPackaged),
    OMB_DESKTOP_LAUNCH_ID: desktopLaunchId, ...(nativeText.prefs.analytics() === false ? { OMB_USAGE_DATA_OPTED_OUT: "1" } : {}),
    OMB_STATIC_DIR: path.join(process.resourcesPath, "ui"),
    OMB_RESOURCES_PATH: process.resourcesPath, OMB_DESKTOP_PACKAGED: app.isPackaged ? "1" : "0",
    OMB_SKILLS_DIR: path.join(process.resourcesPath, "skills"),
    OMB_PORT: String(port), ...serverPoolEnvironment(),
    OMB_APP_VERSION: app.getVersion(),
    OMB_USER_DATA: app.getPath("userData"), OMB_HOST_LOCALE: app.isReady() ? app.getSystemLocale() : "", // a Mac or Windows app has no LANG
    ...(secureCredentials.composioApiKey
      ? { COMPOSIO_API_KEY: secureCredentials.composioApiKey }
      : {}),
    OMB_CREDENTIAL_STORE: credentialStoreUnavailable ? "unavailable" : "ok",
    ...workspaceCredentialEnv(secureCredentials), ...boatSignInEnv(secureCredentials, app.isPackaged), ...mcpSignInKey.env(),
  });
  registryRecovery.childEnv(childEnv, dataDir); // never a choice inherited from the shell; a person's own, once
  delete childEnv.OMB_BROWSER_CONNECTION; if (app.isPackaged) delete childEnv.OMB_TEST_COOKIE_KEY; // a live test's fixture key; never a packaged app's
  delete childEnv.OMB_SERVER_COMPILE_CACHE;
  if (compileCacheDir) childEnv.OMB_SERVER_COMPILE_CACHE = compileCacheDir;
  slog(`fork ${entry} port=${port}`); launchRecord.mark("serverForked");
  const proc = utilityProcess.fork(entry, [], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  registryRecovery.forked(dataDir); macWidgets.watch(dataDir);
  let resolveServerExit;
  utilityServerExits.set(proc, new Promise((resolve) => { resolveServerExit = resolve; }));
  const listening = listeningSignal();
  proc.stdout?.on("data", (d) => {
    listening.hear(String(d)); if (listening.heard()) launchRecord.mark("serverListening");
    slog(`[out] ${String(d).trimEnd()}`);
  });
  proc.stderr?.on("data", (d) => slog(`[err] ${String(d).trimEnd()}`));
  proc.on("message", (message) => {
    if (!serverSupervisor.isCurrent(proc)) return;
    try {
      if (browserPanes.receive(proc, message) || trustedApprovalMode.receive(proc, message)) return;
      if (managedDesktopRelay.receive(proc, message) || extensionLogin.receive(message)) return;
      if (orgLibrary?.receive(message)) return;
      if (receiveLocation(proc, message, { current: () => serverSupervisor.isCurrent(proc), ask: options => dialog.showMessageBox(options), t: nativeT, createView: options => new WebContentsView(options) })) return;
      if (boatSignInStore.receive(proc, message) || receivePhoneSecretSave(proc, message) || oneHome.receive(proc, message) || tailnetShare.receive(message) || routineWake.receive(message) || managedComposio.receive(message)) return;
    } catch (error) {
      slog(`desktop private sync rejected: ${error?.message ?? error}`);
    }
  });
  proc.once("spawn", () => {
    slog(`spawned pid=${proc.pid}`); launchAnalytics.stage("server_spawned"); launchRecord.mark("serverSpawned");
    if (!serverSupervisor.isCurrent(proc)) return;
    syncDesktopMutationToken(proc); void tailnetShare.attach(proc, port, companionSettings().routes.tailscale);
    syncPhoneSecretKey(proc); grantLocalComputer(proc, (child) => serverSupervisor.isCurrent(child)); browserPanes.attach(proc);
  });
  let exited = false;
  proc.once("exit", (code) => {
    exited = true;
    registryRecovery.exited(dataDir, code);
    trustedApprovalMode.rejectProcess(proc);
    managedDesktopRelay.rejectProcess(proc);
    resolveServerExit();
    slog(`exited code=${code}`);
  });
  serverSupervisor.watch(proc); const restore = restoreStarts.begin(dataDir); const bootTimeoutMs = bootTimeoutFor(dataDir); // a restore is installed before the child listens: restoreStarts says so on the splash and in the window
  const identity = await pollServerIdentity({
    port,
    pid: () => proc.pid,
    bootTimeoutMs,
    isExited: () => exited || desktopShutdownStarted,
    isListening: listening.heard, listened: listening.announced,
    listeningGraceMs: SERVER_LISTENING_GRACE_MS,
  }); restoreStarts.end(restore, identity.outcome);
  // The spawn-time post races the server child's listener registration (the child attaches its
  // private-message listener only after its module has finished loading). Re-post the capabilities
  // once the server reports ready; applying them is idempotent, a token is required before the
  // desktop window can sign in locally, and without the grant "This computer" refuses every bot.
  if (identity.outcome === "ready" && serverSupervisor.isCurrent(proc)) {
    syncDesktopMutationToken(proc); grantLocalComputer(proc, (child) => serverSupervisor.isCurrent(child));
    return { proc };
  }
  slog(bootFailureMessage(port, identity));
  const stopped = await stopUtilityServer(proc);
  if (!stopped) {
    slog(`child on port ${port} did not exit after termination; refusing to start a sibling server`);
  }
  if (stopped && registryRecovery.stopFor(dataDir)?.needsPerson) return { proc: null, reason: "registry-stop", abort: true }; // a choice is asked for: no retry, no other port
  launchAnalytics.serverFailed(stopped ? identity.outcome : "stuck-child"); return { proc: null, reason: stopped ? identity.outcome : "stuck-child", abort: !stopped || restoreWaitRanOut(identity, bootTimeoutMs) }; // no other port, no second pass: each would install the restore again
}

async function startServerPackaged() {
  let everyPortForeignOwned = true;
  await bootHeadStart.take("proxy");
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const port of DESKTOP_PORTS) {
      if (desktopShutdownStarted) return false;
      const started = await startServerOn(port);
      if (started.proc) {
        SERVER_PORT = port;
        if (serverSupervisor.ready(started.proc)) { launchAnalytics.stage("server_ready"); return true; }
      }
      if (started.abort) return false;
      if (started.reason !== "foreign-owner") everyPortForeignOwned = false;
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  serverStartConflictOnly = everyPortForeignOwned;
  return false;
}

const managedComposio = createManagedComposioRegistration({ brokerUrl: composioBrokerUrl, readCredentials: () => secureCredentials, updateCredentials: updateSecureCredentialDocument, changed: syncManagedComposioCredentials, log: slog });
function checkInManagedComposio() {
  if (!desktopRemoteAccess && app.isPackaged && !credentialStoreUnavailable) void managedComposio.start();
}

function syncManagedComposioCredentials() {
  if (!serverProc) return;
  try {
    serverProc.postMessage({
      type: "openmausbot:managed-composio", retrying: managedComposio.trying(),
      access: managedComposioAccess(composioBrokerUrl(), secureCredentials),
    });
  } catch (error) {
    slog(`connected-apps credential sync failed: ${error?.message ?? error}`);
  }
}

const bootErrorPage = () => buildErrorPage({ allPortsOccupied: serverStartConflictOnly, logDir: LOG_DIR, keepTrying: alwaysOnHome.on(), restore: restoreStarts.failureText(runningDataDir ?? desktopDataDir()) }, nativeText);
const registryRecovery = createRegistryRecovery({
  text: nativeText, logDir: LOG_DIR, log: slog, fallbackPage: bootErrorPage,
  serverDown: () => !serverReady && !serverProc, restart: startServerPackaged, quit: () => app.quit(),
});
let cuaReady = Promise.resolve({ mode: "unavailable", reason: "not-started" });
const androidDevice = createAndroidDeviceController({ resourcesPath: process.resourcesPath });
const displayMediaGuard = createDisplayMediaGuard();
let displayMediaRequestCount = 0;

function rendererOrigin() {
  return new URL(app.isPackaged || desktopRemoteAccess ? `http://127.0.0.1:${SERVER_PORT}` : DEV_URL).origin;
}

function respondToDisplayMediaRequest(callback, response) {
  const error = invokeDisplayMediaCallback(callback, response);
  if (error && response.video) {
    console.error("[screen-preview] failed to deliver selected source:", error);
  }
}

function notifyDesktopViewer(open) {
  if (!desktopViewerOwner?.isDestroyed()) {
    desktopViewerOwner.send("desktop-viewer:state", {
      open,
      contextId: desktopViewerContextId,
    });
  }
}

function openDesktopViewer(owner, rawUrl, rawTitle, contextId) {
  if (!owner || owner.isDestroyed()) throw new Error("The OpenMausBot window is unavailable");
  const url = desktopViewerUrl(rawUrl);
  const titleCandidate = Object.prototype.toString.call(rawTitle) === "[object String]" ? rawTitle.trim() : "";
  const title = titleCandidate ? titleCandidate.slice(0, 80) : nativeT("native.viewer.fallbackTitle");

  const nextContextId =
    Object.prototype.toString.call(contextId) === "[object String]" ? contextId.slice(0, 120) : null;

  // Clear the ref first so the stale window's close handler no-ops; a token-bearing URL is never retained.
  if (desktopViewerWindow && !desktopViewerWindow.isDestroyed()) {
    const previous = desktopViewerWindow;
    const previousOwner = desktopViewerOwner;
    const previousContextId = desktopViewerContextId;
    desktopViewerWindow = null;
    previous.close();
    if (previousContextId !== nextContextId && previousOwner && !previousOwner.isDestroyed()) {
      previousOwner.send("desktop-viewer:state", { open: false, contextId: previousContextId });
    }
  }
  desktopViewerOwner = pageOf(owner);
  desktopViewerContextId = nextContextId;

  const viewer = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 760,
    minHeight: 520,
    parent: owner,
    modal: false,
    show: false,
    title,
    icon: APP_ICON,
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // Non-persistent partition: provider cookies stay out of the app renderer and die on exit.
      partition: "openmausbot-desktop-viewer",
    },
  });
  desktopViewerWindow = viewer;
  const viewerOrigin = url.origin;

  viewer.webContents.session.setPermissionCheckHandler((_webContents, permission, requestingOrigin) =>
    desktopViewerPermissionAllowed(permission, requestingOrigin, viewerOrigin),
  );
  viewer.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) =>
    callback(desktopViewerPermissionAllowed(permission, details?.requestingUrl || webContents.getURL(), viewerOrigin)),
  );

  // A child window gets keystrokes only once focused; unfocused, typing lands in the app's composer.
  viewer.once("ready-to-show", () => {
    if (viewer.isDestroyed()) return;
    viewer.show();
    viewer.focus();
    viewer.webContents.focus();
  });
  viewer.on("closed", () => {
    if (desktopViewerWindow !== viewer) return;
    desktopViewerWindow = null;
    notifyDesktopViewer(false);
    desktopViewerOwner = null;
    desktopViewerContextId = null;
  });
  viewer.on("page-title-updated", (event) => {
    event.preventDefault();
    viewer.setTitle(title);
  });
  viewer.webContents.setWindowOpenHandler(({ url: target }) => {
    try {
      const external = desktopViewerUrl(target);
      void shell.openExternal(external.toString());
    } catch {
    }
    return { action: "deny" };
  });
  viewer.webContents.on("will-navigate", (event, target) => {
    if (sameDesktopViewerOrigin(target, viewerOrigin)) return;
    event.preventDefault();
    try {
      void shell.openExternal(desktopViewerUrl(target).toString());
    } catch {
    }
  });
  viewer.webContents.on("did-fail-load", (_event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3 || viewer.isDestroyed() || failedUrl.startsWith("data:")) return;
    void viewer.loadURL(desktopViewerErrorPage(description || nativeT("native.viewer.noResponse"), url.toString(), nativeText));
  });

  notifyDesktopViewer(true);
  void viewer.loadURL(url.toString()).catch((error) => {
    if (viewer.isDestroyed()) return;
    void viewer.loadURL(desktopViewerErrorPage(error?.message ?? nativeT("native.viewer.noResponse"), url.toString(), nativeText));
  });
  return true;
}

function ensureDesktopWorkspace(owner) {
  if (!owner || owner.isDestroyed()) throw new Error("The OpenMausBot window is unavailable");
  if (desktopWorkspaceManager) {
    if (desktopWorkspaceOwner !== owner) {
      throw new Error("The two-desktop view belongs to another app window");
    }
    return desktopWorkspaceManager;
  }

  desktopWorkspaceOwner = owner;
  const manager = createDesktopWorkspaceManager({
    owner, page: { zoom: () => pageOf(owner)?.getZoomFactor(), size: () => pageSize(owner), toWindow: (bounds) => pageToWindow(owner, bounds) },
    createView: (options) => new WebContentsView(options),
    partitionPrefix: `openmausbot-desktop-workspace-${randomUUID()}`,
    notify: (state) => {
      if (!owner.isDestroyed() && !pageOf(owner).isDestroyed()) {
        pageOf(owner).send("desktop-workspace:state", state);
      }
    },
  });
  desktopWorkspaceManager = manager;

  // Native child views outlive the renderer DOM; close both panes so no secret-bearing noVNC URL survives.
  pageOf(owner).on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) manager.closeAll();
  });
  pageOf(owner).on("render-process-gone", () => manager.closeAll());
  owner.once("closed", () => {
    manager.closeAll();
    if (desktopWorkspaceManager === manager) {
      desktopWorkspaceManager = null;
      desktopWorkspaceOwner = null;
    }
  });
  return manager;
}

function desktopWorkspaceForEvent(event, create = false) {
  const owner = mainWindow;
  if (!owner || owner.isDestroyed() || event.sender !== pageOf(owner)) {
    throw new Error("The two-desktop view is available only to the main app window");
  }
  if (desktopWorkspaceManager && desktopWorkspaceOwner !== owner) {
    throw new Error("The two-desktop view belongs to another app window");
  }
  return create ? ensureDesktopWorkspace(owner) : desktopWorkspaceManager;
}

ipcMain.on("screen:preview-intent", localOnlySync("screen:preview-intent", (event) => {
  event.returnValue = displayMediaGuard.begin(event.senderFrame);
}));

ipcMain.on("desktop:unread-count", (event, value) => {
  const sender = windowOf(event.sender);
  if (!sender || sender !== mainWindow || sender.isDestroyed()) return;
  unreadCount = normalizeUnreadCount(value);
  applyUnreadBadge(sender);
});

const { LOCAL_ID, activeEnvironment, activeRemote, allowedOrigins, bootEnvironmentDir, otherPlaces, savedPlace, startupEnvironmentDir, withActive, withEnvironment, withEnvironmentLook, withLocalEnvironment, withMicrophone, withPlaceColor, withPlaceName, withoutEnvironment, withOwnCloud, withTeam, placesMenuOptions, workspaceMenuTemplate, workspaceNavigationAllowed, workspaceSenderAllowed, workspaceSummary, workspaceWindowTitle } = environmentsModule;
let environmentsState = { environments: [], activeId: LOCAL_ID };
let computerSharing;

let sharedComputersAllowed = false;

async function refreshSharedComputersAllowed() {
  sharedComputersAllowed = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/config`, { signal: AbortSignal.timeout(3_000) })
    .then((res) => (res.ok ? res.json() : null))
    .then((status) => status?.features?.sharedComputers === true)
    .catch(() => false);
  return sharedComputersAllowed;
}

const cloudAwakeNow = async () => { const account = cloudAccount; if (!account) return false; if (Date.now() - (account.state().verifiedAt ?? 0) >= 5_000) await account.refresh(); return Date.now() - (account.state().verifiedAt ?? 0) < 5_000; }; function sharingController() {
  computerSharing ??= createComputerSharing({
    file: path.join(app.getPath("userData"), "computer-sharing.json"),
    // Each holds provider API keys and sessions.json: a broad share must never reach them.
    protectedPaths: [desktopDataDir(), cleanWorkspaceDir(desktopDataDir()), profilesDir(desktopDataDir())],
    fetch: (...args) => session.defaultSession.fetch(...args),
    environments: () => environmentsState.environments, localEnvironments: () => ownEnvironmentIds([desktopDataDir(), runningDataDir]),
    enabled: refreshSharedComputersAllowed, t: nativeT, serverPorts: () => [SERVER_PORT],
    cloud: lendingTarget.cloud, myCloud: lendingTarget.environment, ownClouds: lendingTarget.places, screen: screenControl.now, askForScreen, power: cloudPower, cloudPower: origin => cloudAccount?.powerOf?.(origin) ?? null, reconnect: reconnectCloud,
    prompt: createAskPrompt({ t: nativeT, dialog, window: () => mainWindow, idleSeconds: () => powerMonitor.getSystemIdleState(1) === "unknown" ? null : powerMonitor.getSystemIdleTime() }), startScreen: screenControl.start, confirmTerminal: () => lendingDialogs.lendTerminal(true, () => sharingController().lendTerminal(true)), log: slog,
    linkHeaders: async env => ({ cookie: (await session.defaultSession.cookies.get({ url: env.origin })).map(cookie => `${cookie.name}=${cookie.value}`).join("; ") }),
    onChange: summary => { lendingIndicator().update(summary); loginItem.follow(summary.lending.length > 0); linkCommandsFact.observe(summary); try { placesTogether.commandsChanged(summary.terminal === true); } catch {} },
    cuaConnection: () => cuaReady, screenLocked: () => powerMonitor.getSystemIdleState(1) === "locked", idleSeconds: () => powerMonitor.getSystemIdleState(1) === "unknown" ? null : powerMonitor.getSystemIdleTime(),
    hostControl: createHostScreenLease({ url: () => `http://127.0.0.1:${SERVER_PORT}/api/desktop/shared-computer-control`, headers: () => desktopServerHeaders({}, { packaged: app.isPackaged, token: desktopMutationToken }) }),
  });
  return computerSharing;
}

const cleanWorkspace = createCleanWorkspace({ t: nativeT, turn: () => placeSwitch.turn(), dataDir: desktopDataDir, running: () => runningDataDir, swap: (dir, how) => switchLocalEnvironmentTo(dir, LOCAL_ID, true, how?.background === true), allowed: () => app.isPackaged && !desktopRemoteAccess, changed: () => { computerSharing?.cloudChanged(); void oneHome.kick(); try { placesTogether.scopeChanged(); void botLink?.serverChanged(); } catch {} }, log: slog }); const lendingTarget = createLendingTarget({ account: () => cloudAccount, clean: cleanWorkspace, environments: () => environmentsState.environments, ownHome: () => ownHome?.home() ?? null });
const screenControl = createScreenControl({ connection: () => cuaReady, remote: () => Boolean(desktopRemoteAccess), request: requestComputerUse, log: slog });
let screenAskedAt = -Infinity;
/** Computer control starts again, as Settings' Retry does, which asks macOS for what it never asked; at most every 10 minutes. */
function askForScreen(connection) {
  if (process.platform !== "darwin" || desktopRemoteAccess || macPermissionPromptsDisabled() || !missingPermissions(connection?.reason).length || Date.now() - screenAskedAt < 10 * 60_000) return;
  screenAskedAt = Date.now();
  void requestComputerUse().catch(error => slog(`computer control: ${error?.message ?? error}`));
}
/** A Cloud of the person's own whose session in this window ended: a new one from the Admin's code for that very Cloud. */
function reconnectCloud(origin) {
  const other = otherOwnClouds(cloudAccount?.state().clouds).find(cloud => cloud.origin === origin);
  return signInCloudSession({ origin, mine: other ? origin : myCloud(), pair: () => ensureCloudAccount().pairHome(other?.id ?? null), fetch: (...args) => session.defaultSession.fetch(...args) });
}
const loginItem = createOpenAtLogin({ app, file: path.join(app.getPath("userData"), "open-at-login.json"), home: os.homedir() });
installOpenAtLogin({ ipcMain, guard: localOrHome, loginItem, changed: refreshApplicationMenu }); const alwaysOnHome = installAlwaysOnHome({ ipcMain, guard: localOnly, loginItem, changed: refreshApplicationMenu, file: path.join(app.getPath("userData"), "always-on-home.json"), blocker: keepAwakeBlocker, isOnBattery: () => powerMonitor.isOnBatteryPower(), updates: unattendedUpdates, lending: () => computerSharing?.lendingSomewhere() === true, log: slog });
let hiddenStart = false;

async function openCloudSettings() {
  if (!app.isPackaged || desktopRemoteAccess || !serverReady) return;
  if (homeWindow.cloudOrigin()) {
    await showHome({ place: "cloud" });
    if (!desktopTray?.show()) activateExistingWindow(appWindows());
    placePage()?.send("app:open-settings", "cloud-settings");
    return;
  }
  if (activeRemote(environmentsState)) persistEnvironments(withActive(environmentsState, LOCAL_ID));
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow({ deferNavigation: true });
  if (!desktopTray?.show()) activateExistingWindow(appWindows());
  await openSettingsIn(win, "cloud-settings");
}

const lendingActivity = createActivityWindow({ BrowserWindow, icon: APP_ICON, background: () => windowBackground(nativeTheme.shouldUseDarkColors),
  entries: () => sharingController().activity(undefined, 200),
  locale: nativeText.intlTag });
let lendingTray = null;
function lendingIndicator() {
  lendingTray ??= createLendingIndicator({
    Tray: linuxTray?.Borrowed ?? Tray, Menu, nativeImage, Notification, iconPath: APP_ICON, t: nativeT, onPause: () => sharingController().pause(), onActivity: () => lendingActivity.show(),
    onResume: () => void sharingController().resume()?.catch(error => slog(`lending resume: ${error?.message ?? error}`)), onStartScreen: () => void screenControl.start(),
    onTerminal: on => void lendingDialogs.lendTerminal(on, () => sharingController().lendTerminal(on)).catch(error => slog(`lending terminal: ${error?.message ?? error}`)), onQuit: process.platform === "win32" || linuxTray ? () => app.quit() : null,
  });
  return lendingTray;
}

/** A server saved by hand that no Cloud rule lends: never My Cloud, another Cloud of the person's own, a team's Cloud or the server their bots moved to. */
const lendableServer = env => Boolean(env?.origin) && env.kind !== "local" && !env.home && !env.cloud && !env.team && env.origin !== cloudAccount?.homeTarget()?.origin && !cloudAccount?.isOwnCloud(env.origin) && env.origin !== ownHome?.home()?.origin;

function environmentsFile() {
  return path.join(app.getPath("userData"), cloudTarget(process.env).environments);
}

const environmentsStore = createEnvironmentsFile({ file: environmentsFile, fs, path, log: slog }); preparePlainHttpServers(app.commandLine, environmentsStore.read().environments);

function activeOrigin() {
  return activeEnvironment(environmentsState)?.origin ?? rendererOrigin();
}

// The Server list is the tabs' list (server-menu-places.mjs), with the workspaces saved by folder the tabs don't show.
const serverMenu = createServerMenuPlaces({ places: () => railList(), folder: id => environmentsState.environments.some(entry => entry.id === id && entry.kind === "local"), openListed: id => rail.open(id), openFolder: id => placeSwitch.ask(id, stale => switchEnvironment(id, stale)),
  openSheet: request => accounts.openSheet(request), rebuild: () => refreshApplicationMenu(), shown: () => [environmentsState.activeId, environmentsState.environments.filter(entry => entry.kind === "local").map(entry => [entry.id, entry.name, entry.dataDir])] });
function refreshApplicationMenu() {
  Menu.setApplicationMenu(
    buildApplicationMenu({
      environments: environmentsState.environments, activeId: environmentsState.activeId, places: serverMenu.list(),
      onSwitch: (id) => void workspaceMenuAction(() => serverMenu.open(id)), onAddFromClipboard: () => void addServerFromClipboard(), onConnect: () => void workspaceMenuAction(openWorkspaceSettings),
      onOrganizationSignIn: () => queueOrganizationEntry("openmausbot://organization"),
      onForget: (id) => void workspaceMenuAction(() => forgetEnvironment(id)), settingsFile: { enabled: settingsFile.available(), onOpen: () => void settingsFile.open(), onReload: () => void settingsFile.reload() },
      onOpenSettings: () => { placePage()?.send("app:open-settings"); }, pointAt: pointAtMenu(),
      openAtLogin: loginItem.available() ? { checked: loginItem.chosen(), onToggle: on => { loginItem.choose(on); refreshApplicationMenu(); } } : null, chatBubble: { checked: chatBubble.shown(), onToggle: on => chatBubble.set(on) },
      openMedia: desktopPrefs && !desktopRemoteAccess && !activeRemote(environmentsState) ? { checked: desktopPrefs.openMedia(), onToggle: on => { desktopPrefs.setOpenMedia(on); refreshApplicationMenu(); } } : null,
      ...cloudMenuOptions(),
      home: homeWindow.cloudOrigin() ? { origin: homeWindow.cloudOrigin(), onBack: () => void showHome({ place: "cloud" }) } : null, localPlace: !(ownHome?.origin()), zoom: appZoom, t: nativeT,
    }),
  );
}

function mainWindowTitle() { return workspaceWindowTitle(environmentsState, desktopRemoteAccess, homeWindow.cloudOrigin(), nativeT); }

function persistEnvironments(next) {
  environmentsStore.write(next);
  environmentsState = next;
  talk.placeChanged(); refreshApplicationMenu();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(mainWindowTitle());
  try { railChanged(); } catch {} try { sshServers.sync(next.environments, next.activeId); } catch {}
}

function applyNativeLanguage() { relabelDesktop({ menu: refreshApplicationMenu, trays: [desktopTray, linuxTray, lendingTray], window: mainWindow, title: mainWindowTitle, badge: applyUnreadBadge }); chatBubble.relabel(); }

async function workspaceMenuAction(action) {
  try { await action(); } catch (error) {
    await dialog.showMessageBox({ type: "error", message: nativeT("native.dialog.updateServers.title"), detail: error?.code === ENVIRONMENTS_SAVE_FAILED ? nativeT("native.dialog.updateServers.saveFailed") : error.message });
  }
}

function navigateMainWindow(url, keepingRecovery = false) {
  if (!keepingRecovery) homeWindow.cancel();
  const page = placePage();
  if (!page) return Promise.resolve(false);
  return page.loadURL(url).then(() => true, () => false);
}

let rememberedHome = null;

function acquireDataDirLeaseFor(dir) {
  return dir === desktopDataDir()
    ? acquireDataDirLease(dir, { t: nativeT, legacyDataDir: path.join(app.getPath("home"), ".opengrokbot") })
    : acquireOwnFolderLease(dir, { dataDir: desktopDataDir(), t: nativeT, log: slog });
}

/** Pause the supervisor first, or its recovery forks on the wrong data dir; resume() stays in the finally. */
async function switchLocalEnvironmentTo(targetDir, targetId, quiet = false, background = false) {
  if (!app.isPackaged) return { ok: false, error: "dev" };
  // A second switch would be un-paused by the first's finally mid-handoff.
  if (localSwitchInFlight) { const joined = restoreStarts.join(targetDir), asked = placeSwitch.turn(); if (!joined) return { ok: false, error: "busy" }; if (!(await joined)) return { ok: false, error: "the restore it waited for did not finish" }; if (!background && placeSwitch.turn() === asked) { persistEnvironments(withActive(environmentsState, targetId)); void navigateMainWindow(rendererOrigin()); } return { ok: true }; }
  const previousDir = runningDataDir ?? startupEnvironmentDir(environmentsState, desktopDataDir()), asked = placeSwitch.turn(), windowFollows = () => !background && (placeSwitch.turn() === asked || placePageIsLocal());
  let startedProc = null;
  let switchSucceeded = false;
  const failedSwitch = () => {
    if (!quiet) dialog.showErrorBox(nativeT("native.dialog.switchEnv.title"), restoreStarts.failureText(targetDir) ?? nativeT("native.dialog.switchEnv.body"));
    return { ok: false, error: "switch-failed" };
  };
  localSwitchInFlight = true;
  serverSupervisor.pause();
  try {
    const result = await switchLocalEnvironment({
      targetDir,
      targetId,
      port: SERVER_PORT,
      deps: {
        stopChild: async () => {
          // A child that will not die still writes to its folder: abort with the lease still held.
          const proc = serverProc;
          if (proc && !(await stopUtilityServer(proc))) throw new Error("the server child did not stop");
        },
        releaseLease: async () => {
          desktopDataDirLease?.release();
          desktopDataDirLease = null;
        },
        acquireLease: async (dir) => {
          desktopDataDirLease = acquireDataDirLeaseFor(dir);
          runningDataDir = dir;
        },
        createDir: async (dir) => {
          await fs.promises.mkdir(dir, { recursive: true });
        },
        startChild: async (port) => {
          const started = await startServerOn(port, targetDir);
          if (!started.proc) return null;
          startedProc = started.proc;
          serverSupervisor.ready(started.proc);
          return started.proc;
        },
        probeReady: async () => "ready",
        rollback: async () => {
          if (startedProc) await stopUtilityServer(startedProc);
          try {
            desktopDataDirLease?.release();
          } catch (error) {
            slog(`switch rollback lease release failed: ${error?.message ?? error}`);
          }
          desktopDataDirLease = null;
          desktopDataDirLease = acquireDataDirLeaseFor(previousDir);
          runningDataDir = previousDir;
          const restored = await startServerOn(SERVER_PORT, previousDir);
          // startServerOn only watches; without ready() the rolled-back child has no owner.
          if (restored.proc) serverSupervisor.ready(restored.proc);
          else {
            const error = new Error(`could not restart the server on ${previousDir}`);
            slog(`switch rollback ${error.message}`);
            throw error;
          }
        },
        persistActive: (id) => { if (windowFollows()) persistEnvironments(withActive(environmentsState, id)); },
        log: slog,
      },
    });
    if (!result.ok) {
      slog(`environment switch to ${targetDir} failed (${result.error})`);
      return failedSwitch();
    }
    switchSucceeded = true;
    if (windowFollows() && mainWindow && !mainWindow.isDestroyed()) navigateMainWindow(rendererOrigin());
    return { ok: true };
  } catch (error) {
    slog(`environment switch to ${targetDir} failed (${error?.message ?? error})`);
    return failedSwitch();
  } finally {
    serverSupervisor.resume();
    if (!switchSucceeded && (!serverProc || !serverSupervisor.isCurrent(serverProc))) {
      slog(`environment switch to ${targetDir} left no server child; restarting the active environment`);
      await reviveAfterFailedSwitch({
        previousDir, hasLease: () => Boolean(desktopDataDirLease), log: slog,
        acquireLease: async (dir) => { desktopDataDirLease = acquireDataDirLeaseFor(dir); runningDataDir = dir; },
        startChild: async (dir) => { const revived = await startServerOn(SERVER_PORT, dir); if (revived.proc) serverSupervisor.ready(revived.proc); return revived.proc; },
      });
    }
    // Held through the revive, so a second switch cannot start while the previous folder is being taken back.
    localSwitchInFlight = false;
  }
}

async function switchEnvironment(id, stale = () => false) {
  if (id === LOCAL_ID && cleanWorkspace.profile()) { const mode = localProfiles.mode(); const opened = await (mode === "cloud" || mode === "server" ? localProfiles.open(cleanWorkspace.profile()) : localProfiles.computer()); if (opened === false && restoreStarts.failureText(restoreStarts.computerDir())) throw new Error(restoreStarts.failureText(restoreStarts.computerDir())); return; } if (id !== LOCAL_ID && !environmentsState.environments.some((entry) => entry.id === id)) return; const onThisComputer = Boolean(mainWindow && !mainWindow.isDestroyed() && senderIsLocal({ sender: pageOf(mainWindow) })); if (samePlaceAlreadyShown({ sameId: id === environmentsState.activeId, asking: homeWindow.asking(), local: id === LOCAL_ID, onThisComputer })) { if (placeSwitch.replacing()) { homeWindow.stay(); homePlaces.remember(placeSwitch.before()); } return; }
  const entry = environmentsState.environments.find((candidate) => candidate.id === id);
  if (entry?.team || entry?.cloud) return void await showHome({ place: entry.team ? { team: entry.team.id, name: entry.name } : { cloud: entry.cloud.id, name: entry.name } });
  homePlaces.remember(null);
  if (entry && entry.origin === homeWindow.cloudOrigin()) return void await showHome({ place: "cloud" });
  homeWindow.cancel();
  if (entry?.kind === "local") return await switchLocalEnvironmentTo(entry.dataDir, entry.id);
  if (id === LOCAL_ID && (runningDataDir ?? desktopDataDir()) !== desktopDataDir() && !cleanWorkspace.active()) {
    return await switchLocalEnvironmentTo(desktopDataDir(), LOCAL_ID);
  }
  if (entry && cloudAccount && isCloudHomeEntry(entry, { homeOrigin: cloudAccount.homeTarget()?.origin ?? cloudAccount.state().machine?.origin, remembered: rememberedHome })) {
    try { await connectCloudHome(); return; } catch (error) {
      slog(`cloud home: could not connect from the Server menu (${error?.message ?? error})`);
      if (!(await cloudHomeSignedIn((...args) => session.defaultSession.fetch(...args), entry.origin))) { await openCloudSettings(); return; }
    }
  }
  if (entry?.ssh) await sshServers.ready(entry.id, 10_000); if ((entry && handSaved(entry) && !(await serverOpens(entry, { t: nativeT, fetch: (...args) => session.defaultSession.fetch(...args), dialog, forget: (gone) => forgetEnvironment(gone, false, true) }))) || stale()) return;
  persistEnvironments(withActive(environmentsState, id)); await navigateMainWindow(activeOrigin()); if (entry && handSaved(entry) && homeWindow.cloudOrigin()) homePlaces.remember({ server: id });
}

function createLocalEnvironment(name, dataDir) {
  if (!app.isPackaged) return { ok: false, error: "dev", state: environmentsState };
  const state = environmentsState;
  let candidateDir;
  if (dataDir === undefined || dataDir === null || dataDir === "") {
    const slug = typeof name === "string"
      ? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
      : "";
    if (typeof name !== "string" || !name.trim()) return { ok: false, error: "name", state };
    candidateDir = path.join(os.homedir(), `.openmausbot-${slug && slug !== "clean" && slug !== "profiles" ? slug : randomUUID().slice(0, 8)}`);
  } else {
    candidateDir = typeof dataDir === "string" ? dataDir.trim() : "";
    if (
      !candidateDir
      || candidateDir.split("/").some((segment) => segment === "." || segment === "..")
      || candidateDir !== path.normalize(candidateDir)
    ) {
      return { ok: false, error: "path", state };
    }
  }
  const result = withLocalEnvironment(state, { name, dataDir: candidateDir }, randomUUID, desktopDataDir());
  if (!result.ok) return { ok: false, error: result.error, state };
  persistEnvironments(result.state);
  return { ok: true, state: environmentsState };
}

const organizationEntry = createOrganizationEntry({
  readState: () => ({ environments: environmentsState, remoteAccess: desktopRemoteAccess,
    restartIntent: organizationRestartIntent(secureCredentialState?.read() ?? secureCredentials) }),
  confirm: async ({ kind, name, origin }) => {
    const { response } = await dialog.showMessageBox({
      type: "question",
      buttons: [nativeT(kind === "companion" ? "native.dialog.org.disconnect" : "native.dialog.org.useHere"), nativeT("native.common.cancel")],
      defaultId: 1, cancelId: 1,
      message: nativeT(kind === "companion" ? "native.dialog.org.msgCompanion" : "native.dialog.org.msgHosted", { name }),
      detail: `${origin}\n\n${nativeT("native.dialog.org.detail", { consequence: nativeT(kind === "companion" ? "native.dialog.org.consCompanion" : "native.dialog.org.consHosted") })}`,
    });
    return response === 0;
  },
  saveEnvironments: persistEnvironments,
  disconnectAndRemember: async expected => {
    await updateSecureCredentialDocument(credentials => {
      const current = desktopCompanionAccess(credentials);
      if (!current || current.endpoint !== expected.endpoint || current.deviceId !== expected.deviceId || current.token !== expected.token) {
        throw new Error("The companion connection changed. Choose organization sign-in again.");
      }
      return withOrganizationRestartIntent(credentials);
    });
    desktopRemoteAccess = null;
  },
  clearRestartIntent: () => updateSecureCredentialDocument(credentials =>
    organizationRestartIntent(credentials) && !desktopCompanionAccess(credentials)
      ? withoutOrganizationRestartIntent(credentials) : credentials),
  openLocalSettings: async () => {
    if (!app.isPackaged) throw new Error("Organization sign-in requires the installed desktop app.");
    if (!serverReady) throw new Error("This installation is unavailable. Restart the app and try organization sign-in again.");
    if (desktopRemoteAccess || activeRemote(environmentsState)) throw new Error("Choose this computer before signing in with your organization.");
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow({ deferNavigation: true });
    await openSettingsIn(win, "organization");
  },
  relaunch: relaunchAfterDesktopRemoteChange,
});

function queueOrganizationEntry(link) {
  if (!isOrganizationDeepLink(link)) return false;
  pendingOrganizationEntry = true;
  if (!desktopTray?.show()) activateExistingWindow(appWindows());
  void deliverOrganizationEntry();
  return true;
}

async function deliverOrganizationEntry() {
  if (!organizationEntryReady || !pendingOrganizationEntry) return false;
  pendingOrganizationEntry = false;
  let delivered = false;
  await workspaceMenuAction(async () => { delivered = await organizationEntry.request(); });
  return delivered;
}

async function openCloudEntry() {
  if (!app.isPackaged) throw new Error("MausBot Cloud requires the installed desktop app.");
  if (desktopRemoteAccess) throw new Error("This app is connected to another computer. Disconnect it to use MausBot Cloud on this computer.");
  if (!serverReady) throw new Error("This installation is unavailable. Restart the app and open My Cloud again.");
  await cloudAccountRestored();
  if ((await homeWindow.refresh()).kind !== "computer") { await showHome({ place: "cloud" }); return true; }
  const active = activeRemote(environmentsState);
  const showingCloud = Boolean(active) && active.origin === cloudAccount?.homeTarget()?.origin;
  if (active && !showingCloud) persistEnvironments(withActive(environmentsState, LOCAL_ID));
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow({ deferNavigation: !showingCloud });
  if (showingCloud) return true;
  const action = cloudLinkOpensSheet(cloudAccount?.state()) ? "cloud-add" : "cloud";
  void cloudAccount?.refresh().catch(() => {});
  await openSettingsIn(win, action);
  return true;
}

function openWorkspaceSettings(computerId) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const id = typeof computerId === "string" ? computerId : null;
  if (placePageIsLocal()) {
    placePage().send("workspaces:open-settings", id);
  } else {
    persistEnvironments(withActive(environmentsState, LOCAL_ID));
    navigateMainWindow(`${rendererOrigin()}/?desktop-settings=workspaces${id ? `&share-computer=${encodeURIComponent(id)}` : ""}`);
  }
}

async function addServerFromClipboard() {
  try {
    return await connectHostedWorkspace(clipboard.readText());
  } catch (error) {
    await dialog.showMessageBox({ type: "info", message: nativeT("native.dialog.connectFailed.title"), detail: `${error.message}\n${nativeT("native.dialog.connectFailed.detailOther")}` });
    return false;
  }
}

const ownEnvironmentId = async () => (await (await localServerRequest("/.well-known/openmausbot/environment")).json())?.environmentId ?? null; const serverConnect = createServerConnect({ fetch: (...args) => session.defaultSession.fetch(...args), t: nativeT, tailnet: () => onTailnet(os.networkInterfaces()),
  ownEnvironmentId,
  ask: async (found) => (await dialog.showMessageBox({ type: "question", buttons: [nativeT("native.dialog.connect.button"), nativeT("native.common.cancel")], defaultId: 0, cancelId: 1,
    message: nativeT("native.dialog.connect.title", { host: found.label }), detail: nativeT(found.code || found.credential ? "native.dialog.connect.withCode" : "native.dialog.connect.noCode") })).response === 0,
  open: (found, name) => {
    const next = withEnvironment(environmentsState, { origin: found.origin, name: name ?? environmentsState.environments.find((e) => e.origin === found.origin)?.name ?? found.label }, () => randomUUID());
    persistEnvironments(withActive(next, next.environments.find((e) => e.origin === found.origin).id));
    navigateMainWindow(pairingPageUrl(found.origin, found.code ?? found.credential));
  } });
const connectHostedWorkspace = (input, name) => serverConnect.connectAsking(input, name);

/** My Cloud, and each team's Cloud the session lists (home-places.mjs), under Servers. */
function rememberCloudHome(state) {
  try {
    const next = withCloudHome(withoutOldCloudHome(environmentsState, state), state?.status === "connected" ? state.machine : null, () => randomUUID(), cloudLook.pending() ?? homeLook(state));
    if (next !== environmentsState) persistEnvironments(next);
    homePlaces.sync(state);
  } catch (error) {
    slog(`cloud home: could not list the Cloud machine under Servers (${error?.message ?? error})`);
  }
}

/** My Cloud through the home window, which never looks it up before the Admin says it is ready. */
async function connectCloudHome(open = null) {
  const client = ensureCloudAccount();
  await homeWindow.openCloud(open);
  return client.state();
}

/** My Cloud listed under Servers once, and the server this window shows: the purchase that made it is over. */
function activateCloud(origin) {
  const next = withCloudHome(environmentsState, { status: "ready", origin }, () => randomUUID(), cloudLook.pending());
  const entry = next.environments.find((candidate) => candidate.origin === origin);
  if (!entry) throw new Error("My Cloud could not be added to Servers.");
  persistEnvironments(withActive(next, entry.id)); cloudAccount?.checkoutDone();
}
/** A team's or another own Cloud listed under Servers as the Admin names it (never a page), and the server this window shows. */
function activatePlace(place) {
  const next = place.kind === "own" ? withOwnCloud(environmentsState, { ...place, role: place.role ?? "owner", color: undefined }, () => randomUUID()) : withTeam(environmentsState, place, () => randomUUID());
  const entry = next.environments.find((candidate) => candidate.origin === place.origin);
  if (!entry) throw new Error(`${place.name} could not be added to Servers.`);
  persistEnvironments(withActive(next, entry.id));
}


// Per-server microphone consent; "Don't Allow" holds until quit or forget, so a page cannot keep re-asking.
const remoteMicrophoneAsks = new Map();
const remoteMicrophoneRefused = new Set();
function askRemoteMicrophone(origin) {
  const env = activeEnvironment(environmentsState);
  if (!env || env.origin !== origin || env.microphone === true || remoteMicrophoneRefused.has(origin)) return null;
  if (!remoteMicrophoneAsks.has(origin)) {
    const ask = (async () => {
      const options = {
        type: "question",
        buttons: [nativeT("native.dialog.mic.allow"), nativeT("native.dialog.mic.deny")],
        defaultId: 1,
        cancelId: 1,
        message: nativeT("native.dialog.mic.title", { name: env.name }),
        detail: nativeT("native.dialog.mic.detail", { host: new URL(origin).host }),
      };
      const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
      if (response !== 0) return void remoteMicrophoneRefused.add(origin);
      if (environmentsState.environments.some((e) => e.id === env.id && e.origin === origin)) persistEnvironments(withMicrophone(environmentsState, env.id));
    })().finally(() => remoteMicrophoneAsks.delete(origin));
    remoteMicrophoneAsks.set(origin, ask);
  }
  return remoteMicrophoneAsks.get(origin);
}

async function forgetEnvironment(id, purge = false, confirmed = false) {
  const env = environmentsState.environments.find((e) => e.id === id);
  if (!env) return;
  if (env.kind === "local" && environmentsState.activeId === id) return { ok: false, error: "active" };
  if (env.kind !== "local" && !confirmed) {
    const { response } = await dialog.showMessageBox({
      type: "warning",
      buttons: [nativeT("native.dialog.removeServer.button"), nativeT("native.common.cancel")],
      defaultId: 1,
      cancelId: 1,
      message: nativeT("native.dialog.removeServer.title", { name: env.name }),
      detail: nativeT("native.dialog.removeServer.detail"),
    });
    if (response !== 0) return;
  }
  sharingController().forget(env);
  remoteMicrophoneRefused.delete(env.origin);
  const wasActive = environmentsState.activeId === id;
  if (purge === true && env.kind === "local") {
    // Never rm -rf "This computer"'s dir; the entry stays until the delete has actually happened.
    if (localSwitchInFlight) return { ok: false, error: "busy" };
    const resolved = path.resolve(env.dataDir);
    const root = path.resolve(desktopDataDir());
    // realpath, so a symlink named like a data dir cannot fool the guard.
    const canonical = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; } };
    const resolvedCanon = canonical(resolved);
    const rootCanon = canonical(root);
    if (runningDataDir && canonical(runningDataDir) === resolvedCanon) return { ok: false, error: "active" };
    if (path.basename(resolved).startsWith(".openmausbot") && resolvedCanon !== rootCanon && !resolvedCanon.startsWith(rootCanon + path.sep)) {
      try {
        await fs.promises.rm(resolved, { recursive: true, force: true });
      } catch (error) {
        slog(`forget environment: purge failed (${error?.message ?? error})`);
        return { ok: false, error: "purge" };
      }
    } else {
      slog(`forget environment: purge skipped for ${env.dataDir}`);
    }
  }
  persistEnvironments(withoutEnvironment(environmentsState, id)); if (env.kind !== "local") void ownHome?.kick().catch((error) => slog(`own home: ${error?.message ?? error}`));
  if (wasActive) navigateMainWindow(activeOrigin());
  if (!env.origin) return { ok: true }; await Promise.race([sharingController().goodbyesDone(), new Promise((done) => setTimeout(done, 10_000).unref())]); // lending's goodbye lands before this logout ends its session
  try {
    // Revoke the session on the server while the cookie is still here.
    const response = await session.defaultSession.fetch(`${env.origin}/api/auth/logout`, { method: "POST", credentials: "include", headers: { origin: env.origin }, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    slog(`forget server: logout skipped (${error?.message ?? error})`);
    await dialog.showMessageBox({ type: "warning", message: nativeT("native.dialog.forgotten.title"), detail: nativeT("native.dialog.forgotten.detail") });
  }
  try {
    // Not cookies: Chromium's cookie storage is host-wide, not port-scoped, so other saved servers would sign out.
    await session.defaultSession.clearStorageData({ origin: env.origin, storages: ["localstorage", "indexdb", "serviceworkers", "cachestorage"] });
  } catch (error) {
    slog(`forget server: storage clear failed: ${error?.message ?? error}`);
  }
  return { ok: true };
}

function showContextMenu(win, params) { Menu.buildFromTemplate(contextMenuTemplate(params, { webContents: pageOf(win), clipboard, downloads: mediaDownloads, t: nativeT })).popup({ window: win, frame: params.frame }); }
const mediaDownloads = createMediaDownloads({ dialog, shell, t: (...args) => nativeT(...args), log: slog, openDir: () => path.join(app.getPath("temp"), "openmausbot-open-media"), downloadsDir: () => app.getPath("downloads") });

function createWindow({ deferNavigation = false } = {}) {
  const waitsForSkinSync = process.platform === "win32";
  const primary = screen.getPrimaryDisplay();
  const displays = [primary, ...screen.getAllDisplays().filter((display) => display.id !== primary.id)];
  const restored = resolveWindowState(windowStateFile.read(), displays.map((display) => display.workArea));
  const pagePreferences = { contextIsolation: true, preload: path.join(__dirname, "preload.cjs"),
    additionalArguments: [...desktopCompanionRendererArguments(rendererOrigin(), desktopRemoteAccess),
      ...(app.isPackaged && !desktopRemoteAccess ? ["--omb-company-desktop=1"] : []), `--omb-app-version=${app.getVersion()}`, ...(linuxSoftwareRendering ? [SOFTWARE_RENDERING_ARG] : [])] };
  const win = new BrowserWindow({
    ...restored.bounds,
    minWidth: MIN_BOUNDS.width,
    minHeight: MIN_BOUNDS.height,
    show: !waitsForSkinSync && !startupScreen,
    icon: APP_ICON,
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
    autoHideMenuBar: process.platform !== "darwin",
    ...windowChromeOptions(process.platform, windowFrameMade = desktopPrefs?.windowFrame() !== false),
    webPreferences: placeWindowPreferences(pagePreferences),
  });
  const pageInView = placePageIn(win, pagePreferences);
  mainWindow = win; hiddenStart = false; chromeRail.attach(win); appZoom.attach(win);
  const page = pageOf(win);
  win.on("show", () => { desktopTray?.windowShown(win); cloudAccount?.freshen(); }); win.on("restore", () => cloudAccount?.freshen());
  win.on("focus", () => { cloudAccount?.freshen(); includedX.retryNow(); includedMeeting.retryNow(); includedPages.retryNow(); providerKeysSync?.kick(); cloudFocusWake.focused({ shown: !desktopRemoteAccess && win.isVisible() && !win.isMinimized(), showingCloud: placeShown() === "cloud" }); }); win.on("blur", () => cloudFocusWake.blurred({ showingCloud: placeShown() === "cloud" }));
  win.on("close", (event) => {
    if (process.platform === "win32" && !desktopShutdownStarted && desktopTray) {
      event.preventDefault();
      desktopTray.hide(win);
    }
  });
  win.setTitle(mainWindowTitle());
  page.on("page-title-updated", (event, title) => {
    if (!desktopRemoteAccess && !activeEnvironment(environmentsState)) { if (pageInView) win.setTitle(title); return; }
    event.preventDefault();
    win.setTitle(mainWindowTitle());
  });
  attachUpdaterWindow(win);
  if (startupScreen) startupScreen.attach(win, { maximized: restored.maximized });
  else if (waitsForSkinSync) {
    const skinSyncFallback = setTimeout(() => {
      if (!win.isDestroyed() && !win.isVisible()) win.show();
    }, 5_000);
    skinSyncFallback.unref?.();
    const clearSkinSyncFallback = () => clearTimeout(skinSyncFallback);
    win.once("show", clearSkinSyncFallback);
    win.once("closed", clearSkinSyncFallback);
  }
  windowStateFile.install(win);
  applyUnreadBadge(win);
  if (restored.maximized && !startupScreen) win.maximize();
  win.once("closed", () => {
    if (mainWindow === win) { mainWindow = null; talk.placeChanged(); browserPanes.windowClosed(win); windowlessNotifications.look(); }
  });

  page.setWindowOpenHandler(({ url }) => {
    try {
      void shell.openExternal(externalLinkUrl(url)).catch(() => {
        console.warn("The external web link could not be opened");
      });
    } catch {
    }
    return { action: "deny" };
  });
  const guardNavigation = (event, url) => {
    let origin = null;
    try {
      origin = new URL(url).origin;
    } catch {}
    if (workspaceNavigationAllowed(url, environmentsState, rendererOrigin())) return;
    event.preventDefault();
    slog(`blocked navigation to ${origin ?? "an invalid address"}`);
  };
  page.on("will-navigate", guardNavigation);
  page.on("will-redirect", guardNavigation);
  // No page may embed the local server, or any saved server, in this preload-bearing window.
  page.on("will-frame-navigate", (details) => {
    if (details.isMainFrame) return;
    if (!appFrameNavigationAllowed(details)) return void details.preventDefault();
    let target = null;
    let shown = null;
    try {
      target = new URL(details.url).origin;
      shown = new URL(page.getURL()).origin;
    } catch {}
    if (!target || !shown || target === shown) return;
    if (target === rendererOrigin() || allowedOrigins(environmentsState, rendererOrigin()).has(target)) {
      details.preventDefault();
      slog(`blocked subframe navigation to ${details.url}`);
    }
  });
  page.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* aborted by a newer navigation */) return; if (validatedURL.startsWith(`${rendererOrigin()}/`)) launchAnalytics.stage("page_load_failed");
    const remote = activeRemote(environmentsState);
    if (!remote) return;
    let origin = null;
    try {
      origin = new URL(validatedURL).origin;
    } catch {}
    if (origin !== remote.origin) return;
    if (homeWindow.failed(validatedURL, errorCode)) return;
    slog(`remote server unreachable (${errorDescription}); back to Local`);
    void dialog.showMessageBox({
      type: "warning",
      message: nativeT("native.dialog.unreachable.title", { name: remote.name }),
      detail: nativeT("native.dialog.unreachable.detail", { reason: cloudUnreachableText(cloudAccount?.state(), remote.origin, nativeT) ?? `${errorDescription}.` }),
    });
    void workspaceMenuAction(() => switchEnvironment(LOCAL_ID));
  });
  page.on("did-start-navigation", (_event, _url, inPlace, main) => { if (main && !inPlace) talk.navigating(); });
  page.on("did-navigate", (_event, url) => { talk.placeChanged(); homeWindow.navigated(url); placesTogether.navigated(homeOfUrl(url)); newBotThere.navigated(url, rendererOrigin()); if (settingsFile.flipped()) refreshApplicationMenu(); });
  // Not did-finish-load: Electron still reports the main frame as loading then.
  page.on("did-stop-loading", () => {
    deliverPackageInstall(win);
    deliverChatLink(win); desktopNotifications.arrived(); placesTogether.arrived(); togetherBackground.settled(); newBotThere.arrived();
  });
  page.on("did-finish-load", () => void serverLending.offer(win));

  // Electron has no default context menu.
  page.on("context-menu", (_event, params) => {
    showContextMenu(win, params);
  });

  watchRendererSmoke(win, page, { app, serverPort: () => SERVER_PORT, cuaReady: () => cuaReady, displayMediaRequests: () => displayMediaRequestCount }); recoverWindowPage(win, page, { allowed: url => workspaceNavigationAllowed(url, environmentsState, rendererOrigin()), home: activeOrigin, dialog, t: nativeT, quit: () => app.quit(), stopping: () => desktopShutdownStarted, record: recordDesktopEvent });

  const remote = activeRemote(environmentsState);
  if (!serverReady && (desktopRemoteAccess || (app.isPackaged && !remote))) serverUnavailableWindows.add(win);
  restorePage.watch(win, page); if (deferNavigation) { restorePage.coverIfWaiting(win, page); return win; } if (!serverReady && !remote && !desktopRemoteAccess && restorePage.coverIfWaiting(win, page)) return win; // a window made while a restore installs shows that, never a blank page
  if (desktopRemoteAccess) {
    page.loadURL(serverReady ? `http://127.0.0.1:${SERVER_PORT}` : buildErrorPage({ allPortsOccupied: serverStartConflictOnly, logDir: LOG_DIR, restore: restoreStarts.failureText(runningDataDir ?? desktopDataDir()) }, nativeText));
  } else if (remote) {
    void (remote.ssh ? sshServers.openAtLaunch(win, remote) : page.loadURL(remote.origin)).catch(() => {});
  } else if (app.isPackaged) {
    if (!serverReady && registryRecovery.show(win, runningDataDir ?? desktopDataDir())) return win;
    page.loadURL(serverReady ? `http://127.0.0.1:${SERVER_PORT}` : bootErrorPage());
  } else {
    page.loadURL(DEV_URL);
  }
  return win;
}

// From main so macOS attributes the Screen Recording prompt to the app, not the server.
ipcMain.handle("screen:frame", localOnly("screen:frame", async () => {
  if (process.platform !== "darwin" && process.platform !== "win32") return null;
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: 1280, height: 800 },
  });
  return sources[0]?.thumbnail.toDataURL() ?? null;
}));

// Renderer-controlled text must never become a process argument: the user reviews and pastes it.
ipcMain.handle("engine:open-terminal", localOnly("engine:open-terminal", async (_event, command) => {
  if (typeof command !== "string" || !command.trim()) return false;
  clipboard.writeText(command);
  return openBlankTerminal();
}));

ipcMain.handle("clipboard:write-text", localOnly("clipboard:write-text", (_event, text) => writeClipboardText(clipboard, text)));

installFolderPickers({ ipcMain, dialog, windowFor: windowOf, mainWindow: () => mainWindow, remote: () => Boolean(desktopRemoteAccess), t: nativeT });
ipcMain.handle("desktop:retry-delay", localOrHome("desktop:retry-delay", (_event, ms) => new Promise(resolve => setTimeout(resolve, Number.isInteger(ms) && ms >= 500 && ms <= 10000 ? ms : 10000))));
// Secrets are never read, and the report is redacted again on the way out.
ipcMain.handle("desktop:export-diagnostics", localOrHome("desktop:export-diagnostics", async (event) => {
  const owner = windowOf(event.sender) ?? undefined;
  const report = await gatherDiagnostics();
  const result = await dialog.showSaveDialog(owner, {
    title: nativeT("native.picker.diagnostics"),
    defaultPath: diagnosticsFileName(),
    filters: [{ name: nativeT("native.picker.textFilter"), extensions: ["txt"] }],
  });
  if (result.canceled || !result.filePath) return null;
  if (process.platform === "win32") {
    fs.writeFileSync(result.filePath, report, { mode: 0o600 });
  } else {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
    const handle = fs.openSync(result.filePath, flags, 0o600);
    try {
      fs.fchmodSync(handle, 0o600);
      fs.writeFileSync(handle, report, "utf8");
    } finally {
      fs.closeSync(handle);
    }
  }
  return result.filePath;
}));

// The path is renderer-controlled: it must resolve inside ~/.openmausbot to a regular file, never a symlink escape.
ipcMain.handle("desktop:save-file", localOnly("desktop:save-file", async (event, rawPath) => {
  return withSavableFile(rawPath, { home: os.homedir() }, async ({ defaultName, copyTo }) => {
    const parent = windowOf(event.sender);
    const defaultPath = await defaultSaveName(app.getPath("downloads"), defaultName);
    const choice = await dialog.showSaveDialog(parent ?? undefined, {
      title: nativeT("native.picker.saveWhere"),
      message: nativeT("native.picker.saveWhere"),
      defaultPath,
      buttonLabel: nativeT("native.picker.save"),
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    if (choice.canceled || !choice.filePath) return null;
    await copyTo(choice.filePath);
    shell.showItemInFolder(choice.filePath);
    return choice.filePath;
  });
}));
ipcMain.handle("desktop:reveal-file", localOnly("desktop:reveal-file", async (_event, rawPath) => { if (desktopRemoteAccess) throw new Error("That file is on the computer this app is connected to"); return revealInFolder(rawPath, { reveal: (target) => shell.showItemInFolder(target) }); }));
ipcMain.handle("desktop:open-folder", localOnly("desktop:open-folder", async (_event, rawPath) => { if (desktopRemoteAccess) throw new Error("That folder is on the computer this app is connected to"); return openFolder(rawPath, { open: (target) => shell.openPath(target) }); }));
ipcMain.handle("desktop:open-html", localOnly("desktop:open-html", (_event, source, name) => openHtmlCopy(source, name, { dir: path.join(app.getPath("userData"), "open-html"), t: nativeT, open: (file) => shell.openPath(file) })));
ipcMain.handle("desktop:open-logs", localOrHome("desktop:open-logs", () => openLogsFolder(LOG_DIR, { open: (folder) => shell.openPath(folder) })));
ipcMain.handle("desktop:skin", (event, skin) => {
  if (!isKnownSkin(skin)) return false;
  if (chromeRail.owns(event)) return true;
  try {
    talk.skin(skin); chatBubble.skin(skin); const { color } = skinChrome(skin);
    const win = windowOf(event.sender);
    if (win && !win.isDestroyed()) {
      try { win.setBackgroundColor(color); } catch {}
    }
    if (isPlacePage(event.sender)) chromeRail.wearSkin(skin);
  } catch {}
  return true;
});

// The sender's own window; a sender that belongs to no window moves none, never the main window.
for (const [channel, act] of [
  ["window:minimize", (win) => win.minimize()],
  ["window:toggle-maximize", (win) => (win.isMaximized() ? win.unmaximize() : win.maximize())],
  ["window:close", (win) => win.close()],
]) {
  ipcMain.handle(channel, (event) => {
    const win = windowOf(event.sender);
    if (!win || win.isDestroyed()) return false;
    act(win);
    return true;
  });
}
ipcMain.handle("window:state", (event) => {
  const win = windowOf(event.sender);
  return { maximized: Boolean(win && !win.isDestroyed() && win.isMaximized()) };
});

// Links resolved after Chromium's click gesture ended would be blocked as popups via window.open.
ipcMain.handle("desktop:open-external", localOnly("desktop:open-external", async (_event, rawUrl) => {
  await shell.openExternal(externalLinkUrl(rawUrl));
  return true;
}));

// The Boat VNC viewer must be a top-level page for its token exchange.
ipcMain.handle("desktop-viewer:open", localOnly("desktop-viewer:open", (event, rawUrl, title, contextId) => {
  const owner = windowOf(event.sender);
  return openDesktopViewer(owner, rawUrl, title, contextId);
}));

// URL validation, sandboxing, session isolation and the one-interactive-pane rule stay here, not in the renderer.
ipcMain.handle("desktop-workspace:open", localOnly("desktop-workspace:open", (event, input) =>
  desktopWorkspaceForEvent(event, true).open(input),
));
ipcMain.handle("desktop-workspace:layout", localOnly("desktop-workspace:layout", (event, items) => {
  const manager = desktopWorkspaceForEvent(event);
  if (!manager) return false;
  return manager.layout(items);
})); ipcMain.handle("browser-pane:show", localOnly("browser-pane:show", (event, input) => { if (!isPlacePage(event.sender)) throw new Error("The browser pane belongs to the main app window"); return browserPanes.show(input); })); ipcMain.handle("browser-pane:hold", localOnly("browser-pane:hold", (event, input) => { fromAppWindow(event, mainWindow); return browserPanes.hold(input); })); ipcMain.handle("browser-cookies:sources", localOnly("browser-cookies:sources", (event) => { fromAppWindow(event, mainWindow); return browserPanes.cookieSources(); })); ipcMain.handle("browser-cookies:offer", localOnly("browser-cookies:offer", (event, input) => { fromAppWindow(event, mainWindow); return browserPanes.cookieOffer(input); })); ipcMain.handle("browser-cookies:import", localOnly("browser-cookies:import", (event, input) => { fromAppWindow(event, mainWindow); return browserPanes.importCookies(input); }));
ipcMain.handle("desktop-workspace:set-interactive", localOnly("desktop-workspace:set-interactive", (event, contextId) => {
  const manager = desktopWorkspaceForEvent(event);
  if (!manager) return contextId == null;
  return manager.setInteractive(contextId);
}));
ipcMain.handle("desktop-workspace:close", localOnly("desktop-workspace:close", (event, contextId) => {
  const manager = desktopWorkspaceForEvent(event);
  if (!manager) return true;
  return manager.close(contextId);
}));

// Only the owner of the current viewer may close it.
ipcMain.handle("desktop-viewer:close", localOnly("desktop-viewer:close", (_event, contextId) => {
  const scoped = Object.prototype.toString.call(contextId) === "[object String]" ? contextId : null;
  if (scoped !== desktopViewerContextId) return false;
  if (desktopViewerWindow && !desktopViewerWindow.isDestroyed()) desktopViewerWindow.close();
  return true;
}));

ipcMain.handle("desktop-viewer:state-now", localOnly("desktop-viewer:state-now", () => ({
  open: Boolean(desktopViewerWindow && !desktopViewerWindow.isDestroyed()),
  contextId: desktopViewerContextId,
})));

// No Screen Recording request path: on macOS 15+ preflight caches per process, a helper is TCC-attributed
// to itself on macOS 26, and Sequoia re-prompts anyway. The first real in-process capture prompts correctly.
let appPermissions = null;
ipcMain.handle("perm:status", (event) => ({
  mic:
    nativeActions.appleMediaPermissions
      ? systemPreferences.getMediaAccessStatus?.("microphone") ?? "unknown"
      : "unsupported",
  pageMic: appPermissions?.pageMicrophone(event) ?? "refused",
}));
ipcMain.handle("perm:meeting", localOnly("perm:meeting", () => speechMicStatus(true))); ipcMain.handle("perm:request-mic", localOnly("perm:request-mic", () => askForMicrophone({ available: nativeActions.appleMediaPermissions, systemPreferences })));
const privacySettings = pane => openPrivacySettings(pane, { available: nativeActions.applePrivacySettings, openExternal: url => shell.openExternal(url) });
ipcMain.handle("perm:open-settings", localOnly("perm:open-settings", (_event, pane) => privacySettings(pane)));

ipcMain.handle("desktop:relaunch", localOnly("desktop:relaunch", (event) => {
  requireMainWindowSender(event);
  relaunchAfterDesktopRemoteChange();
  return true;
}));

const voicePrompt = detail => promptMacApproval({ BrowserWindow, parent: mainWindow, t: nativeT }, detail);
const voiceEnrollment = createMacEnrollment({ dir: path.join(app.getPath("userData"), "speech-devices"), encryption: cloudEncryption, prompt: voicePrompt });
const talk = installTalk({ ipcMain, localOnly, localOrHome, BrowserWindow, appleSpeech: nativeActions.appleSpeech, windowsSpeech: nativeActions.windowsSpeech,
  speech: { start: startSpeech, stop: stopSpeech, finish: finishSpeech, turn: speechTurn, busy: speechBusy, micStatus: speechMicStatus }, userData: app.getPath("userData"), dialog, roomSpeech: { enrolledMac: voiceEnrollment, dialog, Tray, Menu, parent: () => mainWindow, selectedOrigin: event => activePageOrigin(event), ownCloudPage: event => cloudPageAsking(event) === "cloud" || Boolean(ownCloudPage(event)), pairing: event => desktopRemoteAccess && !desktopShutdownStarted && event.sender === placePage() && event.senderFrame === event.sender.mainFrame && senderIsLocal(event) ? desktopCompanionRelay?.speech : null, placeTurn: () => placeSwitch.target() ? null : placeSwitch.turn() }, language: () => nativeText.prefs.language() ?? "", packaged: app.isPackaged, devUrl: DEV_URL, nativeImage, iconPath: APP_ICON, openLink: queueChatLink, reveal: revealForLink, log: slog, t: nativeT, privacySettings, openExternal: url => void shell.openExternal(url), systemPreferences });

ipcMain.handle("companion:state", localOnly("companion:state", () => desktopCompanionState()));
function managedRemoteAccessRefusal() {
  const policy = managedDesktop?.policy?.();
  return policy?.remoteAccess === false ? `${policy.organizationName} does not allow remote access to this computer.` : null;
}
/** By the launch rule. Retries stop once the person turns the phone off, starts it by hand or quits. */
function startPairedPhoneLink() {
  if (companionStartsAtLaunch({ remoteClient: Boolean(desktopRemoteAccess), serverReady })) void autoStartCompanion({ restored: managedDesktop?.whenRestored(), start: () => startDesktopCompanion({ waitForHosted: false, remember: false }), wanted: () => !desktopShutdownStarted && companionEnabledAtRest() && !companionRunning() && !phoneLinkPolicy.held, log: slog });
}
const phoneLinkPolicy = createPhoneLinkPolicy({ policy: () => managedDesktop?.policy?.() ?? null, stop: () => stopDesktopCompanion({ remember: false }), resume: () => !desktopShutdownStarted && serverReady && startPairedPhoneLink(), share: () => tailnetShare.recheck(), settled: () => desktopCompanionState(), log: slog });
ipcMain.handle("companion:start", localOnly("companion:start", (_event, routes) => startDesktopCompanion({ routes: Array.isArray(routes) ? routes : undefined })));
ipcMain.handle("companion:stop", localOnly("companion:stop", () => stopDesktopCompanion()));
ipcMain.handle("companion:keep-awake", localOnly("companion:keep-awake", async (_event, enabled) => {
  rememberCompanionKeepAwake(Boolean(enabled));
  return desktopCompanionState();
}));
ipcMain.handle("routines:wake-state", localOnly("routines:wake-state", () => routineWake.poll()));
ipcMain.handle("routines:keep-awake", localOnly("routines:keep-awake", async (_event, enabled) => {
  rememberRoutineWake(app.getPath("userData"), Boolean(enabled));
  return routineWake.poll();
}));
phoneLinkRoutes.install(ipcMain, localOnly);
ipcMain.handle("companion:pairing", localOnly("companion:pairing", (_event, open, expectedToken) => {
  const refusal = open ? managedRemoteAccessRefusal() : null;
  if (refusal) throw new Error(refusal);
  phoneLinkRoutes.touched();
  return companionPairing(Boolean(open), expectedToken).then(decorateDesktopCompanionState);
}));
ipcMain.handle("companion:cloud-desktop", localOnly("companion:cloud-desktop", (_event, deviceId, allowed) =>
  companionCloudDesktopAccess(deviceId, Boolean(allowed)).then(() => desktopCompanionState()),
));
ipcMain.handle("companion:browser-control", localOnly("companion:browser-control", (_event, deviceId, allowed) =>
  companionBrowserControlAccess(deviceId, Boolean(allowed)).then(() => desktopCompanionState()),
));
ipcMain.handle("companion:revoke", localOnly("companion:revoke", (_event, deviceId) =>
  companionRevoke(deviceId).then(() => desktopCompanionState()),
));
ipcMain.handle("companion:pairing-renew", localOnly("companion:pairing-renew", () => companionPairingRenew().then(decorateDesktopCompanionState)));
ipcMain.handle("companion:routes", localOnly("companion:routes", (_event, deviceId, routes) =>
  companionDeviceRoutes(deviceId, routes === "local" ? "local" : "any").then(() => desktopCompanionState()),
));

function publicDesktopRemoteState() {
  return desktopRemoteAccess
    ? {
        active: true,
        endpoint: desktopRemoteAccess.endpoint,
        serverName: desktopRemoteAccess.serverName,
        deviceId: desktopRemoteAccess.deviceId,
      }
    : { active: false };
}

function requireMainWindowSender(event) {
  const sender = windowOf(event.sender);
  if (!sender || sender !== mainWindow || sender.isDestroyed() ||
      !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("The desktop client window is unavailable");
  }
}

function relaunchAfterDesktopRemoteChange() {
  if (desktopShutdownStarted) return;
  desktopShutdownStarted = true;
  const timer = setTimeout(() => {
    // Electron's default relaunch reuses the native argv, which still holds the consumed one-shot action.
    app.relaunch({ args: process.argv.slice(1) });
    app.quit();
  }, 250);
  timer.unref?.();
}

ipcMain.handle("desktop-remote:state", () => publicDesktopRemoteState());
ipcMain.handle("desktop-remote:pair", localOnly("desktop-remote:pair", async (event, endpoint, code) => {
  requireMainWindowSender(event);
  const access = await pairDesktopCompanion({
    endpoint, code,
    deviceName: `${installationDisplayName()} desktop`, directMac: process.platform === "darwin",
  });
  await pairedDesktopSession(app, access);
  await updateSecureCredentialDocument((credentials) => withoutOrganizationRestartIntent(withDesktopCompanionAccess(credentials, access)));
  desktopRemoteAccess = access;
  relaunchAfterDesktopRemoteChange();
  return publicDesktopRemoteState();
}));
ipcMain.handle("desktop-remote:disconnect", localOnly("desktop-remote:disconnect", async (event) => {
  requireMainWindowSender(event);
  await updateSecureCredentialDocument(withoutDesktopCompanionAccess);
  desktopRemoteAccess = null;
  relaunchAfterDesktopRemoteChange();
  return { active: false };
}));

// Auth and connector credentials never cross this boundary.
ipcMain.handle("companion-account:state", localOnly("companion-account:state", () => ensureCompanionAccountService().state()));
ipcMain.handle("companion-account:request-code", localOnly("companion-account:request-code", (_event, email) =>
  ensureCompanionAccountService().requestCode(email),
));
ipcMain.handle("companion-account:verify-code", localOnly("companion-account:verify-code", (_event, email, code) =>
  ensureCompanionAccountService().verifyCode(email, code),
));
ipcMain.handle("companion-account:retry", localOnly("companion-account:retry", () => ensureCompanionAccountService().retry()));
ipcMain.handle("companion-account:prepare", localOnly("companion-account:prepare", () => {
  const refusal = managedRemoteAccessRefusal(); if (refusal) throw new Error(refusal);
  void companionE2E?.prime(); // a person is pairing: with Anywhere on, the encrypted connection starts before a code opens
  return rememberCompanionRoute("https", true).then(() => ensureCompanionAccountService().prepare());
}));
ipcMain.handle("companion-account:sign-out", localOnly("companion-account:sign-out", () => ensureCompanionAccountService().signOut()));

const workspaceOnly = (handler) => (event, ...args) => {
  if (!workspaceSenderAllowed(event, placePage(), environmentsState, rendererOrigin())) throw new Error("These controls are only available in the main desktop window");
  return handler(event, ...args);
};
const localWorkspaceOnly = (channel, handler) => localOnly(channel, workspaceOnly(handler));
// No renderer-supplied address, token, paid flag or callback can choose an account or activate Pro.
for (const method of ["state", "begin", "signInAgain", "reopen", "cancel", "refresh", "signOut", "openDashboard", "offer", "resetSaved"]) {
  ipcMain.handle(`cloud-account:${method}`, localWorkspaceOnly(`cloud-account:${method}`, () => (method === "signOut" ? accounts.signOutActive() : ensureCloudAccount()[method]())));
}
ipcMain.handle("cloud-account:checkout", localWorkspaceOnly("cloud-account:checkout", async (_event, plan, source) => {
  if (!(await cloudOffersReady())) throw new Error("MausBot Cloud isn't offered in this app.");
  const client = ensureCloudAccount();
  if (typeof plan !== "string" || !CHECKOUT_SOURCES.includes(source)) throw new Error("Choose a plan to continue.");
  const offer = await client.offer();
  if (!offer?.plans.some(entry => entry.tier === plan)) throw new Error("Choose a plan to continue.");
  return client.checkout(plan, source);
}));
// The machine and its code come from the verified session in main, never from the renderer.
ipcMain.handle("cloud-account:connectHome", localWorkspaceOnly("cloud-account:connectHome", () => connectCloudHome()));
ipcMain.handle("cloud-account:connectHomeForPhone", localWorkspaceOnly("cloud-account:connectHomeForPhone", () => connectCloudHome("phone")));
// The page names a team only; the team and its Cloud come from the verified session, opened as the switcher opens it.
ipcMain.handle("cloud-account:openTeam", localWorkspaceOnly("cloud-account:openTeam", async (_event, teamId) => {
  const current = ensureCloudAccount().state();
  const team = current.status === "connected" ? current.teams?.find(entry => entry.id === teamId) ?? null : null;
  if (!team) throw new Error("You're not in that team.");
  homeWindow.cancel();
  await showHome({ place: { team: team.id, name: team.name } });
}));
// Cancel trial / Cancel plan and Keep my plan: the page sends the survey's words only; the Cloud is the verified session's own.
ipcMain.handle("cloud-account:cancelPlan", localWorkspaceOnly("cloud-account:cancelPlan", (_event, survey) => ensureCloudAccount().cancelPlan(survey)));
ipcMain.handle("cloud-account:keepPlan", localWorkspaceOnly("cloud-account:keepPlan", () => ensureCloudAccount().keepPlan()));
ipcMain.handle("organization:settings-opened", localWorkspaceOnly("organization:settings-opened", () => organizationEntry.settingsOpened()));
ipcMain.handle("organization:state", localWorkspaceOnly("organization:state", () => ensureManagedDesktop().state()));
ipcMain.handle("organization:begin", localWorkspaceOnly("organization:begin", (_event, input) => ensureManagedDesktop().begin(input)));
ipcMain.handle("organization:reopen", localWorkspaceOnly("organization:reopen", () => ensureManagedDesktop().reopen()));
ipcMain.handle("organization:cancel", localWorkspaceOnly("organization:cancel", () => ensureManagedDesktop().cancelEnrollment()));
ipcMain.handle("organization:refresh", localWorkspaceOnly("organization:refresh", () => ensureManagedDesktop().refresh()));
ipcMain.handle("organization:disconnect", localWorkspaceOnly("organization:disconnect", () => {
  companyBackupConfigurationRevision++;
  companyBackupController?.abort(); preparedCompanyRestore = null;
  const client = ensureManagedDesktop();
  return client.disconnect();
}));
ipcMain.on("company-backups:client-state", receiveCompanyBackupClientState);
ipcMain.handle("company-backups:configure-schedule", localWorkspaceOnly("company-backups:configure-schedule", async (_event, input) => {
  ensureManagedDesktop();
  const revision = ++companyBackupConfigurationRevision;
  if (input?.enabled === true) {
    const scope = companyBackupScope(), proc = serverProc;
    if (!scope || companyBackupController || preparedCompanyRestore || companyRestoreCommitting) throw companyBackupDeferred();
    const status = await localBackupStatus(proc), current = companyBackupScope();
    if (revision !== companyBackupConfigurationRevision || status.busy || status.pendingRestore || !current || scope.key !== current.key || scope.generation !== current.generation ||
        companyBackupController || preparedCompanyRestore || companyRestoreCommitting) throw companyBackupDeferred();
  }
  await companyBackupSchedule.configure(input);
  return { ...companyBackupState, schedule: companyBackupSchedule.state() };
}));
ipcMain.handle("company-backups:state", localWorkspaceOnly("company-backups:state", async () => {
  const status = await localBackupStatus(serverProc);
  return { ...companyBackupState, pendingRestore: status.pendingRestore };
}));
ipcMain.handle("company-backups:list", localWorkspaceOnly("company-backups:list", () => ensureManagedDesktop().requestBackup("/api/desktop/backups")));
ipcMain.handle("company-backups:create", localWorkspaceOnly("company-backups:create", (_event, input) => runCompanyBackup("backup", input)));
ipcMain.handle("company-backups:preview", localWorkspaceOnly("company-backups:preview", (_event, input) => runCompanyBackup("restore", input)));
ipcMain.handle("company-backups:cancel", localWorkspaceOnly("company-backups:cancel", () => { companyBackupController?.abort(); }));
ipcMain.handle("company-backups:delete", localWorkspaceOnly("company-backups:delete", (_event, input) => {
  if (companyBackupController || input?.confirmation !== "DELETE" || !/^[a-f0-9-]{36}$/.test(input?.id)) throw new Error("Confirm the exact backup to delete when no transfer is running.");
  return ensureManagedDesktop().requestBackup(`/api/desktop/backups/${input.id}`, { method: "DELETE" });
}));
ipcMain.handle("company-backups:restore", localWorkspaceOnly("company-backups:restore", async (_event, input) => {
  const client = ensureManagedDesktop(), connection = client.connection();
  if (companyBackupController || companyRestoreCommitting || !preparedCompanyRestore || preparedCompanyRestore.id !== input?.id || input?.confirmation !== "REPLACE" ||
      !connection || client.state().status !== "connected" || !client.state().cloudBackups || connection.expiresAt <= Date.now() ||
      preparedCompanyRestore.proc !== serverProc || preparedCompanyRestore.deviceId !== connection.deviceId) throw new Error("Preview this backup again and type REPLACE to confirm.");
  // Consume the preview before yielding, so duplicate IPC cannot commit it twice.
  preparedCompanyRestore = null;
  companyRestoreCommitting = true;
  try {
    const response = await localBackupRequest(serverProc, "/api/workspace-backup/restore", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: input.id, confirmation: "REPLACE" }) });
    if (!response.ok) throw new Error("This installation could not be replaced. Check local backup status before trying again.");
    publishCompanyBackupState({ busy: false, pendingRestore: true });
    return await response.json();
  } finally { companyRestoreCommitting = false; }
}));

function myCloud() {
  return myCloudOrigin({ account: cloudAccount, remembered: rememberedHome, remoteAccess: desktopRemoteAccess });
}
const cloudPageAsking = (event) => {
  const contents = placePage();
  if (senderIsLocal(event) && workspaceSenderAllowed(event, contents, environmentsState, rendererOrigin())) return "local";
  if (cloudPageSenderAllowed(event, { contents, homeOrigin: myCloud(), activeOrigin: activeEnvironment(environmentsState)?.origin })) return "cloud";
  return null;
};
const cloudPageSender = (channel, handler) => (event) => {
  const asking = cloudPageAsking(event);
  if (!asking) throw new Error(`${channel} is only available in this app's window`);
  return handler(asking === "cloud");
};
/** The page of another Cloud of the person's own, open as this window's active server: that Cloud, as the session lists it. */
const ownCloudPage = event => {
  const origin = activeEnvironment(environmentsState)?.origin, contents = placePage();
  if (!origin || origin === myCloud() || !cloudAccount?.isOwnCloud(origin) || !cloudPageSenderAllowed(event, { contents, homeOrigin: origin, activeOrigin: origin })) return null;
  return otherOwnClouds(cloudAccount.state().clouds).find(cloud => cloud.origin === origin) ?? null;
};
/** The page of the self-hosted server this app made its own home ("Make it my home"): the one place that can update the app besides My Cloud. */
const ownHomePage = event => {
  const origin = ownHome?.home?.()?.origin;
  return Boolean(origin && cloudPageSenderAllowed(event, { contents: placePage(), homeOrigin: origin, activeOrigin: activeEnvironment(environmentsState)?.origin }));
};
const updaterPageAllowed = event => cloudPageAsking(event) !== null || ownCloudPage(event) !== null || ownHomePage(event); const activePageOrigin = event => { const origin = activeEnvironment(environmentsState)?.origin, contents = placePage(); return origin && cloudPageSenderAllowed(event, { contents, homeOrigin: origin, activeOrigin: origin }) ? origin : null; }; const confirmTeamMove = async words => mainWindow && !mainWindow.isDestroyed() && (await dialog.showMessageBox(mainWindow, { type: "warning", ...words, defaultId: 1, cancelId: 1, noLink: true })).response === 0;
const updaterPageOffered = event => {
  if (updaterPageAllowed(event)) return true;
  if (desktopRemoteAccess || cloudSignInRestored) return false;
  const contents = placePage();
  return cloudPageSenderAllowed(event, { contents, homeOrigin: savedCloudHomeOrigin(environmentsState), activeOrigin: activeEnvironment(environmentsState)?.origin });
};
ipcMain.on("update:offered", event => {
  try { event.returnValue = updaterPageOffered(event) === true; } catch { event.returnValue = false; }
});
ipcMain.on("own-home:page", event => {
  try { event.returnValue = ownHomePage(event) === true; } catch { event.returnValue = false; }
});
installCloudPlanIpc({ ipcMain, pageSender: cloudPageSender, account: () => cloudAccount, client: () => ensureCloudAccount(), notices: () => cloudTrialNotices(), homePage: event => homeWindow.homePage(event), otherCloud: ownCloudPage, organization: () => ensureManagedDesktop() });

const savedWorkspace = id => {
  const env = environmentsState.environments.find(entry => entry.id === id);
  if (!env) throw new Error("This server is no longer connected");
  return env;
};
// The buying sheet (cloud-buy.mjs): its channels, and the Cloud's name and colour (Servers entry once listed).
const cloudLook = createCloudLook({ store: lookFile(() => path.join(app.getPath("userData"), cloudTarget(process.env).look), fs), accountId: () => cloudAccount?.state().account?.id ?? null,
  homeEntry: cloudHomeEntry, saveEntry: (origin, look) => persistEnvironments(withEnvironmentLook(environmentsState, origin, look)), listedName: () => homeLook(cloudAccount?.state())?.name ?? null });
const cloudBuy = installCloudBuy({ ipcMain, guard: localWorkspaceOnly, client: ensureCloudAccount, offersReady: cloudOffersReady, clipboard, look: cloudLook });
const settingsFile = createSettingsFile({ here: () => localPageShown({ remoteAccess: Boolean(desktopRemoteAccess), pageUrl: placePage()?.getURL() ?? "", localOrigin: rendererOrigin(), homePath: HOME_SCREEN_PATH }), dataDir: () => runningDataDir ?? startupEnvironmentDir(environmentsState, desktopDataDir()), request: (...args) => localServerRequest(...args), shell, dialog, fs, t: nativeT, log: slog }); const localServerRequest = (route, init = {}) => (serverProc && serverReady ? fetch(`http://127.0.0.1:${SERVER_PORT}${route}`, { ...init, redirect: "error", credentials: "omit", headers: { ...init.headers, [DESKTOP_MUTATION_HEADER]: desktopMutationToken } }) : Promise.reject(new Error("not running"))); launchRecord.deliverWith((part) => localServerRequest("/api/diagnostics/launch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(part), signal: AbortSignal.timeout(5_000) }).then((res) => res.json()));
const extensionLogin = installExtensionLogin({ ipcMain, guard: localWorkspaceOnly, local: localServerRequest, log: slog, recordStore: jsonFile(path.join(app.getPath("userData"), "extension-grants.json")), fetch, cookieFetch: (...args) => session.defaultSession.fetch(...args),
  account: () => cloudAccount, environments: () => environmentsState.environments, myCloud, cloudAsleep: () => cloudPower.asleep(), lending: () => ({ environment: lendingTarget.environment(), sharing: computerSharing }) });
const teamProfileSeeds = createTeamProfileSeeds({ teamFetch: (...args) => session.defaultSession.fetch(...args), localRequest: localServerRequest, log: slog });
const oneHome = installOneHome({ ipcMain, clean: cleanWorkspace, dataDir: desktopDataDir, linkKeyFile: () => path.join(desktopDataDir(), "grok-connector-key"), cloudPage: cloudPageAsking, pageOrigin: activePageOrigin, confirmMove: confirmTeamMove, server: () => serverProc, cookieFetch: (...args) => session.defaultSession.fetch(...args), home: () => (myCloud() && cloudAccount ? { origin: myCloud(), grant: () => cloudAccount.pairHome() } : null), power: cloudPower, file: () => path.join(app.getPath("userData"), "cloud-send.json"), localRequest: localServerRequest, space: { disk: () => cloudPlanDisk(ensureCloudAccount().state()), grow: sizeGb => ensureCloudAccount().growDisk(sizeGb) }, reconnect: origin => signInCloudSession({ origin, mine: myCloud(), pair: () => ensureCloudAccount().pairHome(), fetch: (...args) => session.defaultSession.fetch(...args) }), window: () => (desktopRemoteAccess ? null : mainWindow), localOrigin: rendererOrigin, account: () => cloudAccount, journalFile: () => path.join(app.getPath("userData"), "one-home.json"), tempRoot: () => path.join(app.getPath("temp"), "openmaus-one-home"), lend: projects => sharingController().lendProjects(projects), phone: { paired: () => companionStartsAtLaunch({ remoteClient: Boolean(desktopRemoteAccess), serverReady }), start: () => startDesktopCompanion({ waitForHosted: false, remember: false }).then(() => {}) }, openHome: () => void showHome({ place: "cloud" }), openTeam: team => void showHome({ place: { team: team.id, name: team.name } }), openLocal: () => void showHome(), restart: () => relaunchAfterDesktopRemoteChange(), version: app.getVersion(), log: slog, other: () => ownHome, ownPlaces: () => { try { return placesTogether.ownPlaces(); } catch { return null; } }, openPlace: place => void workspaceMenuAction(() => switchEnvironment(place.id)), accountsHere: () => accountRing()?.count() ?? 1, chooses: true, sellsCloud: async () => { if (!(await cloudOffersReady())) return false; const joined = ensureManagedDesktop().state(); return joined.status === "signed-out" || !joined.organization; }, t: nativeT, moveLending: () => ({ state: sharingController().cloudState(lendingTarget.environment()), paused: sharingController().paused() }), allowCommands: () => lendingDialogs.lendTerminal(true, () => sharingController().lendTerminal(true)) }); ownHome = installOwnHome({ t: nativeT, localRequest: localServerRequest, fetch: (...args) => session.defaultSession.fetch(...args), environments: () => environmentsState.environments, handoff: what => oneHome.handoff(what), cloudJournal: () => oneHome.journal(), journal: jsonFile(path.join(app.getPath("userData"), "own-home.json")), choice: jsonFile(path.join(app.getPath("userData"), "own-home-choice.json")), sendState: jsonFile(path.join(app.getPath("userData"), "own-home-send.json")), lend: (projects, place) => sharingController().lendProjects(projects, place), phone: { paired: () => companionStartsAtLaunch({ remoteClient: Boolean(desktopRemoteAccess), serverReady }), start: () => startDesktopCompanion({ waitForHosted: false, remember: false }).then(() => {}) }, openHome: place => void workspaceMenuAction(() => switchEnvironment(place.id)), lastInput: oneHome.lastInput, version: app.getVersion(), log: slog, onChange: () => { oneHome.publish(); computerSharing?.cloudChanged(); railChanged(); } }); botLink = createBotLinkMain({ wanted: () => placesTogether.on(), switchedOff: () => placesTogether.switchedOff(), chosen: () => placesTogether.chosen(), powerChecked: cloudAwakeNow, napped: () => cloudPower.hold(), proved: () => cloudPower.woke(), quietMs: START_QUIET_MS, localRequest: localServerRequest, fetch: (...args) => session.defaultSession.fetch(...args), cloud: () => ({ origin: myCloud(), account: cloudAccount?.state().account?.id ?? null, asleep: cloudPower.asleep(), since: cloudAccount?.power()?.since ?? null, signedOut: cloudAccount?.state().status === "signed-out" }), cloudName: () => nativeT("cloudSetup.myCloud"), changed: () => placesTogether.linkChanged(), log: slog, servers: { own: () => { try { return placesTogether.ownPlaces(); } catch { return null; } }, environments: () => environmentsState.environments, tunnels: () => { try { return sshServers.view(); } catch { return null; } }, lentAs: id => { try { return sharingController().lentAs(id); } catch { return null; } }, cloudLinks: jsonFile(path.join(app.getPath("userData"), "server-cloud-links.json")) } }); twoPlaces = installTwoPlacesMain({ t: nativeT, ipcMain, guard: localWorkspaceOnly, localRequest: localServerRequest, fetch: (...args) => session.defaultSession.fetch(...args), environments: () => environmentsState.environments, cloud: () => ({ origin: myCloud(), asleep: cloudPower.asleep() }), oneHome, ownHome, dismissed: jsonFile(path.join(app.getPath("userData"), "two-places.json")), lastRead: jsonFile(path.join(app.getPath("userData"), "two-places-read.json")), account: () => cloudAccount, teamsRemembered: jsonFile(path.join(app.getPath("userData"), "team-places.json")), together: () => { try { return placesTogether.on(); } catch { return false; } }, awakeNow: async () => (await cloudAwakeNow()) && !cloudPower.asleep(), log: slog, tell: () => { if (placePageIsLocal()) placePage().send("two-places:changed"); } }); providerKeysSync = createProviderKeysSync({ cloud: () => ({ origin: myCloud(), account: cloudAccount?.state().account?.id ?? null, asleep: cloudPower.asleep(), signedOut: cloudAccount?.state().status === "signed-out" }), powerChecked: cloudAwakeNow, napped: () => cloudPower.hold(), localRequest: localServerRequest, handoff: what => oneHome.handoff(what), fetch: (...args) => session.defaultSession.fetch(...args), store: jsonFile(path.join(app.getPath("userData"), PROVIDER_KEYS_SYNC_FILE)), focused: () => powerMonitor.getSystemIdleState(60) !== "locked" && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()), log: slog });
// Teams from the verified session as places this window shows (home-places.mjs): the one to open next time, and its lines.
const homePlaces = createHomePlaces({ store: jsonFile(path.join(app.getPath("userData"), "home-place.json")), environments: () => environmentsState, persist: persistEnvironments, makeId: randomUUID, homeOrigin: myCloud, homeName: name => cloudLook.homeName(name), synced: state => teamLinks.changed(state), log: slog });
const homeWindow = createHomeWindow({ clean: cleanWorkspace, journal: oneHome.journal, frozen: oneHome.marker, account: () => (app.isPackaged && !desktopRemoteAccess ? cloudAccount : null), restored: cloudAccountRestored,
  window: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null), ensureWindow: () => { if (!mainWindow || mainWindow.isDestroyed()) createWindow({ deferNavigation: true }); },
  localOrigin: rendererOrigin, recent: origin => chromeRail.recent(origin), cookieFetch: (...args) => session.defaultSession.fetch(...args), power: cloudPower, splash: () => startupScreen, lastInput: oneHome.lastInput, rehomed: () => talk.homeChanged(), log: slog, t: nativeT,
  hosts: () => session.defaultSession, readyStore: jsonFile(path.join(app.getPath("userData"), "cloud-ready.json")), ownMove: () => ownHome?.underWay() ?? null, useHere: async () => (await ownHome?.useHere()) ?? false,
  remembered: homePlaces.remembered, remember: homePlaces.remember, left: homePlaces.left, drop: homePlaces.drop,
  publish: view => { placeSwitch.waking(view?.screen === "waking"); if (placePageIsLocal()) placePage().send("home:state-changed", view); },
  go: (url, origin, place) => { if (place?.kind === "team" || place?.kind === "own") { activatePlace(place); if (place.kind === "team") { teamProfileSeeds.opened(place.origin); teamLinks.opened(place.id); } } else if (origin) activateCloud(origin); else if (activeEnvironment(environmentsState)) persistEnvironments(withActive(environmentsState, LOCAL_ID)); return navigateMainWindow(url, true); },
  reopen: (place, still) => reopenSavedServer(place, { still, saved: () => environmentsState.environments.filter(handSaved), fetch: (...args) => session.defaultSession.fetch(...args), opened: async (entry) => { homePlaces.remember(null); persistEnvironments(withActive(environmentsState, entry.id)); return navigateMainWindow(activeOrigin(), true); } }),
  showLocal: leaving => { if (!mainWindow || mainWindow.isDestroyed()) return createWindow(); if (!leaving) return; persistEnvironments(withActive(environmentsState, LOCAL_ID)); return navigateMainWindow(rendererOrigin()); } });
installHomeWindowIpc({ ipcMain, homeWindow, cloudPage: cloudPageAsking, repairLocal: createLocalSignInRepair({ ready: () => app.isPackaged && !desktopRemoteAccess && serverReady, origin: rendererOrigin, port: () => SERVER_PORT, cookies: () => session.defaultSession.cookies, window: () => mainWindow, log: slog }) });
/** Every path that shows the window: My Cloud once it is the person's home, else as before. */
function showHome(options) {
  return homeWindow.show(options).catch(error => slog(`home: ${error?.message ?? error}`));
}
const showStartPlace = () => openStartPlace({ home: homeWindow, places: homePlaces, profiles: localProfiles, ensureWindow: () => { if (!mainWindow || mainWindow.isDestroyed()) createWindow(); }, log: slog, server: id => { const entry = environmentsState.environments.find(candidate => candidate.id === id && handSaved(candidate)); return entry ? reopenSavedServerAtLaunch(entry, { saved: () => environmentsState.environments.filter(handSaved), fetch: (...args) => session.defaultSession.fetch(...args), ownEnvironmentId, declined: () => { if (environmentsState.activeId === entry.id) persistEnvironments(withActive(environmentsState, LOCAL_ID)); }, opened: async (found) => { if (!mainWindow || mainWindow.isDestroyed()) createWindow({ deferNavigation: true }); persistEnvironments(withActive(environmentsState, found.id)); return navigateMainWindow(activeOrigin()); } }) : Promise.resolve(false); } }).catch(error => slog(`start: ${error?.message ?? error}`)); const openOwnCloud = id => { homeWindow.cancel(); return showHome({ place: { cloud: id, name: environmentsState.environments.find(entry => entry.cloud?.id === id)?.name } }); };
const placeInbox = createPlaceInboxWatch({ places: () => [{ id: LOCAL_ID, local: true }, ...environmentsState.environments.filter(entry => entry.kind !== "local" && entry.origin)], activeId: () => environmentsState.activeId, local: localServerRequest, cloudFetch: (...args) => session.defaultSession.fetch(...args), asleep: origin => homeWindow.asleepAt(origin), shown: () => !desktopRemoteAccess && serverReady && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()), changed: () => railChanged() }); const homeOfUrl = url => { let at = null; try { at = new URL(url); } catch { return "other"; } return at.origin === rendererOrigin() ? (at.pathname === HOME_SCREEN_PATH ? "waking" : "computer") : at.origin === myCloud() ? "cloud" : "other"; }; const placeShown = () => { const page = placePage(); return page && !page.isLoadingMainFrame() ? homeOfUrl(page.getURL()) ?? "other" : null; }; const shownHome = () => { const place = placeShown(); return place === "computer" || place === "cloud" ? place : null; }; const togetherCommands = () => { try { void sharingController().lendTerminal(true)?.catch?.(error => slog(`together: commands not lent (${error?.message ?? error})`)); } catch (error) { slog(`together: commands not lent (${error?.message ?? error})`); } }; const placesTogether = installPlacesTogether({ ipcMain, asking: cloudPageAsking, rail: event => chromeRail.owns(event) || (senderIsLocal(event) && placesTogether.placeOnRail("computer", "computer") !== null), together: createPlacesTogether({ turnedOn: togetherCommands, own: { environments: () => environmentsState.environments, fetch: (...args) => session.defaultSession.fetch(...args), tunnels: () => { try { return sshServers.view(); } catch { return null; } }, mine: () => myCloud(), home: () => ownHome?.home() ?? null, seenFile: path.join(app.getPath("userData"), "places-seen.json"), log: slog, openServer: (id, target) => (target ? newBotThere.ask(environmentsState.environments.find(entry => entry.id === id), "desktop-notifications:open", target) : workspaceMenuAction(() => switchEnvironment(id))), newBotThere: id => newBotThere.ask(environmentsState.environments.find(entry => entry.id === id)), circles: () => railList(), cloudCircle: () => environmentsState.environments.find(entry => entry.origin === myCloud())?.id ?? null }, links: { place: (key, id) => botLink?.placeLink(key, id) ?? null, commands: () => botLink?.commands() ?? null, cloudsHere: on => sharingController().lendTerminal(on === true) }, inPlace: createPlaceChatMain({ cloud: () => ({ origin: myCloud(), account: cloudAccount?.state().account?.id ?? null, asleep: cloudPower.asleep() }), grant: () => ensureCloudAccount().pairHome(), wake: () => cloudAccount?.wakeHome(), server: () => serverProc, fetch: (...args) => session.defaultSession.fetch(...args), servers: { place: key => placesTogether?.ownPlaces()?.place(key) ?? null, tunnel: id => (environmentsState.environments.find(entry => entry.id === id)?.ssh ? (() => { try { return sshServers.view()?.[id]?.state ?? "down"; } catch { return "down"; } })() : null) }, made: placeSessionsFile(path.join(app.getPath("userData"), PLACE_SESSIONS_FILE)), signIns: changed => session.defaultSession.cookies.on("changed", (_event, cookie, _cause, removed) => { if (removed) changed(cookie.domain); }), log: slog }), commands: { on: () => sharingController().terminalOn(), set: on => (on ? lendingDialogs.lendTerminal(true, () => sharingController().lendTerminal(true)) : sharingController().lendTerminal(false)) }, pref: togetherPrefFile(path.join(app.getPath("userData"), PLACES_TOGETHER_FILE)), cloud: () => ({ origin: myCloud(), account: cloudAccount?.state().account?.id ?? null, asleep: cloudPower.asleep() }), powerChecked: cloudAwakeNow, computer: () => togetherComputer({ cloudHome: Boolean(homeWindow.cloudOrigin()), ownHome: Boolean(ownHome?.origin()), frozen: cleanWorkspace.marker().frozen, profile: cleanWorkspace.profile(), running: runningDataDir }), local: localServerRequest, cloudFetch: (...args) => session.defaultSession.fetch(...args), napped: () => cloudPower.hold(), address: (home, botId) => botLink?.address(home, botId) ?? null, shown: placeShown, focused: () => powerMonitor.getSystemIdleState(60) !== "locked" && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()), openPlace: home => { const entry = home === "cloud" ? environmentsState.environments.find(candidate => candidate.origin === myCloud()) : null; return home === "cloud" && (!entry || myCloud() === homeWindow.cloudOrigin()) ? showHome({ place: "cloud" }) : workspaceMenuAction(() => switchEnvironment(entry?.id ?? LOCAL_ID)); }, send: (channel, value) => { if (shownHome()) placePage().send(channel, value); }, changed: () => { botLink?.look(); if (shownHome()) placePage().send("places-together:changed"); try { togetherBackground.changed(); } catch {} const offered = JSON.stringify([placesTogether?.offered() ?? null, placesTogether?.railCovered() ?? false]); if (offered !== togetherOnRail) { togetherOnRail = offered; railChanged(); } } }) }); let togetherOnRail = "null"; const togetherBackground = createTogetherBackground({ cloudHome: () => Boolean(homeWindow.cloudOrigin()), togetherOn: () => placesTogether.switchOn(), shown: placeShown, ownCopyRuns: () => cleanWorkspace.ownCopy(), running: () => cleanWorkspace.profile(), dataDir: desktopDataDir, open: id => cleanWorkspace.open(id, { background: true }), leave: () => cleanWorkspace.leave({ background: true }), busy: async () => { const said = await (await localServerRequest("/api/move/freeze", { signal: AbortSignal.timeout(5_000) })).json(); return typeof said?.busy === "string"; }, linkOff: async () => { await botLink?.look(); await botLink?.look(); }, log: slog });
const restoreStarts = createRestoreStarts({ t: nativeT, app: () => app.name, place: dir => restorePlace({ dir, dataDir: desktopDataDir(), saved: environmentsState.environments, profileName: id => localProfiles.name(id), stayed: oneHome.stayed(), t: nativeT }), computer: () => (oneHome.stayed() ? profileDir(desktopDataDir(), oneHome.stayed()) : desktopDataDir()), tell: message => { void dialog.showMessageBox({ type: "info", message }).catch(() => {}); }, installing: line => { startupScreen?.status(`${nativeT("native.restore.title")} ${line}`); if (mainWindow && !mainWindow.isDestroyed()) restorePage.coverIfWaiting(mainWindow, pageOf(mainWindow)); else if (startupScreen && !hiddenStart) createWindow({ deferNavigation: true }); }, ended: ready => { const page = mainWindow && !mainWindow.isDestroyed() ? pageOf(mainWindow) : null; if (!ready && page && restorePage.shows(page)) void page.loadURL(bootErrorPage()).catch(() => {}); allWindowsClosedQuit.check(); }, shownFile: () => path.join(app.getPath("userData"), "restore-notes-shown.json"), changed: () => railChanged(), log: slog }); const restorePage = createRestoringPage({ t: nativeT, lang: () => nativeText.intlTag(), line: () => restoreStarts.line(), localOrigin: rendererOrigin, others: () => railList().filter(place => place.opens && !place.restoring && !place.account && place.kind !== "computer").map(place => ({ id: place.id, name: place.name })), open: id => rail.open(id), waiting: serverUnavailableWindows, log: slog }); const localProfiles = createLocalProfiles({ registry: createProfileRegistry({ dataDir: desktopDataDir }), clean: cleanWorkspace, dataDir: desktopDataDir, allowed: () => app.isPackaged && !desktopRemoteAccess, home: () => (homeWindow.cloudOrigin() ? "cloud" : ownHome?.origin() ? "server" : cleanWorkspace.marker().frozen && !oneHome.stayed() ? null : "local"), stayed: () => oneHome.stayed(), window: { openProfile: id => homeWindow.openProfile(id), profile: () => homeWindow.profile(), showCloud: () => showHome({ place: "cloud" }) }, showLocal: () => { homeWindow.cancel(); persistEnvironments(withActive(environmentsState, LOCAL_ID)); return navigateMainWindow(rendererOrigin()); }, showServer: () => { const place = ownHome?.home() ?? null; if (!place?.id || !place.origin) return; homeWindow.cancel(); homePlaces.remember({ server: place.id }); persistEnvironments(withActive(environmentsState, place.id)); return navigateMainWindow(place.origin); }, onLocal: placePageIsLocal, busy: async () => { const said = await (await localServerRequest("/api/move/freeze", { signal: AbortSignal.timeout(5_000) })).json(); return typeof said?.busy === "string" ? { name: said.busy, what: said.what } : null; }, trash: dir => shell.trashItem(dir), reserved: () => nativeT(process.platform === "darwin" ? "rail.thisMac" : "rail.thisPc"), remember: homePlaces.remember, changed: () => railChanged(), log: slog }); const railList = () => { ownHome?.refresh(); const settling = localProfiles.settling(); return railPlaces({ saved: environmentsState, waiting: placeInbox.waiting, reach: (id) => { try { return savedServerStatus.list().find((row) => row.id === id) ?? null; } catch { return null; } }, home: homeWindow.cloudOrigin() ?? ownHome?.origin() ?? null, mine: myCloud(), state: desktopRemoteAccess ? null : cloudAccount?.state(), offers: entry => !desktopRemoteAccess && ownHome?.offers(entry) === true, accounts: accountRing.waiting(), profiles: localProfiles.places({ activeLocal: environmentsState.activeId === LOCAL_ID }), restoring: restoreStarts.running(), computerSettling: settling && settling.id === null ? settling.name : null, together: placesTogether.offered() && { on: placesTogether.offered().on, profile: cleanWorkspace.profile() } }); };
// The rail as the window's own chrome (chrome-rail.mjs): this app's page beside every place's page, the one that lists.
const placeSwitch = createPlaceSwitch({ changed: () => { talk.placeChanged(); railChanged(); providerKeysSync?.switched(); }, stop: () => { talk.stopRoomSpeech(); homeWindow.stopOpening(); }, kept: () => homePlaces.remembered(), pageSettled: () => chromeRail.pageSettled() }); const openPlace = (id, stale) => workspaceMenuAction(async () => { const joined = id === LOCAL_ID ? restoreStarts.join(restoreStarts.computerDir()) : null; if (id === LOCAL_ID) await cleanWorkspace.settled(); if (joined && !(await joined) && !stale()) throw new Error(restoreStarts.failureText(restoreStarts.computerDir()) ?? nativeT("native.dialog.switchEnv.body")); if (!stale()) await switchEnvironment(id, stale); }); const chromeRail = createChromeRail({ createView: options => new WebContentsView(options), preload: path.join(__dirname, "preload.cjs"), log: slog, prefs: () => desktopPrefs, changed: () => rail.changed(), openComputer: (page) => openComputerSettings({ window: () => mainWindow, onLocal: (win) => senderIsLocal({ sender: pageOf(win) }), showLocal: () => placeSwitch.ask(LOCAL_ID, stale => { localProfiles.cancel(); return openPlace(LOCAL_ID, stale); }) }, page),
  args: () => [...desktopCompanionRendererArguments(rendererOrigin(), desktopRemoteAccess), ...(app.isPackaged && !desktopRemoteAccess ? ["--omb-company-desktop=1"] : []), `--omb-app-version=${app.getVersion()}`],
  url: () => `${rendererOrigin()}${CHROME_RAIL_PATH}`, wanted: () => !desktopRemoteAccess && (serverReady || placeSwitch.target() !== null) && railList().length > 0 && !placesTogether.railCovered(), several: () => railList().length > 1 });
chromeRail.install(ipcMain); installSettingsPlaceMenu({ ipcMain, guard: workspaceOnly, places: railList, popup: (items, choose) => new Promise(done => Menu.buildFromTemplate(items.map(item => ({ label: item.label, type: "checkbox", checked: item.checked, click: () => choose(item.id) }))).popup({ window: mainWindow, callback: done })), open: id => placeSwitch.ask(id, stale => { if (id === LOCAL_ID) localProfiles.cancel(); return openPlace(id, stale); }), shows: id => Boolean(placePage()) && (placePageIsLocal() ? id === LOCAL_ID : environmentsState.activeId === id), send: page => placePage()?.send("app:open-settings", page) });
function railChanged() { chromeRail.refresh(); rail.changed(); }
const accountPages = [() => (placePageIsLocal() ? placePage() : null), () => ({ send: channel => chromeRail.send(channel) })];
const accountRing = createDesktopRing({ allowed: () => app.isPackaged && !desktopRemoteAccess, active: cloudAccountStore, savedStore: () => createCloudAccountStore({ file: path.join(app.getPath("userData"), cloudTarget(process.env).saved), encryption: cloudEncryption }), stash: () => jsonFile(path.join(app.getPath("userData"), cloudTarget(process.env).places)), client: ensureCloudAccount, origin: cloudTarget(process.env).origin, makeClient: ({ store, onState }) => createCloudAccountClient({ store, onState, platform: process.platform, deviceName: os.hostname().slice(0, 100) || nativeT("native.accounts.myComputer"), appVersion: app.getVersion(), origin: cloudTarget(process.env).origin, openBrowser: url => shell.openExternal(url) }), saved: () => environmentsState, persist: persistEnvironments, session: () => session.defaultSession, mine: () => myCloud(), leaveWindow: () => (placePage() && !placePageIsLocal() ? navigateMainWindow(rendererOrigin()) : null), rows: () => railList(), holding: () => oneHome.holding(), letGo: id => { homeWindow.accountLeaving(); homePlaces.remember(null); computerSharing?.leaveAccount(id); }, lendingDone: () => computerSharing?.goodbyesDone(), settled: () => showHome(), forgetLending: env => sharingController().forget(env), tell: () => { accounts.tell(); railChanged(); }, log: slog }); const accounts = installAccounts({ ipcMain, ownPage: event => chromeRail.owns(event) || cloudPageAsking(event) === "local", placePage: event => cloudPageAsking(event) !== null || ownCloudPage(event) !== null || homeWindow.homePage(event) || (Boolean(ownHome?.home()) && activeEnvironment(environmentsState)?.origin === ownHome.home().origin && workspaceSenderAllowed(event, placePage(), environmentsState, rendererOrigin())), ownServerPage: event => Boolean(ownHome?.owns(activeEnvironment(environmentsState) ?? {})) && workspaceSenderAllowed(event, placePage(), environmentsState, rendererOrigin()), account: () => (app.isPackaged && !desktopRemoteAccess ? cloudAccount : null), client: ensureCloudAccount, ring: accountRing, t: nativeT, holdSheet: open => chromeRail.holdOpen(open), tellSheet: request => chromeRail.send("accounts:open-sheet", request), tell: () => { for (const page of accountPages) page()?.send("accounts:changed"); } });
const railActs = (event, id) => chromeRail.owns(event) || (senderIsLocal(event) && placesTogether.listsCircle(id)); const rail = installCloudRail({ t: nativeT, ipcMain, clipboard, openCloud: openOwnCloud, switchAccount: id => accountRing().switchTo(id), account: () => (app.isPackaged && !desktopRemoteAccess ? cloudAccount : null),
  guard: handler => (event, ...args) => (chromeRail.owns(event) ? handler(event, ...args) : workspaceOnly(handler)(event, ...args)),
  lists: event => chromeRail.owns(event), acts: railActs, trusted: event => chromeRail.owns(event) || senderIsLocal(event), beside: () => chromeRail.shown() && chromeRail.tabs() !== null, tabs: () => chromeRail.tabs() !== null,
  targets: () => [placePage(), { send: channel => chromeRail.send(channel), isDestroyed: () => false }],
  places: railList, ask: placeSwitch.ask, switching: placeSwitch.target, listChanged: list => serverMenu.changed(list), open: openPlace, makeHome: id => ownHome.start(id), forget: id => forgetEnvironment(id, false, true), rename: (id, name) => { const next = withPlaceName(environmentsState, id, name); if (next) persistEnvironments(next); return Boolean(next); }, openProfile: (id, stale = () => false) => workspaceMenuAction(async () => { const dir = profileDir(desktopDataDir(), id), joined = restoreStarts.join(dir); await cleanWorkspace.settled(); if (stale()) return; if (joined && !(await joined)) throw new Error(restoreStarts.failureText(dir) ?? nativeT("native.places.profileFailed")); const opened = await localProfiles.open(id, stale); railChanged(); if (opened === false) throw new Error(restoreStarts.failureText(dir) ?? nativeT("native.places.profileFailed")); }), local: localProfiles,
  add: { choices: () => ({ cloud: cloudOffersAllowed(), link: !desktopRemoteAccess, address: !desktopRemoteAccess && !homeWindow.cloudOrigin(), account: !desktopRemoteAccess && Boolean(accounts.view().active) }),
    probe: serverConnect.probe, tailscalePeers: () => listTailscalePeers(), run: (choice, link, code) => (choice === "link" ? (link ? (code === null ? connectHostedWorkspace(link) : serverConnect.connect(link, code)) : addServerFromClipboard()) : choice === "address" ? openWorkspaceSettings() : homeWindow.cloudOrigin() ? undefined : openCloudAdd("app_menu")) } });
const announceAddedCloud = createAddedCloudNotice({ t: nativeT, Notification, focused: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()), sheetOpen: rail.sheetOpen,
  open: id => { if (!desktopTray?.show()) activateExistingWindow(appWindows()); void openOwnCloud(id); }, shown: () => cloudAccount?.addDone() }); const desktopNotifications = installDesktopNotifications({ ipcMain, Notification, nativeImage, fetch: (...args) => session.defaultSession.fetch(...args), window: () => mainWindow, mayNotify: (contents, url) => appPermissions?.check(contents, "notifications", url, { isMainFrame: true }) === true, reveal: revealForLink, openPlace: origin => (origin === homeWindow.cloudOrigin() ? showHome({ place: "cloud" }) : workspaceMenuAction(() => switchEnvironment(origin === rendererOrigin() ? LOCAL_ID : environmentsState.environments.find(entry => entry.origin === origin)?.id))), openExternal: url => shell.openExternal(url), stateFile: () => path.join(app.getPath("userData"), "desktop-notifications.json") }); const windowlessNotifications = createWindowlessNotifications({ window: () => mainWindow, stopping: () => desktopShutdownStarted, environment: () => activeEnvironment(environmentsState), homeOrigin: () => homeWindow.placeOrigin(), localOrigin: rendererOrigin, localRequest: localServerRequest, fetch: (...args) => session.defaultSession.fetch(...args), show: desktopNotifications.notified, sleeping: origin => { if (origin === myCloud()) cloudPower.hold(); } });
installMediaClicks({ ipcMain, guard: localWorkspaceOnly, downloads: mediaDownloads, origin: rendererOrigin, current: () => serverReady && !desktopRemoteAccess && !activeRemote(environmentsState) && desktopPrefs?.openMedia() && serverProc,
  local: event => workspaceSenderAllowed(event, placePage(), environmentsState, rendererOrigin()) });
// A place's colour (place-look.mjs): the Admin's for a Cloud, this app's for This computer and a server connected by
// hand; changed on the place's own page or from the window's rail, whatever that server runs.
installPlaceLook({ ipcMain, guard: workspaceOnly, place: () => savedPlace(environmentsState), session: () => ({ clouds: desktopRemoteAccess ? null : cloudAccount?.state().clouds ?? null, homeOrigin: myCloud() }),
  setColor: (id, swatch) => ensureCloudAccount().setCloudColor(id, swatch), save: (id, color) => persistEnvironments(withPlaceColor(environmentsState, id, color)),
  rail: { owns: event => chromeRail.owns(event), acts: railActs, places: railList, saved: id => savedPlace(environmentsState, id) }, t: nativeT });
const lendingDialogs = createLendingDialogs({ dialog, window: () => mainWindow, validate: validateSharedFolders, isHome: isHomeFolder, isSystemDrive, t: nativeT });
// Settings → Servers' computer access, and the popup after pairing a server of the person's own (server-lending.mjs).
const serverLending = installServerLending({ ipcMain, guard: localWorkspaceOnly, sharing: sharingController, dialogs: lendingDialogs, validate: validateSharedFolders, dialog, window: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
  saved: savedWorkspace, candidate: lendableServer, isOwnHome: env => env.origin === ownHome?.home()?.origin, flag: refreshSharedComputersAllowed, environments: () => environmentsState.environments, active: () => activeEnvironment(environmentsState), openSettings: openWorkspaceSettings, t: nativeT, log: slog, screen: screenControl.now, allowScreen: screenControl.start, local: event => cloudPageAsking(event) === "local", page: event => { const env = activeEnvironment(environmentsState); return env?.origin && env.kind !== "local" && activePageOrigin(event) === env.origin ? env : null; } });

const cloudSync = installCloudFiles({ t: nativeT, step: mainStalls.step,
  app, ipcMain, dialog, shell, powerMonitor, localWorkspaceOnly, cloudPage: cloudPageAsking, localDataDir: desktopDataDir(),
  fetch: (...args) => session.defaultSession.fetch(...args), parentWindow: () => { const focused = BrowserWindow.getFocusedWindow(); return focused && !focused.isDestroyed() ? focused : mainWindow && !mainWindow.isDestroyed() ? mainWindow : null; },
  send: (channel, value) => { placePage()?.send(channel, value); },
  cloudOrigin: () => myCloud(), cloudAccount: () => ensureCloudAccount(), stateDir: cloudTarget(process.env).sync, power: cloudPower, lending: { environment: lendingTarget.environment, sharing: sharingController, validate: validateSharedFolders },
});

// window.confirm() has no parent window, so (tiling) window managers cannot center it over the app.
ipcMain.handle("dialog:confirm", localWorkspaceOnly("dialog:confirm", async (_event, message) => {
  if (typeof message !== "string" || !message.trim() || message.length > 4096 || !mainWindow || mainWindow.isDestroyed()) return false;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: "warning",
    message,
    buttons: [nativeT("native.common.ok"), nativeT("native.common.cancel")],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}));

ipcMain.handle("environments:state", localWorkspaceOnly("environments:state", (event) => ({
  localOrigin: rendererOrigin(),
  remote: !senderIsLocal(event),
  packaged: app.isPackaged,
  activeId: environmentsState.activeId,
  environments: environmentsState.environments,
})));
ipcMain.handle("environments:switch", localWorkspaceOnly("environments:switch", (_event, id) => placeSwitch.ask(typeof id === "string" ? id : LOCAL_ID, stale => switchEnvironment(typeof id === "string" ? id : LOCAL_ID, stale)))); const newBotThere = createNewBotThere({ open: id => workspaceMenuAction(() => switchEnvironment(id)), shown: () => { const page = placePage(); return page && !page.isLoadingMainFrame() ? page.getURL() : null; }, waking: url => homeOfUrl(url) === "waking", send: (...args) => { placePage()?.send(...args); } }); installNewBotThere({ ipcMain, guard: localWorkspaceOnly, saved: () => environmentsState.environments, cloudOrigin: () => myCloud(), there: newBotThere, t: nativeT, inPlace: entry => placesTogether.newBotInPlace("computer", entry.id) });
ipcMain.handle("environments:create", localWorkspaceOnly("environments:create", (_event, name, dataDir) => createLocalEnvironment(
  typeof name === "string" ? name : "",
  typeof dataDir === "string" ? dataDir : undefined,
)));
ipcMain.handle("environments:pick-dir", localWorkspaceOnly("environments:pick-dir", async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { properties: ["openDirectory", "createDirectory"] });
  const chosen = canceled ? null : filePaths[0];
  return chosen ? { ok: true, path: chosen } : { ok: false };
}));
ipcMain.handle("environments:add-from-link", localWorkspaceOnly("environments:add-from-link", (_event, link, name) => {
  return connectHostedWorkspace(link, typeof name === "string" ? name : undefined);
}));
ipcMain.handle("environments:forget", localWorkspaceOnly("environments:forget", (_event, id, purge) => forgetEnvironment(typeof id === "string" ? id : "", purge === true)));
const savedServerStatus = createServerStatus({ entries: () => environmentsState.environments.filter((e) => e.kind === "remote" && !e.home && !e.team && !e.cloud), cloud: origin => accountCloudOrigins(cloudAccount?.state()).has(origin), check: (origin) => checkServer(origin, (...args) => session.defaultSession.fetch(...args)),
  appVersion: app.getVersion(), onChange: () => { railChanged(); if (placePageIsLocal()) placePage().send("environments:status-changed"); } });
installServerStatus({ ipcMain, guard: localWorkspaceOnly, status: savedServerStatus, app, powerMonitor, online: () => net.isOnline(), alsoRetry: () => managedComposio.retryNow() }); installUpdateAll({ ipcMain, guard: localWorkspaceOnly, servers: savedServerStatus.saved, fetch: (...args) => session.defaultSession.fetch(...args), send: (channel, view) => { if (placePageIsLocal()) placePage().send(channel, view); } }); const sshServers = setUpServerInstall({ ipcMain, guard: localWorkspaceOnly, send: (channel, view) => { if (placePageIsLocal()) placePage().send(channel, view); }, userData: app.getPath("userData"), state: () => environmentsState, persist: persistEnvironments, withSsh: environmentsModule.withSsh, forget: (id) => forgetEnvironment(id, false, true), sessionFetch: (...args) => session.defaultSession.fetch(...args), version: app.getVersion(), ports: () => [SERVER_PORT, SERVER_PORT + 1], ownEnvironmentId, tunnelsChanged: (view) => { try { placesTogether.reconcile(); } catch {} botLink?.tunnels(view); }, recheck: (id) => savedServerStatus.recheck(id), switchTo: (id) => workspaceMenuAction(() => switchEnvironment(id)), dialog, parent: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null), showingLocal: () => placeShown() === "computer", t: nativeT, log: slog }); const appInstaller = createDesktopAppInstaller({ app, shell, nativeImage, env: process.env, platform: process.platform, log: slog }); installAppInstall({ ipcMain, guard: localWorkspaceOnly, installer: appInstaller }); const appPagePreferences = () => ({ contextIsolation: true, preload: path.join(__dirname, "preload.cjs"), additionalArguments: [...desktopCompanionRendererArguments(rendererOrigin(), desktopRemoteAccess), ...(app.isPackaged && !desktopRemoteAccess ? ["--omb-company-desktop=1"] : []), `--omb-app-version=${app.getVersion()}`, ...(linuxSoftwareRendering ? [SOFTWARE_RENDERING_ARG] : [])] }); installLocalAppWindows({ ipcMain, guard: localOrHome, BrowserWindow, senderOrigin: (event) => { try { return new URL(event.senderFrame.url).origin; } catch { return null; } }, webPreferences: appPagePreferences, openChat: queueChatLink, openExternal: (url) => shell.openExternal(externalLinkUrl(url)), sizes: createAppWindowSizes({ file: () => path.join(app.getPath("userData"), "app-windows.json"), log: slog }), workAreas: () => screen.getAllDisplays().map((display) => display.workArea), icon: APP_ICON, background: () => windowBackground(nativeTheme.shouldUseDarkColors), log: slog, launches: appLaunches, ready: () => app.isReady() && serverReady, launchOrigin: () => rendererOrigin(), windowDetails: (id) => appInstaller.windowDetails(id) }); installChatPopoutWindows({ ipcMain, guard: localOnly, BrowserWindow, webPreferences: appPagePreferences, origin: rendererOrigin, openExternal: (url) => shell.openExternal(externalLinkUrl(url)), contextMenu: showContextMenu, sizes: createChatWindowSizes({ file: () => path.join(app.getPath("userData"), "chat-windows.json"), log: slog }), workAreas: () => screen.getAllDisplays().map((display) => display.workArea), icon: APP_ICON, background: () => windowBackground(nativeTheme.shouldUseDarkColors), chrome: () => windowChromeOptions(process.platform, windowFrameNow()), log: slog }); for (const signal of ["resume", "unlock-screen"]) powerMonitor.on(signal, () => cloudAccount?.freshen()); // a woken computer reads its MausBot Cloud sign-in at once

// A cloud page may open the native chooser, never choose a destination or edit the saved list.
// Once My Cloud is home the switcher lists only whole places, and shows only when there is more than My Cloud.
const homeAlone = () => Boolean(homeWindow.cloudOrigin()) && !otherPlaces(environmentsState, homeWindow.cloudOrigin()) && !localProfiles.places({ activeLocal: false }).length;
ipcMain.handle("workspaces:state", workspaceOnly(event => ({ ...workspaceSummary(environmentsState), ...(homeAlone() && homeWindow.homePage(event) ? { home: true } : {}), ...(cleanWorkspace.profile() && senderIsLocal(event) ? { profile: cleanWorkspace.profile(), ...(localProfiles.name(cleanWorkspace.profile()) ? { profileName: localProfiles.name(cleanWorkspace.profile()) } : {}) } : {}) })));
ipcMain.handle("workspaces:line", workspaceOnly(event => (cleanWorkspace.active() && senderIsLocal(event) && cleanWorkspace.profile() !== oneHome.stayed() ? (cleanWorkspace.profile() ? { kind: "profile", ...(localProfiles.name(cleanWorkspace.profile()) ? { name: localProfiles.name(cleanWorkspace.profile()) } : {}) } : { kind: "clean", ...(accountRing.waiting().some(row => row.id === oneHome.journal()?.cloud?.account) ? { saved: true } : {}) }) : homePlaces.line())));
let workspaceMenuOpen = false;
ipcMain.handle("workspaces:menu", workspaceOnly(async (event, from) => {
  if (workspaceMenuOpen || homeAlone()) return;
  workspaceMenuOpen = true;
  try {
    await cloudOffersReady();
    const menu = Menu.buildFromTemplate(workspaceMenuTemplate(environmentsState, {
      onSwitch: (id) => void workspaceMenuAction(() => placeSwitch.ask(id, stale => switchEnvironment(id, stale))),
      onConnect: () => void workspaceMenuAction(openWorkspaceSettings),
      onForget: (id) => void workspaceMenuAction(() => forgetEnvironment(id)),
      ...cloudMenuOptions(from === "howto" ? "app_howto" : "app_menu"),
      ...(await placesMenuOptions({ homeOrigin: homeWindow.cloudOrigin(), cloud: cloudHomeEntry(), home: oneHome.away() || ownHome?.away() === true, platform: process.platform, port: SERVER_PORT, text: nativeText })), localPlace: !(ownHome?.origin()), text: nativeText, locals: localProfiles.places({ activeLocal: environmentsState.activeId === LOCAL_ID }).map(local => ({ id: local.id, label: local.name ?? nativeT(process.platform === "darwin" ? "rail.thisMac" : "rail.thisPc"), shown: local.active === true })), onLocal: id => void workspaceMenuAction(async () => { if ((await localProfiles.open(id)) === false) throw new Error(nativeT("native.places.profileFailed")); }), ...(localProfiles.creatable() && senderIsLocal(event) ? { onNewLocal: () => event.sender.send("workspaces:new-local") } : {}),
    }));
    await new Promise((resolve) => menu.popup({ window: mainWindow, callback: resolve }));
  } finally {
    workspaceMenuOpen = false;
  }
}));

ipcMain.handle("desktop:capabilities", async (event) =>
  desktopCapabilities({
    remote: !senderIsLocal(event),
    platform: process.platform,
    env: process.env,
    packaged: app.isPackaged,
    localConnection: await cuaReady, frame: windowFrameNow(),
  }),
);

async function saveWorkspaceCredential(name, value, options) {
  const patchFor = CREDENTIAL_PATCH[name];
  if (!patchFor || typeof value !== "string") {
    throw new Error("Unsupported credential");
  }
  if (app.isPackaged && !(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error("The operating-system credential store is unavailable");
  }
  const secret = value.trim();
  const applyToHarness = async () => {
    if (app.isPackaged && !serverReady) throw new Error("The embedded bot server is unavailable");
    const secretStorage = app.isPackaged ? "?secretStorage=external" : "";
    const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/config${secretStorage}`, {
      method: "PUT",
      headers: desktopServerHeaders(
        { "content-type": "application/json" },
        { packaged: app.isPackaged, token: desktopMutationToken },
      ),
      body: JSON.stringify(patchFor(secret, options)),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw credentialSaveError(response.status, body, nativeT);
    return body;
  };
  if (!app.isPackaged) return applyToHarness();

  // Commit the encrypted value before the server makes it live; a failed reload rolls credentials.bin back.
  const saved = await updateSecureCredentialDocument(
    (credentials) => {
      if (secret) credentials[name] = secret;
      else delete credentials[name];
      return credentials;
    },
    applyToHarness,
  );
  if (name === "composioApiKey" && !secret) checkInManagedComposio();
  return saved;
}

installCredentialStoreIpc({ ipcMain, localOnly, dialog, windowFor: windowOf, t: nativeT, appName: () => app.name, unreadable: () => credentialStoreUnavailable, quitting: () => desktopShutdownStarted, moveAside: () => fs.renameSync(CREDENTIALS_FILE, `${CREDENTIALS_FILE}.unreadable-${Date.now()}`), log: slog, relaunch: relaunchAfterDesktopRemoteChange });
serveCredentialSaves({ ipcMain, localOnly, setPhoneSaver: setCompanionProviderKeySaver, save: saveWorkspaceCredential });

ipcMain.handle("approvals:set-trusted-mode", localOnly("approvals:set-trusted-mode", (_event, botId, mode, options) => {
  // A separately launched dev server is outside this trust path: never degrade this grant to loopback HTTP.
  if (!app.isPackaged || !serverProc) {
    throw new Error("Full and Custom approval modes require the embedded desktop server");
  }
  return trustedApprovalMode.request(serverProc, botId, mode, options);
}));

// Electron fixes a Windows window's title bar when the window is made; on macOS the choice applies at once.
const windowFrameNow = () => (process.platform === "win32" ? windowFrameMade : null) ?? desktopPrefs?.windowFrame() !== false;
async function broadcastDesktopCapabilities() {
  const localConnection = await cuaReady;
  const build = (remote) =>
    desktopCapabilities({ remote, platform: process.platform, env: process.env, packaged: app.isPackaged, localConnection, frame: windowFrameNow() });
  const local = build(false);
  chromeRail.send("desktop:capabilities-changed", local);
  let redacted = null;
  for (const window of [...appWindows(), ...chatPopoutWindows()]) {
    if (window.isDestroyed()) continue;
    let isLocal = false;
    try {
      isLocal = new URL(pageOf(window).getURL()).origin === rendererOrigin();
    } catch {}
    if (!isLocal) redacted ??= build(true);
    pageOf(window).send("desktop:capabilities-changed", isLocal ? local : redacted);
  }
}

setCuaStateListener((connection) => {
  screenControl.changed(connection); talk.syncPermissionPrompts?.();
  cuaReady = Promise.resolve(connection);
  void computerSharing?.screenChanged();
  void broadcastDesktopCapabilities().catch((error) => {
    console.error("[desktop] capability broadcast failed:", error);
  });
});

app.whenReady().then(async () => { launchRecord.mark("ready"); quietCloudFetch.install(session.defaultSession);
  await evictStartupCacheOnce({
    userData: app.getPath("userData"),
    currentVersion: app.getVersion(),
    clearCache: () => session.defaultSession.clearCache(),
    log: slog,
  });
  if (process.platform === "win32" || process.platform === "linux") {
    try {
      const tray = createSystemTray({ Tray, Menu, nativeImage, iconPath: APP_ICON, t: nativeT,
        getWindow: () => startupScreen?.window ?? mainWindow ?? (openWindowForLink ? (openWindowForLink(), mainWindow) : restoreStarts.line() !== null ? createWindow({ deferNavigation: true }) : null),
        onQuit: () => app.quit(), chatBubble: { checked: () => chatBubble.shown(), onToggle: on => chatBubble.set(on) },
      });
      if (process.platform === "win32") desktopTray = tray; else linuxTray = tray;
    } catch (error) {
      slog(`system tray unavailable: ${error?.message ?? error}`);
    }
  }
  hiddenStart = loginItem.startedHidden() || reopenedOutOfSight(); launchAnalytics.stage("started", { hidden: hiddenStart }); launchRecord.setHidden(hiddenStart);
  startupScreen = hiddenStart ? null : createStartupScreen({
    BrowserWindow, iconPath: APP_ICON, isQuitting: () => desktopShutdownStarted, t: nativeT, lang: nativeText.intlTag(),
    onQuit: () => app.quit(),
    onHide: desktopTray ? (win) => desktopTray.hide(win) : undefined,
    isHidden: () => desktopTray?.isHidden() ?? false,
    onShow: (win) => desktopTray?.windowShown(win),
    onFinished: () => { startupScreen = null; }, onReveal: via => launchAnalytics.stage("window_shown", { reason: via }),
  });
  bootHeadStart.start(); await startupScreen?.ready;
  if (desktopShutdownStarted) return;
  session.defaultSession.on("will-download", (_event, item, sender) => {
    if (mediaDownloads.claim(item, sender)) return;
    item.setSavePath(collisionFreeDownloadPath(app.getPath("downloads"), item.getFilename()));
    revealDownloadWhenDone(item, (filePath) => shell.showItemInFolder(filePath), { progress: (part) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(part); } });
  });
  // Registry before lease: the lease and the child's OMB_DATA_DIR both follow a named environment.
  environmentsState = environmentsStore.read(); sshServers.sync(environmentsState.environments);
  let bootDataDir = desktopDataDir();
  if (app.isPackaged) {
    const boot = bootEnvironmentDir(environmentsState, desktopDataDir());
    if (boot.fellBack) {
      slog(`boot environment ${boot.missingDir} is missing; falling back to the default data dir`);
      persistEnvironments({ ...environmentsState, activeId: LOCAL_ID });
      dialog.showErrorBox(nativeT("native.boot.folderMissing.title"), nativeT("native.boot.folderMissing.body", { folder: boot.missingDir }));
    }
    bootDataDir = boot.dataDir;
  }
  if (app.isPackaged) {
    try { launchRecord.begin("lease");
      // Acquire before either plaintext credential migration touches config.json.
      desktopDataDirLease = acquireDataDirLease(bootDataDir, { t: nativeT,
        legacyDataDir: path.join(app.getPath("home"), ".opengrokbot"),
      });
      runningDataDir = bootDataDir; launchRecord.end("lease"); launchRecord.mark("leaseTaken");
    } catch (error) {
      dialog.showErrorBox(
        nativeT("native.boot.unsafe.title"),
        error?.message ?? nativeT("native.boot.unsafe.fallback"),
      );
      app.quit();
      return;
    }
  }
  installServerSessions({ app, defaultSession: session.defaultSession, serverPort: () => SERVER_PORT,
    ownerToken: () => (app.isPackaged && serverReady ? desktopMutationToken : null) });
  if (app.isPackaged) app.setAsDefaultProtocolClient("openmausbot");
  if (process.platform === "darwin" && !app.isPackaged) app.dock.setIcon(APP_ICON); // the packaged app keeps its bundle's icon, or the one set in Finder
  secureCredentials = await bootHeadStart.take("credentials"); launchRecord.mark("keysRead");
  // An orphaned third-party key with no clear handler left: drop it rather than keep it at rest.
  if (secureCredentials && Object.hasOwn(secureCredentials, "assemblyAiApiKey") && !credentialStoreUnavailable) {
    try {
      const { assemblyAiApiKey: _removed, ...rest } = secureCredentials;
      await saveSecureCredentials(rest);
      secureCredentials = rest;
    } catch (error) {
      slog(`orphaned AssemblyAI key not removed: ${error?.message ?? error}`);
    }
  }
  if (app.isPackaged) {
    await secureComposioConfig();
    await secureWorkspaceConfig();
  }
  // From here on every credential writer must go through this serialized state.
  secureCredentialState = createSecureCredentialState(secureCredentials, saveSecureCredentials, {
    writable: !credentialStoreUnavailable,
  });
  secureCredentials = secureCredentialState.read();
  if (app.isPackaged) await ensurePhoneSecretIdentity(); await mcpSignInKey.ensure();
  companionE2E = createDesktopCompanionE2E({ isPackaged: app.isPackaged, fetchImpl: signInFetch, appVersion: app.getVersion(), readCredentials: () => secureCredentialState?.read() ?? secureCredentials, updateCredentials: updateSecureCredentialDocument, powerMonitor, log: slog, onState: phoneLinkFact.observe });
  void companionE2E.start();
  desktopRemoteAccess = desktopCompanionAccess(secureCredentials);
  const hostedAccount = desktopRemoteAccess ? null : ensureCompanionAccountService();
  // Display capture needs a one-shot renderer intent from the same frame/origin, no audio, and a user gesture.
  if (process.platform === "darwin" || process.platform === "linux") {
    session.defaultSession.setDisplayMediaRequestHandler(
      (request, callback) => {
        displayMediaRequestCount += 1;
        if (!displayMediaGuard.consume(request, rendererOrigin())) {
          respondToDisplayMediaRequest(callback, {});
          return;
        }

        const capabilities = desktopCapabilities({
          platform: process.platform,
          env: process.env,
          packaged: app.isPackaged,
        });
        const captureHost =
          process.platform === "darwin" ? "darwin" : capabilities.host.session;
        if (!capabilities.screenPreview.available) {
          respondToDisplayMediaRequest(callback, {});
          return;
        }

        desktopCapturer
          .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
          .then((sources) => {
            const source = selectCaptureSource({
              sources,
              host: captureHost,
              primaryDisplayId:
                process.platform === "linux" && captureHost === "x11"
                  ? screen.getPrimaryDisplay().id
                  : null,
            });
            if (!source) {
              console.warn(
                `[screen-preview] rejected ${captureHost} source set (${sources.length} candidates)`,
              );
            }
            respondToDisplayMediaRequest(callback, source ? { video: source } : {});
          })
          .catch((error) => {
            console.warn("[screen-preview] source discovery failed:", error);
            respondToDisplayMediaRequest(callback, {});
          });
      },
      { useSystemPicker: false },
    );
  }
  registerCuaIpc();
  androidDevice.registerIpc(ipcMain);
  registerUpdaterIpc({ pageAllowed: updaterPageAllowed, serverPage: event => activePageOrigin(event), confirmRestart: async (version, server) => Boolean(mainWindow && !mainWindow.isDestroyed()) && (await dialog.showMessageBox(mainWindow, { type: "question", message: nativeT("native.update.forServer", { version, server }), detail: nativeT("native.update.forServerDetail"), buttons: [nativeT("native.update.restartNow"), nativeT("native.update.notNow")], defaultId: 0, cancelId: 1, noLink: true })).response === 0 });
  desktopPrefs = nativeText.prefs;
  updatesConsent = registerDesktopPrefs({ ipcMain, cloudAccount: () => cloudAccount, prefs: desktopPrefs, localConfig: jsonFile(path.join(desktopDataDir(), "config.json")).read, cloudOffered: () => cloudAccountRestored().then(cloudOffersReady),
    frame: { made: () => windowFrameMade, restarts: process.platform === "win32", changed: () => void broadcastDesktopCapabilities() }, silenced: () => analyticsSilenced({ packaged: app.isPackaged, env: process.env }), analyticsChosen: () => launchAnalytics.settled(),
    languageChanged: (language, sender) => {
      for (const win of [...appWindows(), ...chatPopoutWindows()]) if (!win.isDestroyed() && pageOf(win) !== sender) pageOf(win).send("desktop-language:changed", language);
      chromeRail.send("desktop-language:changed", language);
    },
    onLanguage: language => { if (nativeText.set(language)) { applyNativeLanguage(); talk.relabel(); } }, onShown: (language, sender) => { if (isPlacePage(sender) && nativeText.follow(language)) { applyNativeLanguage(); talk.relabel(); } },
    page: event => senderIsLocal(event) ? "local" : cloudPageAsking(event) ?? (workspaceSenderAllowed(event, placePage(), environmentsState, rendererOrigin()) ? "server" : null) });
  talk.start({ pointPlace: () => ({ selection: placeSwitch.selectionSignal(), account: cloudAccount, active: activeRemote(environmentsState), page: placePage(), paired: desktopRemoteAccess && !desktopShutdownStarted ? desktopCompanionRelay?.speech : null }),
    cookies: session.defaultSession.cookies, cloudFetch: (...args) => session.defaultSession.fetch(...args),
    unavailable: () => void dialog.showMessageBox({ type: "info", message: nativeT("native.cloud.notReady") }),
    globalShortcut, screen, prefs: desktopPrefs, remote: () => Boolean(desktopRemoteAccess), away: () => homeWindow.current().kind !== "computer" && !homeWindow.profile(), starting: () => !serverReady, localRequest: localServerRequest, dataDir: () => runningDataDir, origin: rendererOrigin, menuChanged: refreshApplicationMenu }); if (!desktopShutdownStarted) chatBubble.restore(); // before the server start, which a restore install can hold
  // Before the window, so the harness has the CUA descriptor on first render.
  cuaReady =
    !desktopRemoteAccess && (process.platform === "darwin" || process.platform === "linux" || process.platform === "win32")
      ? startCua().catch((e) => {
          console.error("[cua] start failed:", e);
          return { mode: "unavailable", reason: String(e) };
        })
      : Promise.resolve({ mode: "unavailable", reason: "unsupported-platform" });
  if (desktopRemoteAccess) {
    try {
      desktopCompanionRelay = await startPairedDesktop(app, desktopRemoteAccess, {
        enroll: voiceEnrollment, prompt: voicePrompt, onReconnect: () => talk.placeChanged(),
      });
      SERVER_PORT = desktopCompanionRelay.port;
      serverReady = true; launchAnalytics.stage("server_ready", { reason: "relay" });
    } catch (error) {
      serverReady = false;
      slog(`desktop companion relay failed: ${error?.message ?? error}`);
    }
  } else if (app.isPackaged) {
    const booted = await startServerPackaged(); if (!booted && !desktopShutdownStarted) launchAnalytics.stage("server_failed");
    if (!booted && !desktopShutdownStarted && !registryRecovery.stopFor(bootDataDir) && bootDataDir !== desktopDataDir()) {
      slog(`boot environment ${bootDataDir} did not start; falling back to the default data dir`);
      persistEnvironments({ ...environmentsState, activeId: LOCAL_ID });
      try {
        desktopDataDirLease?.release();
      } catch (error) {
        slog(`boot fallback lease release failed: ${error?.message ?? error}`);
      }
      desktopDataDirLease = null;
      try {
        desktopDataDirLease = acquireDataDirLease(desktopDataDir(), { t: nativeT,
          legacyDataDir: path.join(app.getPath("home"), ".opengrokbot"),
        });
        runningDataDir = desktopDataDir();
      } catch (error) {
        dialog.showErrorBox(
          nativeT("native.boot.unsafe.title"),
          error?.message ?? nativeT("native.boot.unsafe.fallback"),
        );
        app.quit();
        return;
      }
      if (showBootFailure(dialog, nativeT, { retried: await startServerPackaged(), folder: bootDataDir })) app.quit();
    }
    if (!serverReady && !desktopShutdownStarted) serverSupervisor.startLater(startServerPackaged); // an always-on home keeps trying
  }
  if (desktopShutdownStarted) return;
  if (app.isPackaged && !desktopRemoteAccess) { void ensureManagedDesktop().start().then(() => companyBackupSchedule.start()).catch(() => {}); void managedDesktop.whenRestored().then(() => phoneLinkPolicy.recheck()); }
  // Fresh local use never makes a Cloud request; start only restores an existing grant.
  if (app.isPackaged && !desktopRemoteAccess) {
    cloudAccountRestoring = true;
    cloudAccountStarted = ensureCloudAccount().start().catch(() => {}).then(() => accountRing()?.start()).finally(() => { cloudAccountRestoring = false; });
  }
  void cloudAccountStarted.then(() => { cloudSignInRestored = true; void oneHome.kick(); void homeWindow.refresh(); }); void ownHome?.kick();
  startPairedPhoneLink(); phoneLinkRoutes.start();
  setLocalOrigin(rendererOrigin());
  session.defaultSession.webRequest.onCompleted({ urls: ["https://*/api/*"] }, details => homeWindow.responded(details));
  appPermissions = appPermissionHandlers({
    rendererOrigin, systemMicrophone: () => nativeActions.appleMediaPermissions ? systemPreferences.getMediaAccessStatus?.("microphone") ?? "unknown" : "unsupported", askSystemMicrophone: () => askForMicrophone({ available: nativeActions.appleMediaPermissions, systemPreferences }),
    mainContents: () => (placePage()),
    cloudHomeOrigin: myCloud,
    cloudHomeRestoring: () => cloudAccountRestoring ? cloudAccountRestored() : null,
    activeRemoteOrigin: () => activeEnvironment(environmentsState)?.origin ?? null,
    activeRemoteMicrophone: () => activeEnvironment(environmentsState)?.microphone === true,
    askRemoteMicrophone,
    homeOrigin: () => homeWindow.placeOrigin(),
  });
  session.defaultSession.setPermissionRequestHandler(appPermissions.request);
  session.defaultSession.setPermissionCheckHandler(appPermissions.check);
  // Maintainer grants never start while computer sharing is off; Cloud lending waits for a verified sign-in.
  void refreshSharedComputersAllowed().then((allowed) => {
    sharingController().start({ maintainer: allowed });
    cloudSync.start();
    void cloudAccountStarted.then(() => computerSharing?.cloudChanged());
  });
  let restoredOrganizationEntry = false;
  await workspaceMenuAction(async () => { restoredOrganizationEntry = await organizationEntry.restore(); });
  organizationEntryReady = true;
  // A cold-start action owns its first navigation; a default load started first would be aborted by it.
  const deliveredOrganizationEntry = await deliverOrganizationEntry();
  const deliveredCloudEntry = await cloudEntry.ready();
  if (!hiddenStart && !restoredOrganizationEntry && !deliveredOrganizationEntry && !deliveredCloudEntry) await showStartPlace(); void cloudAccountRestored().then(() => teamLinks.ready()); togetherBackground.start(); windowlessNotifications.start(); if (hiddenStart && oneHome.stayed()) void cleanWorkspace.open(oneHome.stayed(), { background: true }); // Out of sight, this computer's own copy in a profile still runs (one-home-stayed.mjs).
  // Reconcile incomplete setup and resume interrupted sign-out only once the local app is usable.
  if (hostedAccount) void hostedAccount.restore().catch(() => {});
  // Registering from an unreadable store would mint a second installation identity.
  if (credentialStoreUnavailable) {
    slog("skipping connected-apps registration: the credential store was unreadable this launch");
  }
  checkInManagedComposio();
  startUpdater(quietSignals({ powerMonitor, window: () => mainWindow, lastInput: oneHome.lastInput, local: localServerRequest, place: () => homeWindow.placeOrigin() ?? ownHome?.home()?.origin ?? null, cloudFetch: (...args) => session.defaultSession.fetch(...args), asleep: origin => homeWindow.asleepAt(origin), busy: () => ((oneHome.oneHome.busy() || ownHome?.busy()) && "move") || (computerSharing?.busy() && "lending") || (talk.busy() && "talk") || (companyBackupController || companyRestoreCommitting ? "backup" : null) }), desktopPrefs); alwaysOnHome.start(powerMonitor);
  refreshApplicationMenu();
  openWindowForLink = () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow({ deferNavigation: homeWindow.current().kind !== "computer" });
    void showHome();
  }; if (bubbleOpenWaiting && !desktopShutdownStarted) { bubbleOpenWaiting = false; revealForLink(); }
  app.on("activate", () => {
    if (desktopTray?.show()) return;
    if (appWindows().length === 0) openWindowForLink();
  });
}).finally(() => allWindowsClosedQuit.settleStartup());

const allWindowsClosedQuit = createAllWindowsClosedQuit({
  app,
  allWindows: () => appWindows(), stayOpen: () => hiddenStart || alwaysOnHome.on() || (restoreStarts.line() !== null && Boolean(desktopTray || linuxTray)), reopen: () => restoreStarts.line() !== null && !desktopTray && !linuxTray && Boolean(createWindow({ deferNavigation: true })), // mid-restore: kept open only where a tray shows it, else a window comes back during startup
});

// The embedded CUA daemon's async cleanup cannot run after the host exits, so the first quit waits for it (capped).
const CUA_STOP_TIMEOUT_MS = 2500;
let cuaCleanedUp = false;
let signalQuitRequested = false;

// Linux package managers and watchdogs stop apps with SIGTERM/SIGINT: the first becomes a normal quit,
// a second keeps Node's default force-quit (`once` listeners).
const requestSignalQuit = () => {
  if (signalQuitRequested) return;
  signalQuitRequested = true;
  app.quit();
};
process.once("SIGINT", requestSignalQuit);
process.once("SIGTERM", requestSignalQuit);

app.on("before-quit", (e) => {
  talk.close(); chatBubble.close(); browserPanes.closeAll();
  desktopShutdownStarted = true;
  startupScreen?.dispose();
  companyBackupSchedule?.close();
  orgLibrary?.close();
  managedDesktop?.close();
  accountRing.close(); cloudAccount?.close(); oneHome.close(); ownHome?.close(); twoPlaces?.close(); homeWindow.close(); placesTogether.close(); togetherBackground.close(); botLink?.close(); providerKeysSync?.close();
  companyBackupController?.abort();
  computerSharing?.close();
  cloudSync.close();
  lendingTray?.destroy();
  if (cuaCleanedUp) return;
  e.preventDefault();
  // Cancel a scheduled recovery before yielding.
  const stoppingServer = serverSupervisor.shutdown();
  syncCompanionKeepAwake(false, false);
  routineWake.stop();
  alwaysOnHome.stop();
  try {
    desktopCompanionRelay?.close?.();
  } catch {}
  if (nativeActions.appleSpeech || nativeActions.windowsSpeech) stopSpeech();
  const ownedHelperCleanup = Promise.race([
    Promise.all([
      stopCua().catch(() => {}),
      stopDesktopCompanion({ remember: false }).catch(() => {}),
    ]),
    new Promise((resolve) => setTimeout(resolve, CUA_STOP_TIMEOUT_MS).unref()),
  ]);
  const cleanup = Promise.all([
    ownedHelperCleanup,
    stoppingServer.then((stopped) => {
      if (!stopped) slog("server child did not stop before desktop exit; retaining the data-directory lease");
    }),
  ]);
  cleanup.then(() => {
    cuaCleanedUp = true;
    app.quit();
  });
});

function releaseDesktopDataDirLease() {
  if (!desktopDataDirLease) return;
  try {
    desktopDataDirLease.release();
    desktopDataDirLease = null;
  } catch (error) {
    // Never print the private child capability.
    slog(`data-directory lease release failed: ${error?.message ?? error}`);
  }
}

// before-quit is too early (this app defers it); will-quit is Electron's last boundary, and the process hook covers app.exit().
app.on("will-quit", releaseDesktopDataDirLease);
app.on("will-quit", () => { desktopTray?.destroy(); linuxTray?.destroy(); void tailnetShare.stop(); sshServers.stopAll(); });
process.once("exit", releaseDesktopDataDirLease);
