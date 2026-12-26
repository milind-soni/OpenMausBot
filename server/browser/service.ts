// The bots' browsers on the CDP driver: one Chrome per profile, started on a bot's first call and closed when idle,
// tools and people's viewers on top. A person holding the browser holds all of it; one bot call runs at a time.
//
// The tab lifecycle, popups, downloads and the per-server limits follow pingdotgg/t3code@00cdceb1
// apps/server/src/preview/ServerBrowser.ts (dropTab, adoptPopup, saveDownload, closeIdleAgentTabs), MIT License,
// Copyright (c) 2026 T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified: a Chrome per profile behind the
// CDP driver instead of Playwright contexts, and OpenMausBot's idle close, caps and person/bot control rules.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { scrubHeldSecrets } from "../../shared/redact.ts";
import { BrowserLanes } from "../browser-lane.ts";
import { BROWSER_CALL_DEFAULTS, type BrowserTiming } from "../browser-runtime.ts";
import { SecretHolds, type SecretHold } from "../browser-secret-hold.ts";
import { scrubBrowserResult } from "../browser-tool-shape.ts";
import type { LoginBrowserInput } from "../login-fill.ts";
import type { Backend, OpenedBrowser } from "./backends.ts";
import type { CdpBrowser } from "./cdp/browser.ts";
import type { Download } from "./cdp/downloads.ts";
import { isUnanswered } from "./cdp/errors.ts";
import type { CdpPage } from "./cdp/page.ts";
import { remountCookies, snapshotCookies } from "./chrome/cookie-jar.ts";
import { browserRoot, profileDir, profileHash, profileKind, removeProfile, workspaceId } from "./chrome/profile.ts";
import { BROWSER_CONTROL_REFUSAL, ProfileControl, type TakeResult } from "./control.ts";
import { executeTool, personUrl, readsDuringHold, toolFailure, type ToolContext } from "./dispatch.ts";
import type { DesktopTarget } from "./desktop/views.ts";
import { PERSON_HOLDS_TAB } from "./pane/endpoint.ts";
import { fillDisplay, resizeDisplay } from "./desktop/window.ts";
import { type ExtensionsOptions, installedExtensions, pinExtension } from "./extensions.ts";
import { HealthShown, pageHealthLine } from "./health.ts";
import type { HoldLimits } from "./hold.ts";
import { loginFrames } from "./login-frames.ts";
import { errorResult, shapeResult, textResult, withParts, type ToolResult } from "./shape.ts";
import { TabRegistry, type Tab } from "./tabs.ts";
import { parseToolCall, RESTART_TOOL, TOOL_LIST } from "./tools.ts";
import { ViewerHub, type Viewer, type ViewerOptions, type ViewerOutput } from "./viewers/core.ts";

/** One profile's browser as the server names it: the session (bot-<id>, a profile's partition, guest-…) and its key. */
export interface BrowserTarget {
  session: string;
  key: string;
}

export const LANE_BUSY = "Your previous browser call is still running; wait for it to finish, then call again.";
export const BROWSER_STUCK = `The browser engine is stuck. Press Restart in the Browser panel, or call ${RESTART_TOOL}, before using browser tools again.`;
const RESTART_COST = "a restart closes every tab and loses page state such as form input";
const PROBE_MS = 5_000;
const CAPACITY_WAIT_MS = 30_000;
/** How long a started Chrome's first tab may take to run: as long as Chrome itself gets to answer on its DevTools pipe
 * (chrome/launch.ts). On a busy or CPU-capped computer the first tab can take longer than 15 s, and refusing it then only
 * made the bot start Chrome again from nothing. */
const FIRST_TAB_MS = 60_000;
/** What a bot's call keeps back from its budget while the browser starts: the call answers "still starting" by then, so
 * it never ends as a lost call, and the start carries on for its next call. */
const STARTING_MARGIN_MS = 15_000;
export const BROWSER_STARTING = "The browser is still starting (this computer is busy), so this call did not run. Call again in a moment: the next call uses the same browser once it is up.";
const SERVER_TAB_LIMIT = 32;
const PROFILE_TAB_LIMIT = 8;
const MAX_PROFILE_SCREENSHOTS = 50;
const MAX_CLOSED_TEMP_PROFILES = 32;

export interface BrowserServiceOptions {
  dataDir: string;
  backend(key: string): Backend;
  /** Browsers running at once on this server. */
  maxRunning: number;
  idleMs(): number;
  /** A running turn holds this session between browser calls too. */
  held?(session: string): boolean;
  scrub?: (text: string, botId?: string) => string;
  /** What the egress gate of this profile's browser refused since it was last asked, as one line. */
  egressNotice?: (key: string) => string | null;
  /** Releases the loopback egress gate opened for this profile once its browser is no longer running. */
  releaseEgress?: (key: string, options?: { forget?: boolean }) => Promise<void> | void;
  onTiming?: (timing: BrowserTiming) => void;
  callBudgetMs?: number;
  laneWaitMs?: number;
  takeoverMs?: number;
  capacityWaitMs?: number;
  /** How long a person's hold lasts without a hand-back; the standard limits when unset. */
  holdLimits?: HoldLimits;
  log?: (line: string) => void;
}

interface Running {
  readonly opened: OpenedBrowser;
  readonly browser: CdpBrowser;
  readonly offs: Array<() => void>;
  closing: boolean;
  /** The person resized the browser's display away from its usual size. */
  resized?: boolean;
}

type Reopened = { kind: "idle" | "restart" | "crash"; pages: string[] } | null;

export class ProfileState {
  readonly key: string;
  readonly session: string;
  readonly tabs = new TabRegistry();
  readonly control: ProfileControl<Tab>;
  readonly hub: ViewerHub;
  readonly downloadDir: string;
  readonly shown = new WeakMap<Tab, HealthShown>();
  run: Running | null = null;
  starting: Promise<Running> | null = null;
  /** The Chrome the pending start is opening; a stop waits for it. */
  opening: Promise<Running> | null = null;
  stopping: Promise<void> | null = null;
  /** Bumped by every stop: a start begun before it closes what it opened. */
  epoch = 0;
  lastUsed = Date.now();
  calls = 0;
  reopened: Reopened = null;
  /** The next start opens one blank tab rather than the last session's. */
  fresh = false;

  constructor(target: BrowserTarget, dataDir: string, hub: (profile: ProfileState) => ViewerHub, takeoverMs: number) {
    this.key = target.key;
    this.session = target.session;
    this.control = new ProfileControl<Tab>(() => this.tabs.list(), { takeoverMs });
    this.downloadDir = join(browserRoot(dataDir), "downloads", profileHash(workspaceId(dataDir), target.key));
    this.hub = hub(this);
  }

  get temporary(): boolean {
    return profileKind(this.key) === "temp";
  }

  active(): Tab | null {
    const page = this.run?.browser.activePage;
    return (page && this.tabs.byPage(page)) ?? this.tabs.list().at(-1) ?? null;
  }
}

/** OMB reads and pins extensions only in profiles it keeps; My Chrome and CDP profiles are not ours to read. */
const ownExtensions = (key: string) => !["mychrome", "cdp"].includes(profileKind(key));

function toolNameOf(params: unknown): string | undefined {
  const name = (params as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : undefined;
}

function lostCallResult(call: string): ToolResult {
  return errorResult(`The browser did not answer this ${call} call. It may still be running, or it may already have taken effect. Do not repeat it yet: your next browser call first waits for the browser, then tells you where the page is. Call ${RESTART_TOOL} only if the browser stays busy, because ${RESTART_COST}.`);
}

function stillBusyResult(call: string): ToolResult {
  return errorResult(`The browser is still busy with an earlier ${call} call that did not answer. This call did not run. Try again in a moment. If the browser stays busy, call ${RESTART_TOOL}; ${RESTART_COST}.`);
}

function recoveredResult(call: string, url: string): ToolResult {
  return textResult(`The browser answers again: the earlier ${call} call that did not answer has ended, and it may have taken effect. This call did not run. The current page is ${url || "unknown"}. Check the page before you repeat the earlier action, then call again what you need.`);
}

function reopenedNote(reopened: NonNullable<Reopened>, temporary: boolean): string {
  const pages = reopened.pages.length ? ` It reopened your pages: ${reopened.pages.join(", ")}.` : "";
  const refs = " Refs from before are gone: take a snapshot before acting on refs.";
  if (reopened.kind === "restart") return `The browser was restarted; this call ran in the fresh browser, on one blank tab.${refs} Check whether an interrupted action already happened before repeating it.`;
  if (reopened.kind === "crash") return `Your browser stopped unexpectedly, and this call started it again.${pages}${refs}`;
  return `Your browser sat unused and was closed; this call opened it again.${temporary ? " It is a temporary browser, so its sign-ins are gone too." : pages}${refs}`;
}

/** How long after a person's last input in the panel the cookie jar is saved. */
const PERSON_COOKIE_SETTLE_MS = 5_000;

export class BrowserService {
  readonly #options: Required<Pick<BrowserServiceOptions, "callBudgetMs" | "laneWaitMs" | "takeoverMs" | "capacityWaitMs">> & BrowserServiceOptions;
  readonly #profiles = new Map<string, ProfileState>();
  /** The profile each session drives now: it moves to another when a different browser is chosen. */
  readonly #sessionKeys = new Map<string, string>();
  readonly #lanes = new BrowserLanes();
  readonly #holds = new SecretHolds((session, clear) => {
    const profile = this.#bySession(session);
    if (!profile) return Promise.resolve(false);
    return this.#lanes.run(profile.key, () => profile.control.agent(null, clear), this.#options.laneWaitMs).then((ran) => ran !== null);
  });
  readonly #scrub: (text: string, botId?: string) => string;
  readonly #lastCookieSnapshot = new Map<string, number>();

  constructor(options: BrowserServiceOptions) {
    this.#options = { callBudgetMs: BROWSER_CALL_DEFAULTS.callBudgetMs, laneWaitMs: BROWSER_CALL_DEFAULTS.laneWaitMs, takeoverMs: 15_000, capacityWaitMs: CAPACITY_WAIT_MS, ...options };
    this.#scrub = options.scrub ?? scrubHeldSecrets;
  }

  profile(target: BrowserTarget): ProfileState {
    this.#sessionKeys.set(target.session, target.key);
    let profile = this.#profiles.get(target.key);
    if (!profile) {
      profile = new ProfileState(target, this.#options.dataDir, (state) => new ViewerHub(this.#hubHost(state)), this.#options.takeoverMs);
      this.#profiles.set(target.key, profile);
    }
    return profile;
  }

  #bySession(session: string): ProfileState | undefined {
    return this.#profiles.get(this.#sessionKeys.get(session) ?? "");
  }

  /** Several sessions can share one profile. */
  #forgetSessions(key: string): void {
    for (const [session, owner] of this.#sessionKeys) if (owner === key) this.#sessionKeys.delete(session);
  }

  profiles(): ProfileState[] {
    return [...this.#profiles.values()];
  }

  // Browsers.

  /** The profile's running browser, started if it is not. */
  running(profile: ProfileState): Promise<Running> {
    if (profile.run && !profile.run.closing && profile.run.browser.connected) return Promise.resolve(profile.run);
    if (profile.starting) return profile.starting;
    const epoch = profile.epoch;
    const starting = (async () => {
      for (let stopping = profile.stopping; stopping; stopping = profile.stopping) await stopping;
      return this.#start(profile, epoch);
    })().finally(() => { if (profile.starting === starting) profile.starting = null; });
    profile.starting = starting;
    return starting;
  }

  async #start(profile: ProfileState, epoch: number): Promise<Running> {
    await this.#capacity(profile, epoch);
    this.#stillWanted(profile, epoch);
    const opening = this.#open(profile, epoch);
    profile.opening = opening;
    try {
      return await opening;
    } finally {
      if (profile.opening === opening) profile.opening = null;
    }
  }

  #stillWanted(profile: ProfileState, epoch: number): void {
    if (profile.epoch !== epoch || this.#profiles.get(profile.key) !== profile) throw new Error("The browser was closed while it was starting.");
  }

  async #open(profile: ProfileState, epoch: number): Promise<Running> {
    const fresh = profile.fresh;
    rmSync(profile.downloadDir, { recursive: true, force: true });
    mkdirSync(profile.downloadDir, { recursive: true, mode: 0o700 });
    const backend = this.#options.backend(profile.key);
    let opened: OpenedBrowser;
    try {
      opened = await backend.open({ key: profile.key, mode: "headless", fresh, viewport: profile.hub.viewport(), downloadDir: profile.downloadDir });
    } catch (error) {
      await Promise.resolve(this.#options.releaseEgress?.(profile.key, { forget: profile.temporary })).catch(() => undefined);
      throw error;
    }
    const run: Running = { opened, browser: opened.browser, offs: [], closing: false };
    const browser = opened.browser;
    const adopt = (page: CdpPage, origin: Tab["origin"]) => {
      if (page.closed || run.closing) return;
      const opener = page.openerId ? profile.tabs.list().find((tab) => tab.page.targetId === page.openerId) : undefined;
      const known = profile.tabs.byPage(page);
      const tab = known ?? profile.tabs.add(page, opener ? "page" : origin, opener?.id ?? null);
      if (known) return;
      profile.control.adopt(tab);
      page.auth.answerable = () => profile.hub.answersAuth();
      run.offs.push(page.auth.onChange(() => profile.hub.offerAuthPrompt()));
      run.offs.push(page.dialogs.onOpen(() => profile.hub.broadcastControl()), page.dialogs.onClose(() => profile.hub.broadcastControl()));
      run.offs.push(page.frames.onChange((change) => { if (change.frameId === page.frames.mainFrameId) profile.hub.urlChanged(tab); }));
      run.offs.push(page.session.on("Page.navigatedWithinDocument", (params) => { if (params.frameId === page.frames.mainFrameId) profile.hub.urlChanged(tab); }));
      run.offs.push(page.session.on("Page.loadEventFired", () => {
        if (profile.hub.size) void browser.refreshTargets().then(() => profile.hub.titlesChanged(), () => undefined);
      }));
      run.offs.push(page.session.on("Page.frameStartedLoading", (params) => { if (params.frameId === page.frames.mainFrameId) profile.hub.loading(tab, true); }));
      run.offs.push(page.session.on("Page.frameStoppedLoading", (params) => { if (params.frameId === page.frames.mainFrameId) profile.hub.loading(tab, false); }));
      run.offs.push(page.fileChoosers.onChange(() => void profile.hub.offerFileChooser()));
      if (opener && profile.control.owner !== null) {
        profile.hub.popup(tab);
        void browser.bringToFront(page).then(() => profile.hub.tabsChanged(), () => undefined);
      }
      profile.hub.tabsChanged();
    };
    run.offs.push(browser.onPage((page) => adopt(page, "agent")));
    run.offs.push(browser.onPageClosed((page) => {
      this.#holds.drop(profile.session, page.targetId);
      if (profile.tabs.remove(page.targetId)) profile.hub.tabsChanged();
    }));
    if (browser.downloads) run.offs.push(browser.downloads.onChange((download) => profile.hub.downloaded(download)));
    if (opened.onPersonInput) {
      // A sign-in the person types in the panel reaches the cookie jar only through a later bot call or a clean close, and
      // Chrome dying first loses it. Save shortly after their input settles, when the login has set its cookies.
      let settle: ReturnType<typeof setTimeout> | undefined;
      run.offs.push(() => clearTimeout(settle));
      run.offs.push(opened.onPersonInput(() => {
        profile.lastUsed = Date.now();
        if (profile.temporary || this.#options.backend(profile.key).kind !== "local") return;
        clearTimeout(settle);
        settle = setTimeout(() => {
          if (run.closing || profile.stopping || profile.run !== run || !run.browser.connected) return;
          this.#lastCookieSnapshot.set(profile.key, Date.now());
          void snapshotCookies(run.browser, this.#options.dataDir, profile.key, undefined, () => !run.closing && !profile.stopping && this.#profiles.get(profile.key) === profile).catch(() => undefined);
        }, PERSON_COOKIE_SETTLE_MS);
        settle.unref?.();
      }));
    }
    // A display the person resized goes back to its usual size when they hand the browser back, as the page does.
    const display = opened.display;
    if (display) run.offs.push(profile.control.onChange(() => {
      if (profile.control.owner !== null || !run.resized || run.closing) return;
      run.resized = false;
      void resizeDisplay(display.socket, display.size).then(() => fillDisplay(browser, display.size)).catch(() => undefined);
    }));
    try {
      this.#stillWanted(profile, epoch);
      if (!profile.temporary && backend.kind === "local") {
        await remountCookies(browser, this.#options.dataDir, profile.key).catch(() => 0);
        this.#lastCookieSnapshot.set(profile.key, Date.now());
        this.#stillWanted(profile, epoch);
      }
      // A Chrome that dies before any tab runs says so at once, not when the wait ends.
      const firstTab = browser.waitForPage(() => true, FIRST_TAB_MS);
      const died = opened.exited.then(() => { throw new Error("Chrome closed before its first tab opened."); });
      firstTab.catch(() => undefined);
      died.catch(() => undefined);
      await Promise.race([firstTab, died]);
      for (const page of browser.pages()) await page.ready.then(() => adopt(page, "restored"), () => undefined);
      if (fresh) await this.#onlyBlankTab(profile, browser);
      // Chrome gives a new window's keyboard to its address bar, and the bot's DevTools Protocol work never moves it: on a
      // display a person's keys went there, and Google Chrome opened its suggestions over the page. The page takes it.
      const front = browser.activePage ?? browser.pages()[0];
      if (display && front) await front.session.send("Page.bringToFront").catch(() => undefined);
      this.#stillWanted(profile, epoch);
    } catch (error) {
      run.closing = true;
      for (const off of run.offs) off();
      await opened.close().catch(() => undefined);
      await Promise.resolve(this.#options.releaseEgress?.(profile.key, { forget: profile.temporary })).catch(() => undefined);
      throw error;
    }
    profile.fresh = false;
    profile.run = run;
    profile.lastUsed = Date.now();
    void opened.exited.then(() => this.#exited(profile, run));
    if (profile.reopened?.kind === "idle" || profile.reopened?.kind === "crash") {
      profile.reopened = { ...profile.reopened, pages: profile.tabs.list().filter((tab) => tab.page.url() !== "about:blank").map((tab) => `${tab.id} ${tab.page.url()}`) };
    }
    profile.hub.started();
    return run;
  }

  async #onlyBlankTab(profile: ProfileState, browser: CdpBrowser): Promise<void> {
    const tabs = profile.tabs.list();
    const keep = tabs.find((tab) => tab.page.url() === "about:blank") ?? tabs[0];
    for (const tab of tabs) if (tab !== keep) await browser.closePage(tab.page).catch(() => undefined);
    if (keep && keep.page.url() !== "about:blank") await keep.page.navigate("about:blank").catch(() => undefined);
  }

  /** Chrome went away while nobody was closing it: a crash, or it was killed. */
  #exited(profile: ProfileState, run: Running): void {
    if (profile.run !== run) return;
    for (const off of run.offs) off();
    profile.run = null;
    this.#holds.drop(profile.session);
    profile.tabs.clear();
    this.#lastCookieSnapshot.delete(profile.key);
    if (run.closing) return;
    void Promise.resolve(this.#options.releaseEgress?.(profile.key, { forget: profile.temporary })).catch(() => undefined);
    try {
      rmSync(profile.downloadDir, { recursive: true, force: true });
    } catch (error) {
      this.#options.log?.(`browser ${profile.key}: could not remove downloads: ${error}`);
    }
    profile.reopened = { kind: "crash", pages: [] };
    profile.control.settle();
    // A hold of a browser that is gone ends with it: the bot is not left paused for nobody, and the person's views show
    // the browser free when it starts again.
    if (profile.control.owner !== null) void profile.hub.handBack();
    this.#options.log?.(`browser ${profile.key}: Chrome exited unexpectedly; the next call starts it again`);
    profile.hub.stopped("crashed");
  }

  /** Graceful: Chrome's own quit, so its next start reopens the tabs and keeps session cookies. */
  async #stop(profile: ProfileState, reopened: Reopened, { erase = false }: { erase?: boolean } = {}): Promise<void> {
    if (profile.stopping && !erase) return profile.stopping;
    profile.epoch++;
    if (profile.stopping) return this.#barrier(profile, profile.stopping.then(() => this.#erase(profile)));
    const run = profile.run;
    const opening = profile.opening;
    return this.#barrier(profile, (async () => {
      profile.control.closing = true;
      profile.control.changed();
      try {
        if (run) {
          run.closing = true;
          for (const off of run.offs) off();
          if (!erase && !profile.temporary && run.browser.connected && this.#options.backend(profile.key).kind === "local") {
            await snapshotCookies(run.browser, this.#options.dataDir, profile.key, undefined, () => this.#profiles.get(profile.key) === profile).catch(() => undefined);
          }
          this.#lastCookieSnapshot.delete(profile.key);
          profile.hub.stopped(reopened?.kind === "idle" ? "asleep" : "closed");
          await run.opened.close().catch(() => undefined);
        }
        await opening?.catch(() => undefined);
      } finally {
        if (profile.run === run) {
          this.#holds.drop(profile.session);
          profile.run = null;
        }
        profile.tabs.clear();
        if (reopened) profile.reopened = reopened;
        if (run || opening || erase) {
          await Promise.resolve(this.#options.releaseEgress?.(profile.key, { forget: erase || profile.temporary })).catch(() => undefined);
        }
        try {
          if (erase || (profile.temporary && !reopened)) this.#erase(profile);
          else if (profile.temporary) {
            this.#eraseFiles(profile.key);
            this.#pruneClosedTempProfiles();
          } else rmSync(profile.downloadDir, { recursive: true, force: true });
        } finally {
          profile.control.closing = false;
          profile.control.settle();
        }
      }
    })());
  }

  #barrier(profile: ProfileState, work: Promise<void>): Promise<void> {
    const stopping = work.finally(() => { if (profile.stopping === stopping) profile.stopping = null; });
    profile.stopping = stopping;
    return stopping;
  }

  #erase(profile: ProfileState): void {
    if (this.#profiles.get(profile.key) !== profile) return;
    this.#eraseFiles(profile.key);
    this.#profiles.delete(profile.key);
    this.#forgetSessions(profile.key);
  }

  #eraseFiles(key: string): void {
    const root = browserRoot(this.#options.dataDir);
    const hash = profileHash(workspaceId(this.#options.dataDir), key);
    removeProfile(profileDir(this.#options.dataDir, key));
    for (const folder of ["downloads", "screenshots"]) rmSync(join(root, folder, hash), { recursive: true, force: true });
  }

  #pruneClosedTempProfiles(): void {
    const idleTemps = [...this.#profiles.values()].filter((p) => p.temporary && !p.run && !p.starting && !p.stopping && p.hub.size === 0);
    if (idleTemps.length <= MAX_CLOSED_TEMP_PROFILES) return;
    idleTemps.sort((a, b) => a.lastUsed - b.lastUsed);
    for (const stale of idleTemps.slice(0, idleTemps.length - MAX_CLOSED_TEMP_PROFILES)) {
      this.#profiles.delete(stale.key);
      this.#forgetSessions(stale.key);
    }
  }

  #unused(profile: ProfileState, idleMs: number): boolean {
    return profile.run !== null && !profile.starting && !profile.stopping && profile.calls === 0
      && profile.control.owner === null && profile.control.agents === 0 && !this.#lanes.held(profile.key)
      && !this.#options.held?.(profile.session) && Date.now() - profile.lastUsed >= idleMs;
  }

  /** The least recently used unwatched idle browser makes room; with none, the call waits, then is told why it cannot start. */
  async #capacity(profile: ProfileState, epoch: number): Promise<void> {
    const until = Date.now() + this.#options.capacityWaitMs;
    for (;;) {
      this.#stillWanted(profile, epoch);
      const others = this.profiles().filter((other) => other !== profile && (other.run || other.starting));
      if (others.length < this.#options.maxRunning) return;
      const candidate = others.filter((other) => other.hub.size === 0 && this.#unused(other, 0)).sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (candidate) {
        await this.#stop(candidate, { kind: "idle", pages: [] });
        continue;
      }
      if (Date.now() >= until) throw new Error(`${others.length} browsers are already open on this computer, the most it runs at once. Wait for another bot to finish with its browser, then try again.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** The profile whose browser a session has open, unless it is closing. */
  openKey(session: string): string | null {
    const profile = this.#bySession(session);
    return profile && (profile.run || profile.starting) && !profile.stopping ? profile.key : null;
  }

  runs(session: string): boolean {
    const profile = this.#bySession(session);
    return Boolean(profile && (profile.run || profile.starting));
  }

  /** Closes a session's browser now unless a call, an agent or a person is using it. */
  async closeUnused(session: string): Promise<boolean> {
    const profile = this.#bySession(session);
    if (!profile || !this.#unused(profile, 0)) return false;
    await this.#stop(profile, { kind: "idle", pages: [] });
    return true;
  }

  /** Every running browser no one has used for `idleMs` closes, watched or not; its bot hears why on its next call. */
  async closeIdle(idleMs = this.#options.idleMs()): Promise<string[]> {
    const closed: string[] = [];
    for (const profile of this.profiles()) {
      if (!(idleMs > 0) || !this.#unused(profile, idleMs)) continue;
      await this.#stop(profile, { kind: "idle", pages: [] });
      closed.push(profile.key);
    }
    return closed;
  }

  /** Closes a profile's browser; a temporary one is erased with it. */
  async close(session: string): Promise<void> {
    const profile = this.#bySession(session);
    this.#holds.drop(session);
    if (profile) await this.#stop(profile, null);
  }

  /** Stops the browser and deletes everything it kept: sign-ins, history, downloads. */
  async erase(key: string): Promise<void> {
    const profile = this.#profiles.get(key);
    if (profile) {
      await this.#stop(profile, null, { erase: true });
      this.#holds.drop(profile.session);
    } else {
      this.#eraseFiles(key);
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.profiles().map((profile) => this.#stop(profile, null)));
  }

  // Bot calls.

  async agentRpc(target: BrowserTarget, method: "tools/list" | "tools/call", params: unknown, beforeDispatch?: () => void, botId?: string): Promise<unknown> {
    if (method === "tools/list") return { tools: TOOL_LIST.map((tool) => ({ ...tool })) };
    if (method !== "tools/call") throw new Error("Unsupported browser method.");
    const profile = this.profile(target);
    for (let stopping = profile.stopping; stopping; stopping = profile.stopping) await stopping;
    profile.calls++;
    const name = toolNameOf(params) ?? "browser";
    const deadline = Date.now() + this.#options.callBudgetMs;
    const started = performance.now();
    let result: ToolResult | null;
    try {
      const work = () => this.#call(profile, params, deadline, beforeDispatch, botId);
      const call = name === RESTART_TOOL || profile.control.uncertain ? work() : this.#lanes.run(profile.key, work, this.#options.laneWaitMs);
      result = await this.#withinBudget(profile, name, call, deadline);
    } finally {
      profile.calls--;
      profile.lastUsed = Date.now();
    }
    const final = result ?? errorResult(LANE_BUSY);
    this.#options.onTiming?.({ session: profile.session, tool: name, outcome: final.isError ? "error" : "ok", totalMs: performance.now() - started, inFlight: profile.control.agents, chars: final.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0) });
    const scrub = (text: string) => this.#scrub(text, botId);
    if (profile.reopened && profile.run) {
      const note = reopenedNote(profile.reopened, profile.temporary);
      profile.reopened = null;
      return scrubBrowserResult({ ...final, content: [{ type: "text", text: note }, ...final.content] }, scrub);
    }
    return scrubBrowserResult(final, scrub);
  }

  /** Work that outlasts the budget goes on, so its outcome is unknown: the call counts as lost until a probe answers. */
  async #withinBudget(profile: ProfileState, call: string, work: Promise<ToolResult | null>, deadline: number): Promise<ToolResult | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), Math.max(0, deadline - Date.now())); timer.unref?.(); });
    let outcome: ToolResult | null | "late";
    try { outcome = await Promise.race([work, late]); } finally { clearTimeout(timer); }
    if (outcome !== "late") return outcome;
    work.catch(() => undefined);
    profile.control.latch(call);
    return profile.control.lostCall === null ? errorResult(BROWSER_STUCK) : lostCallResult(call);
  }

  async #call(profile: ProfileState, params: unknown, deadline: number, beforeDispatch?: () => void, botId?: string): Promise<ToolResult> {
    const name = toolNameOf(params);
    const control = profile.control;
    if (name === RESTART_TOOL) {
      beforeDispatch?.();
      await this.#agentRestart(profile);
      return textResult("Browser restarted. Open pages were closed back to one blank tab; sign-ins are kept. Open the page you need again and check whether the interrupted action already happened before repeating it.");
    }
    if (control.uncertain) {
      if (control.owner !== null) throw new Error(BROWSER_CONTROL_REFUSAL);
      const lost = control.lostCall;
      if (lost === null) return errorResult(BROWSER_STUCK);
      beforeDispatch?.();
      const url = await this.#probe(profile);
      return url === null ? stillBusyResult(lost) : recoveredResult(lost, url);
    }
    const parsed = parseToolCall(name, (params as { arguments?: unknown } | null)?.arguments);
    if (!parsed.ok) return errorResult(parsed.error);
    let run: Running;
    try {
      const started = await this.#startedBy(profile, deadline);
      if (started === null) return errorResult(BROWSER_STARTING);
      run = started;
    } catch (error) {
      return errorResult(`The browser could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
    beforeDispatch?.();
    if (control.owner !== null && !readsDuringHold(parsed.call)) throw new Error(BROWSER_CONTROL_REFUSAL);
    // A pane tab the person holds takes the same reads; the pane's endpoint refuses any other command to it as well.
    const asked = (parsed.call.input as { tab?: string }).tab;
    const paneTab = asked === "new" ? null : asked ? profile.tabs.get(asked) : profile.active();
    if (paneTab && run.opened.personControl?.held(paneTab.page.targetId) && !readsDuringHold(parsed.call)) return errorResult(PERSON_HOLDS_TAB);
    control.call = parsed.call.name;
    try {
      const result = await executeTool(this.#context(profile, run, deadline, botId), parsed.call);
      if (
        !profile.temporary &&
        !run.closing &&
        !profile.stopping &&
        !readsDuringHold(parsed.call) &&
        run.browser.connected &&
        this.#options.backend(profile.key).kind === "local" &&
        deadline - Date.now() > 500 &&
        Date.now() - (this.#lastCookieSnapshot.get(profile.key) ?? 0) >= 30_000
      ) {
        this.#lastCookieSnapshot.set(profile.key, Date.now());
        void snapshotCookies(
          run.browser,
          this.#options.dataDir,
          profile.key,
          undefined,
          () => !run.closing && !profile.stopping && this.#profiles.get(profile.key) === profile,
        ).catch(() => undefined);
      }
      beforeDispatch?.();
      return shapeResult(result, parsed.call.name);
    } catch (error) {
      if (isUnanswered(error)) {
        control.latch(parsed.call.name);
        return lostCallResult(parsed.call.name);
      }
      const failure = toolFailure(error);
      if (!failure) throw error;
      // A navigation the egress gate refused (a redirect into Reddit from the cloud) says why.
      return withParts(failure, this.#options.egressNotice?.(profile.key));
    } finally {
      if (control.call === parsed.call.name) control.call = null;
    }
  }

  /** The running browser, or null when it is still starting as the call's budget nears its end. The start is shared and
   * carries on; nothing is latched, so the next call takes the same browser. */
  async #startedBy(profile: ProfileState, deadline: number): Promise<Running | null> {
    const starting = this.running(profile);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now() - STARTING_MARGIN_MS)); timer.unref?.(); });
    try {
      const outcome = await Promise.race([starting, late]);
      if (outcome === null) starting.catch(() => undefined);
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  #context(profile: ProfileState, run: Running, deadline: number, botId?: string): ToolContext {
    return {
      control: profile.control,
      tabs: profile.tabs,
      browser: run.browser,
      deadline,
      active: () => profile.active(),
      openTab: () => this.#openTab(profile, "agent"),
      closeTab: (tab) => this.#closeTab(profile, tab),
      closeBrowser: () => this.#stop(profile, null),
      pointer: (tab) => profile.hub.pointer(tab),
      paused: (tab, work) => profile.hub.paused(tab, work),
      health: (tab) => this.#health(profile, tab, botId),
      secretOnPage: (tab) => this.#holds.refuses(profile.session, async () => tab.page.url(), tab.page.targetId),
      saveScreenshot: (data, pageUrl) => this.#saveScreenshot(profile, data, pageUrl),
      downloads: () => run.browser.downloads?.list() ?? [],
      personHolds: () => run.opened.personControl?.holding() ?? false,
    };
  }

  #health(profile: ProfileState, tab: Tab, botId?: string): string | null {
    let shown = profile.shown.get(tab);
    if (!shown) profile.shown.set(tab, shown = new HealthShown());
    const line = pageHealthLine(tab.page.takeHealth(), { pageUrl: tab.page.url(), loaderId: tab.page.lifecycle.loaderId, shown }, botId);
    const gate = this.#options.egressNotice?.(profile.key) ?? null;
    return [line, gate].filter(Boolean).join(" ") || null;
  }

  #saveScreenshot(profile: ProfileState, data: Buffer, pageUrl: string): string {
    const folder = join(browserRoot(this.#options.dataDir), "screenshots", profileHash(workspaceId(this.#options.dataDir), profile.key));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    let host = "page";
    try { host = new URL(pageUrl).hostname.replace(/[^a-z0-9]+/giu, "-").slice(0, 40) || "page"; } catch {}
    const path = join(folder, `browser-screenshot-${host}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.png`);
    writeFileSync(path, data, { mode: 0o600 });
    this.#pruneScreenshots(folder);
    return path;
  }

  #pruneScreenshots(folder: string): void {
    try {
      const names = readdirSync(folder).filter((name) => name.startsWith("browser-screenshot-") && name.endsWith(".png"));
      if (names.length <= MAX_PROFILE_SCREENSHOTS) return;
      const entries = names.map((name) => {
        const file = join(folder, name);
        try { return { file, mtimeMs: statSync(file).mtimeMs }; } catch { return { file, mtimeMs: 0 }; }
      }).sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const stale of entries.slice(0, entries.length - MAX_PROFILE_SCREENSHOTS)) {
        try { unlinkSync(stale.file); } catch {}
      }
    } catch {}
  }

  async #openTab(profile: ProfileState, origin: Tab["origin"]): Promise<Tab> {
    const run = await this.running(profile);
    if (profile.tabs.list().length >= PROFILE_TAB_LIMIT) throw new Error(`This browser already has ${PROFILE_TAB_LIMIT} tabs open, the most it keeps. Close one with agent_browser_tabs first.`);
    const open = this.profiles().reduce((sum, other) => sum + other.tabs.list().length, 0);
    if (open >= SERVER_TAB_LIMIT) throw new Error(`The browsers on this computer have ${SERVER_TAB_LIMIT} tabs open, the most they keep. Close a tab first.`);
    const page = await run.browser.newPage();
    const tab = profile.tabs.byPage(page) ?? profile.tabs.add(page, origin, null);
    profile.hub.tabsChanged();
    return tab;
  }

  async #closeTab(profile: ProfileState, tab: Tab): Promise<void> {
    const run = profile.run;
    if (!run) return;
    const last = profile.tabs.list().length <= 1;
    if (last) await this.#openTab(profile, "agent");
    await run.browser.closePage(tab.page);
  }

  /** A read that answers proves the call that did not has ended; it is never replayed. */
  async #probe(profile: ProfileState): Promise<string | null> {
    const control = profile.control;
    if (control.agents > 0) return null;
    const run = profile.run;
    if (!run) {
      control.settle();
      return "about:blank";
    }
    try {
      await run.browser.connection.root.send("Target.getTargets", {}, { timeoutMs: PROBE_MS });
      const tab = profile.active();
      if (tab) await tab.page.session.send("Page.getNavigationHistory", {}, { timeoutMs: PROBE_MS });
      control.settle();
      return tab ? tab.page.url().slice(0, 500) : "about:blank";
    } catch {
      return null;
    }
  }

  async #agentRestart(profile: ProfileState): Promise<void> {
    const control = profile.control;
    if (control.owner !== null) throw new Error(BROWSER_CONTROL_REFUSAL);
    if (control.closing || control.releasing || control.agents > 0 || control.humans > 0) throw new Error("The browser is busy. Wait for current work to finish before restarting.");
    profile.fresh = true;
    await this.#stop(profile, null);
    profile.reopened = null;
  }

  // Preview frames and fill_login.

  /** Never starts a browser, and never while a bot call, a person or a filled secret is on it. */
  async previewFrame(session: string, audience?: "room"): Promise<{ png: string; format: "jpeg" }> {
    const profile = this.#bySession(session);
    const tab = profile?.run ? profile.active() : null;
    if (!profile || !tab) throw new Error("the browser has no open page to picture");
    if (profile.control.agents > 0 || this.#lanes.held(profile.key)) throw new Error("The browser is busy with an agent action.");
    if (profile.control.owner !== null) throw new Error("a person holds the browser");
    // A page under a dialog answers no screencast pause or capture, and the bot's next call would wait behind this one.
    if (tab.page.dialogs.pending) throw new Error("a dialog is open on the page");
    return profile.control.agent(tab, async () => {
      if (tab.page.dialogs.pending) throw new Error("a dialog is open on the page");
      const capture = async () => {
        if (await tab.page.secrets.present(tab.page.frames)) throw new Error("a filled secret is on the page");
        const shot = await profile.hub.paused(tab, () => tab.page.screenshot({ format: "jpeg", quality: 80 }));
        return { png: shot.data.toString("base64"), format: "jpeg" as const };
      };
      // fill_login types without arming page.secrets, so room viewers also wait out its hold.
      return audience === "room" ? this.#holds.roomFrame(profile.session, capture) : capture();
    });
  }

  /** Runs in the browser's lane, so no capture or read happens while a secret is typed; a hold it leaves is the typing tab's. */
  async withSecretInput<T extends { ok: boolean; text: string; held?: SecretHold }>(target: BrowserTarget, fn: () => Promise<T>): Promise<T> {
    const profile = this.profile(target);
    const outcome = await this.#lanes.run(profile.key, async () => {
      await this.running(profile);
      return profile.control.agent(null, async () => {
        const tab = profile.active();
        return this.#holds.typing(profile.session, async () => {
          const filled = await fn();
          if (filled.held && (!tab || profile.tabs.byPage(tab.page))) this.#holds.hold(profile.session, { ...filled.held, ...(tab ? { tab: tab.page.targetId } : {}) });
          return filled;
        });
      });
    }, this.#options.laneWaitMs);
    if (outcome === null) throw new Error(LANE_BUSY);
    return outcome;
  }

  /** fill_login's reads and typing, on the tab in front. */
  loginDeps(target: BrowserTarget): LoginBrowserInput {
    const profile = this.profile(target);
    const original = profile.run ? profile.active() : null;
    const tab = () => {
      if (!original || profile.active() !== original) throw new Error("The login tab is no longer active.");
      return original;
    };
    return {
      engine: async (args) => {
        if (!original) return null;
        if (args[0] === "get" && args[1] === "url") return { url: original.page.url() };
        if (args[0] === "eval" && typeof args[1] === "string") return { result: await original.page.evaluate(args[1]) };
        return null;
      },
      frames: () => loginFrames(tab().page),
      insertText: (text) => tab().page.keyboard.insertText(text),
      press: async (key) => { await tab().page.press(key); },
      click: async (selector) => { await tab().page.click({ selector }); },
    };
  }

  // People.

  async attachViewer(target: BrowserTarget, options: ViewerOptions, push: (output: ViewerOutput) => void): Promise<Viewer> {
    const profile = this.profile(target);
    return profile.hub.attach(options, push);
  }

  /** The display a person sees this browser's window on: "pictures" when it runs headless, "stopped" while it does not
   * run. A desktop view never starts a browser: the person's v2 view does, and an idle one stays closed. */
  async desktop(target: BrowserTarget): Promise<DesktopTarget | "pictures" | "stopped"> {
    const profile = this.#profiles.get(target.key);
    const run = profile?.run && !profile.run.closing ? profile.run : await profile?.starting?.catch(() => null);
    if (!profile || !run || run.closing) return "stopped";
    const display = run.opened.display;
    if (!display) return "pictures";
    return { socket: display.socket, control: profile.control, used: () => profile.hub.personUsed(), resized: (width, height) => {
      run.resized = width !== display.size.width || height !== display.size.height;
      void fillDisplay(run.browser, { width, height });
    } };
  }

  heldBy(session: string): string | null {
    return this.#bySession(session)?.control.owner ?? null;
  }

  /** The address of the tab in front of this session's running browser; never starts one, and none while it closes or is cut off. */
  pageUrl(session: string): string | null {
    const profile = this.#bySession(session);
    const tab = profile?.run && !profile.run.closing && profile.run.browser.connected ? profile.active() : null;
    return tab ? tab.page.url() : null;
  }

  /** A bot call or a person's hold is under way in this session's browser. */
  working(session: string): boolean {
    const profile = this.#bySession(session);
    return Boolean(profile && (profile.calls > 0 || profile.control.owner !== null || profile.control.agents > 0 || this.#lanes.held(profile.key)));
  }

  /** Whether the page's open picker was offered to `owner`'s view as `chooserId`: an upload for any other is refused unread. */
  fileChooserOffered(session: string, owner: string, chooserId: string): boolean {
    return this.#bySession(session)?.hub.fileChooserOffered(owner, chooserId) ?? false;
  }

  /** A person's files for the page's open picker, which their view was offered as `chooserId`. */
  answerFileChooser(session: string, owner: string, chooserId: string, paths: readonly string[]): Promise<boolean> {
    return this.#bySession(session)?.hub.answerFileChooser(owner, chooserId, paths) ?? Promise.resolve(false);
  }

  /**
   * The person takes `tab` of this session's desktop pane from the bot, or hands it back. It is named, since the bot's
   * active tab can be one opened behind the person's. The tab held, or null where there is no such pane tab.
   */
  holdTab(session: string, tab: string, held: boolean): string | null {
    const profile = this.#bySession(session);
    const control = profile?.run?.opened.personControl;
    const chosen = profile?.tabs.get(tab);
    if (!control || !chosen) return null;
    control.hold(chosen.page.targetId, held);
    return chosen.id;
  }

  /** A file this session's browser finished downloading. */
  download(session: string, id: string): Download | undefined {
    const download = this.#bySession(session)?.run?.browser.downloads?.list().find((candidate) => candidate.id === id);
    return download?.state === "completed" && download.path ? download : undefined;
  }

  interrupted(session: string): boolean {
    return this.#bySession(session)?.control.uncertain === true;
  }

  interruptedCount(): number {
    return this.profiles().filter((profile) => profile.control.uncertain).length;
  }

  /** Done on a sign-in card, from any window or device: whoever holds this browser hands it back. */
  async handBack(session: string): Promise<void> {
    await this.#bySession(session)?.hub.handBack();
  }

  /** A person's restart: every tab closes and the browser comes back on one blank tab. */
  async restart(session: string, owner: string): Promise<void> {
    const profile = this.#bySession(session);
    if (!profile) return;
    const control = profile.control;
    if (control.closing || control.releasing || control.agents > 0 || control.humans > 0) throw new Error("The browser is busy. Wait for current work to finish before restarting.");
    if (control.owner !== null && control.owner !== owner) throw new Error("Another person controls this browser.");
    profile.fresh = true;
    await this.#stop(profile, { kind: "restart", pages: [] });
    if (control.owner === owner) {
      control.owner = null;
      control.ready = false;
      control.changed();
    }
  }

  #hubHost(profile: ProfileState) {
    return {
      control: profile.control,
      ...(this.#options.holdLimits ? { holdLimits: this.#options.holdLimits } : {}),
      browser: () => (profile.run && !profile.run.closing ? profile.run.browser : null),
      active: () => profile.active(),
      tabs: () => profile.tabs.list(),
      tab: (id: string) => profile.tabs.get(id),
      running: async () => { await this.running(profile); },
      used: () => { profile.lastUsed = Date.now(); },
      pageLimit: () => (profile.run && !profile.run.closing ? profile.run.opened.pageLimit ?? null : null),
      desktop: () => Boolean(profile.run?.opened.display),
      take: async (owner: string): Promise<TakeResult> => {
        await this.running(profile);
        const taken = await profile.control.take(owner);
        for (const tab of profile.tabs.list()) await tab.page.releaseInput().catch(() => undefined);
        return taken;
      },
      release: (owner: string, releaseInput: (tab: Tab) => Promise<boolean>) => profile.control.release(owner, releaseInput),
      openTab: async (url: string | null, owner: string) => {
        const tab = await this.#openTab(profile, "person");
        const address = url ? personUrl(url) : null;
        if (address) await profile.control.human(owner, tab, () => tab.page.navigate(address, { readiness: "none" }));
        return tab;
      },
      closeTab: (tab: Tab) => this.#closeTab(profile, tab),
      showTab: async (tab: Tab) => {
        await tab.page.bringToFront();
        await profile.hub.fit();
        profile.hub.tabsChanged();
      },
      download: (id: string): Download | undefined => profile.run?.browser.downloads?.list().find((download) => download.id === id),
      extensions: async (options?: ExtensionsOptions) => (ownExtensions(profile.key) ? installedExtensions(profileDir(this.#options.dataDir, profile.key), options) : []),
      pinExtension: async (id: string, pinned: boolean, allowed?: () => boolean) => { if (ownExtensions(profile.key)) await pinExtension(profileDir(this.#options.dataDir, profile.key), id, pinned, allowed); },
    };
  }
}
