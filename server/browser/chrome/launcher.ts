// The Chrome agent-browser starts for the bots, prepared once per binary: found or downloaded, its identity read, and a
// launcher written that gives it that identity. The engine's own browser stays when nothing here applies, or with
// OMB_BROWSER_LEGACY_SHELL=1; once a machine's choice is made it is not switched while the server runs.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";

import { browserEngineStatus } from "../../browser-engine.ts";
import { attachesToChrome, ownsBrowserViewport, type BrowserLaunch } from "../../browser-runtime.ts";
import { DATA_DIR } from "../../config.ts";
import { augmentedPath } from "../../env-path.ts";
import type { BotBrowser } from "../config.ts";
import { calibrateIdentity, chromeFingerprint, loadOrCalibrateIdentity, type CalibratedIdentity } from "./calibrate.ts";
import { needsNoSandbox, type ChromeIdentity } from "./identity.ts";
import { installChromeForTesting, type ChromeForTestingPin, type DownloadProgress } from "./install.ts";
import { compareVersions, versionOf } from "./profile.ts";
import { browserNamedByOperator, chromeHost, installedBrave, installedGoogleChrome, installedMicrosoftEdge, resolveChromePlan, type ChromeEngine, type ChromeHost, type ChromePlan, type FoundChrome } from "./resolve.ts";
import { IdentitySidecars } from "./sidecar.ts";
import { browserLanguage, browserTimeZone, buildWindowsLauncher, checkWindowsLauncher, languageList, launcherFiles, launcherPath, primaryScreen, windowsLauncherFlagsPath, windowsLauncherPath, writeLauncher, type LauncherBox, type LauncherSettings, type Screen } from "./wrapper.ts";
import { BROWSER_CGROUP_ENV, browserCgroupDir } from "../memory-cgroup.ts";

type Ready = { kind: "ready"; chrome: FoundChrome; identity: ChromeIdentity; product: string; fingerprint: string; launcher?: LauncherSettings };
type State =
  | { kind: "idle" }
  | { kind: "preparing" }
  | { kind: "downloading"; pin: ChromeForTestingPin; progress: DownloadProgress }
  | Ready
  | { kind: "failed"; fingerprint: string | null; reason: string; cause: unknown };

type LaunchSpec = { command: string; env?: Record<string, string | undefined> };

const SOURCES: Record<FoundChrome["source"], string> = {
  installed: "installed",
  brave: "chosen in Settings or by OMB_BOT_BROWSER",
  downloaded: "downloaded",
  named: "named by OMB_CHROME_PATH or AGENT_BROWSER_EXECUTABLE_PATH",
  "agent-browser": "installed by agent-browser",
};

const megabytes = (bytes: number) => Math.round(bytes / 1_048_576);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A data dir on a volume mounted noexec cannot run the launcher; finding that out before the engine needs it keeps the
 * engine's own browser instead of a browser that never starts. A check that only ran out of time still ran: a noexec
 * volume refuses the launcher at once. That happens on a Cloud machine in its first seconds after a restart, starved of
 * CPU, and must not cost it this launcher until the next restart. */
export function runsLauncher(path: string, env: NodeJS.ProcessEnv, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(path, ["--version"], { env, timeout: timeoutMs, windowsHide: true }, (error) => {
      if (!error || error.killed) return resolve();
      reject(new Error(`the browser launcher does not run here: ${error.message}`));
    });
  });
}

export interface ChromeLauncherOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  /** Current application language, used after OMB_BROWSER_LANG and before the host locale. */
  language?: () => string | undefined;
  platform?: NodeJS.Platform;
  arch?: string;
  host?: ChromeHost;
  engine?: () => ChromeEngine | null;
  calibrate?: (executable: string, env: NodeJS.ProcessEnv) => Promise<ChromeIdentity>;
  install?: typeof installChromeForTesting;
  screen?: () => Promise<Screen>;
  checkLauncher?: (path: string, env: NodeJS.ProcessEnv) => Promise<void>;
  buildLauncher?: (path: string) => Promise<void>;
  sidecars?: IdentitySidecars;
  readyWaitMs?: number;
  log?: (line: string) => void;
  /** False for OpenMausBot's own driver, which needs the binary and its identity but no launcher for agent-browser. */
  wrapper?: boolean;
  /** Chrome's sandbox while its identity is read; by default off only where agent-browser turns it off. */
  sandbox?: boolean;
}

export class ChromeLauncher implements BrowserLaunch {
  private readonly windowless: string | null;
  private readonly packagedFlags?: string;
  private unbuildable = false;
  private given: string | null = null;
  private state: State = { kind: "idle" };
  private readonly pendingIdentities = new Map<string, Promise<CalibratedIdentity>>();
  private preparing: Promise<void> | null = null;
  private screen: Promise<Screen> | null = null;
  private readonly options: Required<Pick<ChromeLauncherOptions, "dataDir" | "env" | "platform" | "readyWaitMs">> & ChromeLauncherOptions;
  private readonly host: ChromeHost;
  private readonly sidecars: IdentitySidecars;
  private language: (() => string | undefined) | undefined;
  private box: (() => LauncherBox | null) | null = null;
  private browser: BotBrowser = "auto";
  /** The Brave bots use, settled when the browser is chosen: found again at each start, it could change under a session. */
  private brave: string | null = null;
  private choices = 0;

  constructor(options: ChromeLauncherOptions) {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    this.options = { ...options, env, platform, readyWaitMs: options.readyWaitMs ?? 45_000 };
    this.language = options.language;
    this.host = options.host ?? chromeHost({ dataDir: options.dataDir, env, platform, arch: options.arch });
    this.sidecars = options.sidecars ?? new IdentitySidecars();
    const resources = env.OMB_DESKTOP_PACKAGED === "1" ? env.OMB_RESOURCES_PATH : undefined;
    this.windowless = platform === "win32" && options.wrapper !== false ? windowsLauncherPath(resources || options.dataDir) : null;
    if (this.windowless && resources) {
      this.packagedFlags = windowsLauncherFlagsPath(options.dataDir);
      this.unbuildable = !existsSync(this.windowless);
    }
  }

  /** The executable agent-browser is given; the same path for every browser this data dir starts. */
  get path(): string {
    this.given ??= this.windowless && !this.unbuildable ? this.windowless : launcherPath(this.options.dataDir, this.options.platform);
    return this.given;
  }

  /** Every Chrome started from now on runs in the box this returns (a Team Cloud's); the launcher is written again. */
  boxWith(box: () => LauncherBox | null): void {
    this.box = box;
    if (this.state.kind === "ready" && this.state.launcher) {
      const launcher = { ...this.state.launcher, ...this.boxed() };
      writeLauncher(this.path, launcher, this.options.platform, this.packagedFlags);
      this.state = { ...this.state, launcher };
    }
  }

  private boxed(): { box?: LauncherBox } {
    const box = this.box?.() ?? null;
    return box ? { box } : {};
  }

  /** The browser started from now on; the caller closes those already running. */
  useBrowser(browser: BotBrowser): void {
    if (browser === this.browser && !this.braveMoved()) return;
    this.browser = browser;
    this.choices++;
    this.brave = browser === "brave" ? this.bravePath() : null;
    const reset = () => { this.state = { kind: "idle" }; };
    reset();
    // Both preparations write the one launcher file, so the new one waits for the one under way.
    if (this.preparing) this.preparing = this.preparing.then(() => { reset(); this.preparing = null; return this.prepare(); });
  }

  /** Brave was chosen, and since then installed, removed, or replaced after it failed to start. */
  braveMoved(): boolean {
    if (this.browser !== "brave") return false;
    const path = this.bravePath();
    return path !== this.brave || (path !== null && this.state.kind === "failed" && this.fingerprintAt(path) !== this.state.fingerprint);
  }

  bravePath(): string | null {
    return browserNamedByOperator(this.options.env) ? null : installedBrave(this.host);
  }

  /** Changes with each switch, and when Brave is given up. */
  choice(): string {
    return `${this.choices} ${this.startsBrave()}`;
  }

  /** Whether Brave can be chosen here; null where the environment decides the browser. */
  braveInstalled(): boolean | null {
    return browserNamedByOperator(this.options.env) ? null : this.bravePath() !== null;
  }

  /** False once Brave failed to start: agent-browser then runs its own browser, which must not get Brave's profile. */
  startsBrave(): boolean {
    return this.brave !== null && this.state.kind !== "failed";
  }

  plan(): ChromePlan {
    if (this.brave !== null) return { kind: "chrome", chrome: { path: this.brave, source: "brave" }, fallback: null };
    // Once a download has started, a browser agent-browser's PATH shows later must not switch a session's launcher.
    const downloading = this.state.kind === "preparing" || this.state.kind === "downloading";
    return resolveChromePlan(this.host, this.options.engine ? this.options.engine() : this.managedEngine(), { downloading });
  }

  /** agent-browser runs its own headless shell, which many sites refuse, only because no Google Chrome is installed here. */
  runsShellForWantOfChrome(): boolean {
    const plan = this.plan();
    if (plan.kind === "legacy") return plan.noChrome === true;
    // A download that failed, or a downloaded Chrome that then failed its checks, leaves the engine on its own shell; an installed Chrome it would use instead does not.
    const downloadFailed = plan.kind === "download" || (plan.kind === "chrome" && plan.chrome.source === "downloaded");
    return this.state.kind === "failed" && downloadFailed && installedGoogleChrome(this.host) === null;
  }

  /** Keep the shared agent-browser launcher and sidecar in the application's current language. */
  setLanguageProvider(language: (() => string | undefined) | undefined): void {
    this.language = language ?? this.options.language;
    this.followLanguage();
  }

  private resolvedLanguage(): string | undefined {
    return browserLanguage(this.options.env, this.language?.());
  }

  /** What agent-browser's environment gains: nothing while the engine keeps its own browser. */
  env(): Record<string, string> {
    if (this.state.kind === "failed" || this.plan().kind === "legacy") return {};
    void this.prepare();
    this.followTimeZone();
    this.followLanguage();
    return {
      AGENT_BROWSER_EXECUTABLE_PATH: this.path, AGENT_BROWSER_HIDE_SCROLLBARS: "0",
      ...(this.packagedFlags && this.path === this.windowless ? { OMB_CHROME_LAUNCHER_ARGS: this.packagedFlags } : {}),
    };
  }

  /** The owner's app can give a Cloud its time zone at any time (server/time-zone.ts): the next Chrome this starts tells
   * time in it too, rather than the zone the server had when the launcher was written. */
  private followTimeZone(): void {
    const state = this.state;
    if (state.kind !== "ready" || !state.launcher) return;
    const timeZone = browserTimeZone(this.options.env, this.options.platform);
    if (timeZone === state.launcher.timeZone) return;
    const launcher = { ...state.launcher, timeZone };
    try {
      writeLauncher(this.path, launcher, this.options.platform, this.packagedFlags);
      this.state = { ...state, launcher };
      this.log(`browser: the next browser started tells time in ${timeZone ?? "the system's zone"}`);
    } catch (error) {
      this.log(`browser: could not move the browser to ${timeZone ?? "the system's zone"} (${message(error)})`);
    }
  }

  private followLanguage(): void {
    const state = this.state;
    if (state.kind !== "ready" || !state.launcher) return;
    const language = this.resolvedLanguage();
    if (language === state.launcher.language) return;
    const launcher = { ...state.launcher, language };
    try {
      writeLauncher(this.path, launcher, this.options.platform, this.packagedFlags);
      this.state = { ...state, launcher };
      this.log(`browser: the next browser started uses ${language ?? "the system's language"}`);
    } catch (error) {
      this.log(`browser: could not change the browser language to ${language ?? "the system's language"} (${message(error)})`);
    }
  }

  start(): void {
    if (this.plan().kind !== "legacy") void this.prepare();
  }

  prepare(): Promise<void> {
    if (this.preparing) return this.preparing;
    if (this.state.kind === "failed" || (this.state.kind === "ready" && this.fresh(this.state))) return Promise.resolve();
    const plan = this.plan();
    if (plan.kind === "legacy") return Promise.resolve();
    const previous = this.state.kind === "ready" ? this.state : null;
    const attempted = plan.kind === "chrome" ? this.fingerprintAt(plan.chrome.path) : null;
    if (!previous) this.state = { kind: "preparing" };
    this.preparing = this.prepareFor(plan).then((ready) => {
      this.state = ready;
      this.followLanguage();
      this.log(`browser: ${this.describe()}`);
    }, (error: unknown) => {
      // A launcher that already works is kept as it is: switching browsers under a running session would lose its pages.
      this.state = previous ? { ...previous, fingerprint: this.fingerprintOr(previous) } : { kind: "failed", fingerprint: attempted, reason: message(error), cause: error };
      this.log(`browser: Chrome could not be prepared (${message(error)}); ${previous ? "keeping the browser already set up" : "bots keep the engine's own browser"}`);
    }).finally(() => { this.preparing = null; });
    return this.preparing;
  }

  async ready(spec: LaunchSpec): Promise<void> {
    if (!this.uses(spec)) {
      if (this.windowless && this.uses(spec, this.windowless)) throw new Error("Getting the browser ready. Try again in a moment.");
      return;
    }
    const done = await within(this.prepare().then(() => true), this.options.readyWaitMs);
    if (!done) {
      const state = this.state;
      throw new Error(state.kind === "downloading"
        ? `Getting the browser ready (${megabytes(state.progress.received)} of ${megabytes(state.progress.total)} MB). Try again in a minute.`
        : "Getting the browser ready. Try again in a moment.");
    }
    if (this.state.kind === "failed") throw new Error(`${this.brave === null ? "Chrome" : "Brave"} could not be started (${this.state.reason}). Try again: your next browser call uses the built-in browser.`);
    // A switch while this waited: the browser prepared now is not the one whose profile the call was given.
    const brave = this.state.kind === "ready" ? this.state.chrome.source === "brave" : null;
    const profile = spec.env?.AGENT_BROWSER_PROFILE;
    if (brave === null || !this.uses(spec) || this.launcherMissing(this.state) || (profile && profile.endsWith("-brave") !== brave)) throw new Error("Getting the browser ready. Try again in a moment.");
    this.followLanguage();
  }

  async started(session: string, spec: LaunchSpec): Promise<void> {
    if (this.state.kind !== "ready" || !this.uses(spec) || !ownsBrowserViewport(spec.env ?? {})) return;
    await this.sidecars.ensure(session, spec, { ...this.state.identity, acceptLanguage: languageList(this.resolvedLanguage()) });
  }

  stopped(session: string): void {
    this.sidecars.forget(session);
  }

  /** For the browser status, e.g. "Google Chrome 153 (installed)". */
  describe(): string {
    const state = this.state;
    if (state.kind === "ready") return `${product(state.chrome, state.identity)} ${state.identity.userAgentMetadata.fullVersion.split(".")[0]} (${SOURCES[state.chrome.source]})`;
    const plan = this.plan();
    if (plan.kind === "legacy") return `${this.engineBrowser()} (${plan.reason})`;
    if (state.kind === "failed") return `${this.engineBrowser()} (Chrome could not be started: ${state.reason})`;
    if (state.kind === "downloading") return `Chrome for Testing ${state.pin.version} (downloading: ${megabytes(state.progress.received)} of ${megabytes(state.progress.total)} MB)`;
    if (plan.kind === "download") return `Chrome for Testing ${plan.pin.version} (not downloaded yet)`;
    return `${product(plan.chrome)} (${SOURCES[plan.chrome.source]}; not started yet)`;
  }

  /** On macOS every Chrome this starts gets the person's own home, whatever HOME the server runs with (a test fixture's is
   * temporary): elsewhere a "keychain cannot be found" dialog would appear on their screen. */
  private chromeEnv(): NodeJS.ProcessEnv {
    return this.options.platform === "darwin" ? { ...this.options.env, HOME: userInfo().homedir } : this.options.env;
  }

  private uses(spec: LaunchSpec, path = this.path): boolean {
    return spec.env?.AGENT_BROWSER_EXECUTABLE_PATH === path && !attachesToChrome(spec.env);
  }

  private fresh(state: Ready): boolean {
    if (this.launcherMissing(state)) return false;
    try { return chromeFingerprint(state.chrome.path) === state.fingerprint; } catch { return false; }
  }

  private launcherMissing(state: State): boolean {
    return state.kind === "ready" && state.launcher !== undefined && !launcherFiles(this.path, this.options.platform, this.packagedFlags).every((file) => existsSync(file));
  }

  private fingerprintAt(path: string): string | null {
    try { return chromeFingerprint(path); } catch { return null; }
  }

  private fingerprintOr(state: Ready): string {
    try { return chromeFingerprint(state.chrome.path); } catch { return state.fingerprint; }
  }

  private async prepareFor(plan: Exclude<ChromePlan, { kind: "legacy" }>): Promise<Ready> {
    // A separate application keeps the Dock from activating the bot's profile when Chrome starts second.
    if (this.options.wrapper === false && plan.kind === "chrome" && plan.fallback?.platform === "mac-arm64") {
      try {
        return await this.prepareFor({ kind: "download", pin: plan.fallback });
      } catch (error) {
        this.log(`browser: separate Chrome for Testing unavailable (${message(error)}); using installed Chrome`);
        plan = { ...plan, fallback: null };
      }
    }
    let chrome = plan.kind === "download" ? await this.download(plan.pin) : plan.chrome;
    let identity: CalibratedIdentity;
    try {
      identity = await this.identityOf(chrome);
    } catch (error) {
      if (plan.kind !== "chrome" || plan.chrome.source !== "installed") throw error;
      if (plan.fallback) {
        this.log(`browser: Google Chrome at ${chrome.path} could not start headless (${message(error)}); using Chrome for Testing`);
        chrome = await this.download(plan.fallback);
        identity = await this.identityOf(chrome);
      } else if (this.options.platform === "win32") {
        const edge = installedMicrosoftEdge(this.host);
        if (!edge || edge.toLowerCase() === chrome.path.toLowerCase()) throw error;
        this.log(`browser: Google Chrome at ${chrome.path} could not start headless (${message(error)}); trying Microsoft Edge`);
        chrome = { path: edge, source: "installed" };
        identity = await this.identityOf(chrome);
      } else {
        throw error;
      }
    }
    const { env, platform } = this.options;
    let launcher: LauncherSettings | undefined;
    if (this.options.wrapper !== false) {
      this.screen ??= this.options.screen ? this.options.screen() : primaryScreen(platform, env);
      launcher = {
        chrome: chrome.path, userAgent: identity.userAgent, screen: await this.screen,
        language: this.resolvedLanguage(), timeZone: browserTimeZone(env, platform),
        ...(platform === "darwin" ? { home: userInfo().homedir } : {}),
        ...this.boxed(),
        ...(platform === "linux" && browserCgroupDir(env[BROWSER_CGROUP_ENV]) ? { memoryGroup: browserCgroupDir(env[BROWSER_CGROUP_ENV])! } : {}),
      };
      if (this.windowless && !this.unbuildable) {
        try {
          if (this.packagedFlags) await (this.options.checkLauncher ?? checkWindowsLauncher)(this.windowless, env);
          else if (!existsSync(this.windowless)) await (this.options.buildLauncher ?? buildWindowsLauncher)(this.windowless);
        } catch (error) {
          this.unbuildable = true;
          this.log(`browser: the windowless launcher is unavailable (${message(error)}); Chrome starts through cmd.exe`);
        }
        if (!existsSync(this.windowless)) this.unbuildable = true;
        if (this.unbuildable && this.given === this.windowless) this.given = null;
      }
      writeLauncher(this.path, launcher, platform, this.packagedFlags);
      if (platform !== "win32") await (this.options.checkLauncher ?? runsLauncher)(this.path, this.chromeEnv());
    }
    return { kind: "ready", chrome, identity: { userAgent: identity.userAgent, userAgentMetadata: identity.userAgentMetadata }, product: identity.product, fingerprint: chromeFingerprint(chrome.path), ...(launcher ? { launcher } : {}) };
  }

  private async download(pin: ChromeForTestingPin): Promise<FoundChrome> {
    this.state = { kind: "downloading", pin, progress: { received: 0, total: pin.bytes } };
    const path = await (this.options.install ?? installChromeForTesting)({
      dataDir: this.options.dataDir, pin,
      onProgress: (progress) => { if (this.state.kind === "downloading") this.state = { ...this.state, progress }; },
    });
    return { path, source: "downloaded" };
  }

  /** Read once per binary version and kept, since starting a browser to read it takes about a second. */
  private identityOf(chrome: FoundChrome): Promise<CalibratedIdentity> {
    const pending = this.pendingIdentities.get(chrome.path);
    if (pending) return pending;
    const read = this.readIdentity(chrome).finally(() => { this.pendingIdentities.delete(chrome.path); });
    this.pendingIdentities.set(chrome.path, read);
    return read;
  }

  private async readIdentity(chrome: FoundChrome): Promise<CalibratedIdentity> {
    const env = this.chromeEnv();
    const injected = this.options.calibrate;
    const calibrate = injected
      ? async (options: { executablePath: string }): Promise<CalibratedIdentity> => {
        const read = await injected(options.executablePath, env);
        return { ...read, product: `Chrome/${read.userAgentMetadata.fullVersion}`, fingerprint: chromeFingerprint(options.executablePath), calibratedAt: new Date().toISOString() };
      }
      : calibrateIdentity;
    const host = this.options.platform === "linux" && existsSync("/.dockerenv") ? "container" : "desktop";
    const options = { executablePath: chrome.path, host, env, sandbox: this.options.sandbox ?? !needsNoSandbox(env) } as const;
    return (await loadOrCalibrateIdentity(this.options.dataDir, options, calibrate)).identity;
  }

  /** The Chrome and its identity for OpenMausBot's own driver: found or downloaded once, and read once per version. */
  async binary(profileVersion?: string | null): Promise<{ path: string; identity: ChromeIdentity; product: string; source: FoundChrome["source"] }> {
    const plan = this.plan();
    if (plan.kind === "legacy") throw new Error(`no Chrome to run here (${plan.reason})`);
    const budget = this.options.readyWaitMs;
    const separate = this.options.wrapper === false && plan.kind === "chrome" && plan.fallback?.platform === "mac-arm64";
    const deadline = performance.now() + budget;
    if (separate && plan.fallback && profileVersion && compareVersions(plan.fallback.version, profileVersion) < 0) {
      return this.installedBinary(plan.chrome, deadline);
    }
    const done = await within(this.prepare().then(() => true), separate ? budget / 2 : budget);
    if (!done && separate) return this.installedBinary(plan.chrome, deadline);
    const state = this.state;
    if (!done) {
      throw new Error(state.kind === "downloading"
        ? `Getting the browser ready (${megabytes(state.progress.received)} of ${megabytes(state.progress.total)} MB). Try again in a minute.`
        : "Getting the browser ready. Try again in a moment.");
    }
    if (state.kind === "failed") throw new Error(`Chrome could not be started (${state.reason}).`, { cause: state.cause });
    if (state.kind !== "ready") throw new Error("Chrome is not ready yet. Try again in a moment.");
    if (profileVersion && state.chrome.source === "downloaded" && plan.kind === "chrome" && plan.fallback?.platform === "mac-arm64"
      && compareVersions(versionOf(state.product), profileVersion) < 0) {
      return this.installedBinary(plan.chrome, deadline);
    }
    return { path: state.chrome.path, identity: state.identity, product: state.product, source: state.chrome.source };
  }

  private async installedBinary(chrome: FoundChrome, deadline: number) {
    const identity = await within(this.identityOf(chrome), deadline - performance.now());
    if (!identity) throw new Error("Getting the browser ready. Try again in a moment.");
    return { path: chrome.path, identity: { userAgent: identity.userAgent, userAgentMetadata: identity.userAgentMetadata }, product: identity.product, source: chrome.source };
  }

  private managedEngine(): ChromeEngine | null {
    const status = browserEngineStatus({ dataDir: this.options.dataDir, env: this.options.env, platform: this.options.platform, arch: this.options.arch });
    return status.kind === "ready" ? { managed: status.managed } : null;
  }

  private engineBrowser(): string {
    const named = this.options.env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
    if (named) return named;
    return this.options.env.OMB_RESOURCES_PATH ? "the bundled Chromium headless shell" : "agent-browser's own browser";
  }

  private log(line: string): void {
    (this.options.log ?? console.log)(line);
  }
}

function product(chrome: FoundChrome, identity?: ChromeIdentity): string {
  if (chrome.source === "brave") return "Brave";
  if (identity?.userAgentMetadata.brands.some(({ brand }) => brand === "Google Chrome")) return "Google Chrome";
  if (identity?.userAgentMetadata.brands.some(({ brand }) => brand === "Microsoft Edge")) return "Microsoft Edge";
  if (chrome.source === "installed") return /msedge\.exe$/iu.test(chrome.path) ? "Microsoft Edge" : "Google Chrome";
  return chrome.source === "downloaded" || /for Testing|chrome-(?:linux|mac|win)/iu.test(chrome.path) ? "Chrome for Testing" : "Chromium";
}

// Linux discovery looks where agent-browser does: it is started with the augmented PATH.
export const chromeLauncher = new ChromeLauncher({ dataDir: DATA_DIR, host: chromeHost({ dataDir: DATA_DIR, enginePath: augmentedPath }) });

async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); timer.unref?.(); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
