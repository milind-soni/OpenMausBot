// macOS auto-update requires a signed app, so this runs only when packaged. electron-updater is vendored
// because the packaged app ships no node_modules.
import { app, clipboard, ipcMain, powerMonitor, powerSaveBlocker } from "electron";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  foreignPackageMessage,
  HAND_OFF_PACKAGE_TYPES,
  linuxPackageType,
  packageInstallCommand,
  packageManagerFor,
  stagedInstallFile,
} from "./package-install-command.mjs";
import { canInstallElevated, installPackageElevated } from "./elevated-install.mjs";
import { releaseSingleInstanceLock } from "./single-instance.mjs";
import { openBlankTerminal } from "./terminal-launch.mjs";
import { UPDATE_TEXT } from "./update-errors.mjs";
import { createUpdaterCoordinator } from "./updater-coordinator.mjs";
import { createQuietInstall, installFailed, launchAfter, LOOK_EVERY_MS, updateSeen } from "./update-when-quiet.mjs";
import { pageOf } from "./place-page.mjs";

export { quietSignals } from "./update-when-quiet-main.mjs";

const require = createRequire(import.meta.url);

let autoUpdater = null;
let win = null;
let state = { status: "idle" };
let updaterCoordinator = null;
let pageAllowed = () => false;
let quiet = null;
let launch = null;
let prefs = null;
let quitInstalls = false;
const stateListeners = new Set();
/** The person's switch in Settings → Updates. Off: nothing is checked, downloaded or installed until they ask. */
const automatic = () => prefs?.autoUpdates() !== false;
const whenAutomatic = (work) => () => { if (automatic()) void work(); };

// Squirrel.Mac stages a download only while this is on, so macOS keeps it; there, off means nothing downloads by itself.
function applyQuitInstall() {
  if (autoUpdater) autoUpdater.autoInstallOnAppQuit = quitInstalls && (process.platform === "darwin" || automatic());
}
/** Where these updaters install without asking anything: Squirrel.Mac, and the per-user NSIS installer run silently. */
const QUIET_PLATFORMS = new Set(["darwin", "win32"]);

/** Windows Modern Standby can take seconds to hand the LAN back; resume checks wait rather than failing at once. */
export const RESUME_UPDATE_CHECK_DELAY_MS = 10_000;
/** A download still running after this long lets the machine sleep again: a stalled transfer must not keep it awake. */
export const DOWNLOAD_WAKE_LOCK_MAX_MS = 60 * 60 * 1000;
let suspensionBlocker = null;
let suspensionTimer = null;
let suspensionDeadline = null;
/** The last error ended a running download (sleep, network loss), so resume retries it in the person's view. */
let downloadInterrupted = false;
let watchingPowerResume = false;
let releasingOnQuit = false;

function releaseSuspension() {
  clearTimeout(suspensionTimer);
  suspensionTimer = null;
  if (suspensionBlocker === null) return;
  const id = suspensionBlocker;
  suspensionBlocker = null;
  try { powerSaveBlocker.stop(id); } catch {
  }
}

function onBattery() {
  try { return powerMonitor.isOnBatteryPower() === true; } catch { return false; }
}

function holdDownloadSuspension(active) {
  if (!active) suspensionDeadline = null;
  else suspensionDeadline ??= Date.now() + DOWNLOAD_WAKE_LOCK_MAX_MS;
  const left = suspensionDeadline === null ? 0 : suspensionDeadline - Date.now();
  const want = active && left > 0 && !onBattery();
  if (want === (suspensionBlocker !== null)) return;
  if (!want) {
    releaseSuspension();
    return;
  }
  try {
    const id = powerSaveBlocker.start("prevent-app-suspension");
    if (typeof id === "number") suspensionBlocker = id;
  } catch {
  }
  if (suspensionBlocker === null) return;
  suspensionTimer = setTimeout(releaseSuspension, left);
  suspensionTimer.unref?.();
}

function watchPowerResume() {
  if (watchingPowerResume) return;
  watchingPowerResume = true;
  powerMonitor.on("resume", () => {
    // A download the sleep interrupted left a visible, retryable error: the manual flag lets that error be replaced.
    // With no download in flight a quiet check runs, so a LAN that is still waking shows no error bar.
    // Installing the finished update still waits for the person or a quiet moment.
    const timer = setTimeout(whenAutomatic(() => updaterCoordinator?.check(downloadInterrupted || state.status === "downloading")),
      RESUME_UPDATE_CHECK_DELAY_MS);
    timer.unref?.();
  });
  for (const event of ["on-ac", "on-battery"]) powerMonitor.on(event, () => holdDownloadSuspension(state.status === "downloading"));
}

function releaseOnQuit() {
  if (releasingOnQuit) return;
  releasingOnQuit = true;
  app.on("before-quit", () => holdDownloadSuspension(false));
}

function quietRecord() {
  const file = join(app.getPath("userData"), "update-when-quiet.json");
  return {
    read: () => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } },
    write: (value) => {
      try {
        writeFileSync(`${file}.tmp`, JSON.stringify(value ?? null), { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
      } catch {
      }
    },
  };
}

function launched() {
  launch ??= app.isPackaged && QUIET_PLATFORMS.has(process.platform)
    ? launchAfter(quietRecord(), { version: app.getVersion() })
    : { hidden: false, updated: null };
  return launch;
}

/** This launch is a quiet install's reopening while the window was closed: it stays closed. macOS activates the app it
 * reopens, so the app hands the focus back at once. */
export function reopenedOutOfSight() {
  const { hidden } = launched();
  if (hidden && process.platform === "darwin") app.hide();
  return hidden;
}

function view() {
  return {
    ...state,
    automatic: automatic(),
    ...(quiet && automatic() && state.status === "downloaded" ? { installsByItself: quiet.promises(state.version) } : {}),
    ...(launch?.updated ? { updated: launch.updated } : {}),
  };
}

function updaterLogger() {
  const directory = app.getPath("logs");
  const file = join(directory, "updater.log");
  const write = (level, values) => {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const message = values
        .map((value) => (value instanceof Error ? value.stack ?? value.message : String(value)))
        .join(" ");
      appendFileSync(file, `[${new Date().toISOString()}] [${level}] ${message}\n`, { mode: 0o600 });
    } catch {
    }
  };
  return Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (...values) => write(level, values)]));
}

// electron-updater would install a .deb through a polkit root prompt and `dpkg -i` (no dependency resolution) over the running app.
// A .deb is installed by elevated-install.mjs when a password prompt can be shown; every system package otherwise gets the hand-off below.
const HAND_OFF_TYPES = new Set(HAND_OFF_PACKAGE_TYPES);

// The command is never executed for the person, so nothing here becomes a process argument.
export function handOffDownloadedPackage(packageType) {
  return async (files) => {
    // Handing over a command this computer cannot run is worse than saying so: the person sees a terminal and a failure
    // with no cause. A .deb tree unpacked on Arch gets the AppImage instead (it replaces itself on Restart).
    const foreign = foreignPackageMessage(packageType);
    if (foreign) throw new Error(foreign);
    const target = stagedInstallFile(files);
    const command = packageInstallCommand(packageType, target);
    clipboard.writeText(command);
    return { command, terminalOpened: await openBlankTerminal() };
  };
}

export function installDownloadedPackage(files, { sha512 } = {}) {
  return installPackageElevated({ file: stagedInstallFile(files), sha512 });
}

// The install replaced the files under this process, so reopen at once; the lock goes first or the new copy exits (see main.mjs).
function relaunchAfterInstall() {
  releaseSingleInstanceLock(app);
  app.relaunch();
  app.quit();
}

function setState(patch) {
  const { messageCode: _stale, messageKey: _key, messageParams: _params, ...kept } = state;
  if (patch.status === "error") downloadInterrupted = state.status === "downloading" || downloadInterrupted;
  else if (patch.status) downloadInterrupted = false;
  state = { ...(Object.hasOwn(patch, "message") ? kept : state), ...patch };
  holdDownloadSuspension(state.status === "downloading");
  if (quiet && patch.status === "error") { installFailed(quietRecord()); quiet.failed(); }
  for (const listener of stateListeners) {
    try { listener(view()); } catch {}
  }
  try {
    const contents = pageOf(win);
    if (contents && pageAllowed({ sender: contents, senderFrame: contents.mainFrame })) contents.send("update:state", view());
  } catch {
  }
}

export function sendUpdaterState() {
  setState({});
}

/** How long a server's page's answer stands before it may ask again: one click never opens a second dialog. */
export const SERVER_PAGE_ASK_COOLDOWN_MS = 10_000;
let serverPageAsk = null;

async function askForServerPage(confirmRestart, server) {
  if (!updaterCoordinator) return "unavailable";
  if (state.status !== "downloaded") await updaterCoordinator.check(true);
  if (state.status === "downloaded") {
    if (!(await confirmRestart(state.version ?? "", server))) return "later";
    updaterCoordinator.install();
    return "installing";
  }
  if (state.status === "downloading" || state.status === "preparing" || state.status === "available") return "downloading";
  return state.status === "error" ? "failed" : "current";
}

/** What a server's page learns when it asks for this app's own update; never the updater's state. Asks at once share
 * one answer, and that answer stands for SERVER_PAGE_ASK_COOLDOWN_MS. `server`: the asking page's address, for the dialog. */
export function updateForServerPage(confirmRestart, server = "", now = Date.now) {
  if (serverPageAsk && (!serverPageAsk.done || now() - serverPageAsk.done < SERVER_PAGE_ASK_COOLDOWN_MS)) return serverPageAsk.answer;
  const ask = { done: 0, answer: null };
  ask.answer = askForServerPage(confirmRestart, server).finally(() => { ask.done = now(); });
  serverPageAsk = ask;
  return ask.answer;
}

/** `serverPage`: the address of the page this app's window shows when it may ask for this app's update
 * (`update:for-server-page`), a server from the Server menu newer than the app; null for any other sender. Nothing restarts
 * until `confirmRestart`, this app's own dialog naming that address, says so. */
export function registerUpdaterIpc({ pageAllowed: allowed, serverPage = () => null, confirmRestart = async () => false }) {
  pageAllowed = allowed;
  const guarded = (channel, handler) => (event) => {
    if (!pageAllowed(event)) throw new Error(`${channel} is only available in this app's window`);
    return handler();
  };
  ipcMain.handle("update:get-state", guarded("update:get-state", view));
  ipcMain.handle("update:check", guarded("update:check", () => updaterCoordinator?.check(true)));
  ipcMain.handle("update:install", guarded("update:install", () => updaterCoordinator?.install()));
  ipcMain.handle("update:set-automatic", (event, on) => guarded("update:set-automatic", () => {
    setAutomatic(on === true);
    return view();
  })(event));
  ipcMain.handle("update:for-server-page", (event) => {
    const server = serverPage(event);
    if (!server) throw new Error("update:for-server-page is only available to the page this app's window shows");
    return updateForServerPage(confirmRestart, server);
  });
  ipcMain.handle("update:seen", guarded("update:seen", () => {
    if (!launch?.updated) return;
    updateSeen(quietRecord());
    launch = { ...launch, updated: null };
    setState({});
  }));
}

/** This app's own update for Update all on Settings → Devices: its state as the window sees it, a check, the install
 * (a restart, or the hand-off to a terminal) and each new state. A build without the updater has no state. */
export function appUpdater() {
  return {
    state: () => (updaterCoordinator ? view() : null),
    check: () => updaterCoordinator?.check(true) ?? Promise.resolve(),
    install: (holdUntil) => updaterCoordinator?.install(holdUntil),
    onState: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
  };
}

/** How an update reaches this computer with nobody at it: installed at a quiet moment ("by-itself"), on the person's
 * Restart ("restart"), through their package manager ("package"), or not at all from this app ("none"). */
export function unattendedUpdates() {
  if (!updaterCoordinator) return "none";
  if (quiet && automatic()) return "by-itself";
  return state.installMode === "handoff" ? "package" : "restart";
}

// macOS keeps the process (and updater) alive after its window closes, so each new window is retargeted here.
export function attachUpdaterWindow(mainWindow) {
  win = mainWindow;
}

// electron-builder 26 writes app-update.yml for every installer target, never for a `--dir` build.
function releaseBuild() {
  return app.isPackaged && existsSync(join(process.resourcesPath, "app-update.yml"));
}

/** `signals` (quietSignals): what tells a quiet moment; without them a downloaded update installs only on Restart or quit.
 * `given`: desktop-prefs.mjs's record, which keeps the automatic-updates switch. */
export function startUpdater(signals = null, given = null) {
  prefs = given;
  if (!releaseBuild()) {
    updaterCoordinator = null;
    setState({ status: "idle" });
    return;
  }
  try {
    ({ autoUpdater } = require("./vendor/electron-updater.cjs"));
  } catch {
    updaterCoordinator = null;
    setState({ status: "error", message: UPDATE_TEXT.unavailable, messageCode: "unavailable" });
    return;
  }
  // The coordinator starts each download itself, so it owns macOS staging and quiet failures.
  autoUpdater.autoDownload = false;
  autoUpdater.logger = updaterLogger();

  // Broadcast the install flavour before the first check so the banner never offers a restart it cannot deliver.
  const packageType = linuxPackageType({ readMarker: (file) => (existsSync(file) ? readFileSync(file, "utf8") : null) });
  const handOff = HAND_OFF_TYPES.has(packageType);
  // On macOS this also starts Squirrel.Mac's native staging at once; a system package is never installed on quit.
  quitInstalls = !handOff;
  applyQuitInstall();
  // A password prompt only helps where its script's `apt-get` exists; elsewhere it fails as "polkit said no".
  const elevated = packageType === "deb" && packageManagerFor("deb") !== null && canInstallElevated();
  setState({ installMode: handOff && !elevated ? "handoff" : "restart" });
  updaterCoordinator = createUpdaterCoordinator(autoUpdater, setState, {
    handOffInstall: handOff ? handOffDownloadedPackage(packageType) : null,
    elevatedInstall: elevated ? installDownloadedPackage : null,
    relaunch: elevated ? relaunchAfterInstall : null,
    nativeStaging: process.platform === "darwin",
  });
  watchPowerResume();
  releaseOnQuit();
  if (signals && QUIET_PLATFORMS.has(process.platform)) {
    launched();
    quiet = createQuietInstall({ updater: updaterCoordinator, signals, record: quietRecord(), version: app.getVersion(),
      log: (line) => autoUpdater.logger?.info?.(line) });
    setInterval(whenAutomatic(() => quiet?.look()), LOOK_EVERY_MS).unref?.();
    signals.watch(whenAutomatic(() => quiet?.look()));
    setState({});
  }

  setTimeout(whenAutomatic(() => updaterCoordinator?.check()), 15_000).unref?.();
  setInterval(whenAutomatic(() => updaterCoordinator?.check()), 60 * 60 * 1000).unref?.();
}

function setAutomatic(on) {
  prefs?.setAutoUpdates(on);
  applyQuitInstall();
  setState({});
  if (on) void updaterCoordinator?.check();
}
