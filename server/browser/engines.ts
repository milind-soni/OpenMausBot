// The bots' browser runs on agent-browser or, with browserEngine.engine set to "chrome", on OpenMausBot's own Chrome
// driver. A session's spec says which: the new engine's names the profile it drives. Everything that reaches a browser
// goes through the two routers here, which keep the agent-browser engine's API.
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { BrowserLive } from "../browser-live.ts";
import type { BrowserRuntime, BrowserSpawnSpec } from "../browser-runtime.ts";
import type { StepContext } from "../browser-steps.ts";
import type { LoginBrowserInput } from "../login-fill.ts";
import { LocalBackend, type Backend } from "./backends.ts";
import { browserGpuMode, type BrowserGpuMode } from "./config.ts";
import { sandboxDisabled } from "./chrome/host-setup.ts";
import type { HostKind } from "./chrome/flags.ts";
import { ChromeLauncher } from "./chrome/launcher.ts";
import { ProcessRegistry, sweep } from "./chrome/processes.ts";
import { BRAVE_PROFILE, browserRoot } from "./chrome/profile.ts";
import { browserLanguage, browserTimeZone, languageList } from "./chrome/wrapper.ts";
import { displayScreen, parseDisplay } from "./display.ts";
import { DESKTOP_SIZE, DisplaySupervisor, findXvnc } from "./desktop/displays.ts";
import { findBwrap } from "./desktop/policy.ts";
import { DesktopViews, type DesktopRequest } from "./desktop/views.ts";
import { botReason, browserInputLog, pageAction, type BotReason, type BrowserInputLog } from "./input-log.ts";
import type { PaneBackend } from "./pane/backend.ts";
import type { CookieSink } from "./cookies/importer.ts";
import { cdpSink } from "./cookies/sinks.ts";
import type { Download } from "./cdp/downloads.ts";
import { isScriptCall, runBrowserScript, withScriptTool } from "./script-tool.ts";
import { BrowserService, type BrowserTarget } from "./service.ts";
import { extensionTarget, type ExtensionEngine } from "./extension/engine.ts";
import { LiveV1 } from "./viewers/live-v1.ts";
import { StreamV2, type StreamRequest } from "./viewers/stream-v2.ts";

/** A spec's command when the new engine runs the session; its one argument is the profile key. */
export const CHROME_ENGINE = "omb-cdp";

type Spec = Pick<BrowserSpawnSpec, "command" | "env"> & { args?: readonly string[] };

export function chromeTarget(session: string, spec: { command: string; args?: readonly string[] } | undefined): BrowserTarget | null {
  const key = spec?.command === CHROME_ENGINE ? spec.args?.[0] : undefined;
  return key ? { session, key } : null;
}

/** The profile a bot's browser is on the new engine: its own, a shared one, or a temporary one. */
export function profileKey(botId: string, session: string, profile: { guest: boolean; partitionId: string | null }): string {
  if (profile.guest) return `temp:${session}`;
  return profile.partitionId ? `shared:${profile.partitionId}` : `bot:${botId}`;
}

const MAX_RUNNING: Record<HostKind, number> = { desktop: 6, server: 4, container: 2 };
const SWEEP_MS = 60_000;

export interface ChromeEngineOptions {
  dataDir: string;
  host: HostKind;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  egressPort(key: string): Promise<number>;
  releaseEgress?(key: string, options?: { forget?: boolean }): Promise<void> | void;
  idleMs(): number;
  held?(session: string): boolean;
  egressNotice(key: string): string | null;
  language?(): string | undefined;
  /** The desktop app's panes, used for a browser that starts while they are wanted and the app shows them. */
  pane?: { backend: PaneBackend; wanted(): boolean };
  /** browserEngine.cloudDisplay is on here: a browser that starts gets a window on a private display. */
  cloudDisplay?(): boolean;
  /** Hardware GPU acceleration preference on Linux; falls back to OMB_BROWSER_GPU when omitted. */
  gpu?(): BrowserGpuMode;
  /** Finds a usable bubblewrap; tests pass their own. */
  probeBwrap?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  log?: (line: string) => void;
}

/** Each start of a profile's browser picks again, so turning the pane on or off takes effect at the next start. */
export function backendFor(local: Backend, pane: ChromeEngineOptions["pane"]): Backend {
  return pane && pane.wanted() && pane.backend.available ? pane.backend : local;
}

/** The new engine: one Chrome launcher (no agent-browser wrapper), the browser service, its live views and its sweep. */
export class ChromeEngine {
  readonly launcher: ChromeLauncher;
  readonly service: BrowserService;
  readonly live: LiveV1;
  readonly stream: StreamV2;
  readonly desktop: DesktopViews;
  readonly displays: DisplaySupervisor;
  readonly #targets = new Map<string, string>();
  readonly #registry: ProcessRegistry;
  readonly #options: ChromeEngineOptions;
  #timer: ReturnType<typeof setInterval> | null = null;
  #inUse = false;
  #cleared = false;
  /** Why Chrome could not start on a display here: every browser then stays headless until the server restarts. */
  #displayRefused: string | null = null;

  constructor(options: ChromeEngineOptions) {
    this.#options = options;
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const sandbox = !sandboxDisabled(env);
    this.launcher = new ChromeLauncher({ dataDir: options.dataDir, env, platform, language: options.language, engine: () => ({ managed: true }), wrapper: false, sandbox, ...(options.log ? { log: options.log } : {}) });
    this.#registry = new ProcessRegistry(browserRoot(options.dataDir));
    let screen: ReturnType<typeof displayScreen> | null = null;
    const locale = () => browserLanguage(env, options.language?.()) ?? null;
    this.displays = new DisplaySupervisor({
      root: join(browserRoot(options.dataDir), "displays"),
      xvnc: options.host === "desktop" ? null : () => findXvnc(env, platform),
      bwrap: options.host === "desktop" ? null : () => (options.probeBwrap ?? findBwrap)(env, platform),
      ...(options.log ? { log: options.log } : {}),
    });
    const desktopSize = parseDisplay(env.OMB_BROWSER_SCREEN?.trim() ?? "") ?? DESKTOP_SIZE;
    const backend = new LocalBackend({
      dataDir: options.dataDir,
      host: options.host,
      platform,
      binary: async (profileVersion, key) => {
        const binary = await this.launcher.binary(profileVersion);
        if (key.endsWith(BRAVE_PROFILE) !== (binary.source === "brave")) throw new Error("The browser was changed while this one was starting. Try again.");
        return { path: binary.path, identity: { ...binary.identity, product: binary.product } };
      },
      screen: () => (screen ??= displayScreen(options.host, { platform, env })),
      locale,
      acceptLanguages: () => languageList(locale() ?? undefined),
      timezone: () => browserTimeZone(env, platform) ?? null,
      egressPort: (key) => options.egressPort(key),
      registry: this.#registry,
      sandbox,
      gpu: () => options.gpu?.() ?? browserGpuMode({}, env),
      display: async (key) => (this.desktopView() ? this.displays.acquire(key, { width: desktopSize.width, height: desktopSize.height }) : null),
      displayFailed: (reason) => {
        if (this.#displayRefused !== null) return;
        this.#displayRefused = reason;
        options.log?.(`browser display: Chrome could not start on a private display, so browsers stay headless and show as pictures: ${reason}`);
      },
      ...(options.log ? { log: options.log } : {}),
    });
    options.pane?.backend.fallBackTo(backend);
    const maxRunning = Number(env.OMB_BROWSER_MAX_RUNNING) || MAX_RUNNING[options.host];
    this.service = new BrowserService({
      dataDir: options.dataDir,
      backend: () => backendFor(backend, options.pane),
      maxRunning,
      idleMs: options.idleMs,
      held: options.held,
      egressNotice: options.egressNotice,
      ...(options.releaseEgress ? { releaseEgress: options.releaseEgress } : {}),
      ...(options.log ? { log: options.log } : {}),
    });
    this.live = new LiveV1({ service: this.service, target: (session) => this.target(session) });
    this.stream = new StreamV2({ service: this.service });
    this.desktop = new DesktopViews({ desktop: (target) => this.service.desktop(target) });
  }

  /** A browser that starts now shows its window on a private display, which the panel shows as a remote desktop. */
  desktopView(): boolean {
    return this.#options.cloudDisplay?.() === true && this.#displayRefused === null && this.displays.available;
  }

  /** Brave keeps a profile of its own, as Chrome's cannot be opened by an older Chromium afterwards. Also while panes are
   * wanted: a browser starts outside them when the app cannot show one. A session keeps the profile it has open, as a
   * pane stays open when the browser outside it fails to start. */
  browserKey(session: string, key: string): string {
    const open = this.#targets.get(session);
    if ((open === key || open === key + BRAVE_PROFILE) && this.service.profiles().some((profile) => profile.key === open && !profile.stopping && (profile.run || profile.starting))) return open;
    return this.launcher.startsBrave() ? key + BRAVE_PROFILE : key;
  }

  /** The profile a target's session gets now, which a switch changes. */
  #now({ session, key }: BrowserTarget): BrowserTarget {
    return { session, key: this.browserKey(session, key.endsWith(BRAVE_PROFILE) ? key.slice(0, -BRAVE_PROFILE.length) : key) };
  }

  /** Whether a call's target is still the profile its session gets, after the call waited. */
  current(target: BrowserTarget): boolean {
    return this.#now(target).key === target.key;
  }

  /** Every browser it has open or is starting, also one no bot's turn used: a sign-in import or a login starts one too. */
  open(): Array<[session: string, spec: { command: string; args: string[]; env: Record<string, string> }]> {
    return this.service.profiles().filter((profile) => (profile.run || profile.starting) && !profile.stopping)
      .map((profile) => [profile.session, { command: CHROME_ENGINE, args: [profile.key], env: {} }]);
  }

  /** The spec a session gets on the new engine, remembered so its live view finds the profile. */
  spec(session: string, key: string): { command: string; args: string[]; env: Record<string, string> } {
    this.#targets.set(session, key);
    return { command: CHROME_ENGINE, args: [key], env: {} };
  }

  /** Where a profile's browser takes an imported sign-in: its pane partition, or its launched Chrome (started for it). */
  cookieSink(target: BrowserTarget): CookieSink {
    const pane = this.#options.pane;
    if (pane && pane.wanted() && pane.backend.available) return pane.backend.cookieSink(target.key);
    // The browser chosen at the first write gets all of them: after a switch the rest is refused, not split over two.
    let first: BrowserTarget | null = null;
    return cdpSink(async (method, params) => {
      first ??= this.#now(target);
      if (!this.current(first)) throw new Error("The browser was changed during the import.");
      return (await this.service.running(this.service.profile(first))).browser.connection.root.send(method, params);
    });
  }

  /** Whether a session's browser runs as desktop panes now. */
  onPane(spec: { command: string; args?: readonly string[] }): boolean {
    const key = spec.command === CHROME_ENGINE ? spec.args?.[0] : undefined;
    return key !== undefined && this.service.profiles().some((profile) => profile.key === key && profile.run?.opened.surface === "pane");
  }

  target(session: string): BrowserTarget | null {
    const key = this.#targets.get(session);
    return key ? { session, key } : null;
  }

  /**
   * In use, it prepares Chrome before a bot needs it. In use, or while a Chrome it started still runs, it closes idle
   * browsers and stray processes every minute. Otherwise it only clears, once, what an earlier run of the engine left
   * behind, so a server that never turned it on lists no processes.
   */
  start({ inUse, prepare }: { inUse: boolean; prepare: boolean }): void {
    const starting = inUse && !this.#inUse;
    this.#inUse = inUse;
    if (!inUse && !this.#cleared && this.#everUsed()) this.#tick();
    this.#cleared = true;
    if (inUse && prepare && this.launcher.plan().kind !== "legacy") void this.launcher.prepare();
    if (starting) this.#tick();
    this.#timer ??= setInterval(() => { if (this.#inUse || this.#running()) this.#tick(); }, SWEEP_MS);
    this.#timer.unref?.();
  }

  #tick(): void {
    void this.service.closeIdle().catch(() => undefined);
    void sweep({ root: browserRoot(this.#options.dataDir), registry: this.#registry }).catch(() => undefined);
  }

  #running(): boolean {
    return this.service.profiles().some((profile) => profile.run || profile.starting) || this.#registry.list().length > 0;
  }

  /** Whether this engine ever made a profile in this data folder. */
  #everUsed(): boolean {
    const root = browserRoot(this.#options.dataDir);
    return existsSync(join(root, "profiles")) || existsSync(join(root, "temp"));
  }

  async close(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.live.closeAll();
    this.stream.closeAll({ stopping: true });
    this.desktop.closeAll();
    await this.service.closeAll();
    await this.displays.closeAll();
  }

  /** A deleted bot's or profile's browsers, Chrome and Brave: stopped, and their folders, downloads and screenshots gone. */
  async erase(request: { kind: "bot" | "profile"; id: string; partitionId: string }): Promise<boolean> {
    const key = request.kind === "bot" ? `bot:${request.id}` : `shared:${request.partitionId}`;
    const paneUsed = this.#options.pane?.backend.used(key) === true;
    if (!this.#everUsed() && !paneUsed) return true;
    try {
      // Panes keep one partition for both keys, cleared once neither browser can still write to it.
      await Promise.all([key, key + BRAVE_PROFILE].map((each) => this.service.erase(each)));
      if (paneUsed) this.#options.pane?.backend.erase(key);
      return true;
    } catch (error) {
      this.#options.log?.(`browser cleanup: could not erase ${key}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** For the browser status: what the new engine will run here. */
  summary(): { kind: "engine"; version: string; chrome: string; desktopView?: true } | { kind: "unavailable"; reason: string } {
    const plan = this.launcher.plan();
    if (plan.kind === "legacy") return { kind: "unavailable", reason: `Chrome is needed for the new browser: ${plan.reason}` };
    return { kind: "engine", version: "omb-cdp", chrome: this.launcher.describe(), ...(this.desktopView() ? { desktopView: true as const } : {}) };
  }

  /** fill_login's reads and typing on the new engine. */
  loginDeps(session: string): LoginBrowserInput | null {
    const target = this.target(session);
    return target ? this.service.loginDeps(target) : null;
  }
}

export interface RuntimeRouterOptions {
  /** What a tool call is told instead of reaching either engine, or null to run it. */
  refusal?(session: string, spec: BrowserSpawnSpec, params: unknown): string | null;
  /** Asked next, only for a session it returns a check for (null runs the call as before): what a tool call is told after
   * a check that has to wait (a name looked up), or null to run it. */
  vet?(session: string, spec: BrowserSpawnSpec, params: unknown): Promise<string | null> | null;
  /** Asked next, before an opt-in engine's tool call that may open the session's browser: what it is told while the server
   * has no room to run one (a self-hosted server's pids limit), or null once it has. agent-browser's calls ask the same
   * room through its BrowserRoom, after its count of browsers. */
  room?(session: string, spec: BrowserSpawnSpec, params: unknown): Promise<string | null>;
  /** Asked each time beforeDispatch ran, so after it claimed the session for this call's turn and before anything reaches
   * the engine: what a refusal that depends on who is calling tells the call, or null to run it. */
  afterClaim?(session: string, spec: BrowserSpawnSpec): string | null;
  /** A tool call's answer as the bot gets it, from either engine. */
  annotate?(spec: BrowserSpawnSpec, result: unknown): unknown;
  /** The annotated answer, last, for what only the session's host knows about it. */
  afterCall?(session: string, spec: BrowserSpawnSpec, result: unknown, params: unknown): unknown;
  /** Where a page action that failed is counted; the server's own log when unset. */
  inputLog?: BrowserInputLog;
  /** A tool call that failed or threw, awaited before its answer: the session's host may check where its browser runs. */
  failedCall?(session: string, spec: BrowserSpawnSpec): Promise<void>;
  /** The person's own Chrome through MausBot: its sessions run there, outside the egress gate and this server's room. */
  extension?: Pick<ExtensionEngine, "agentRpc">;
}

const resultText = (result: unknown): string => {
  const first = (result as { content?: Array<{ text?: unknown }> } | null)?.content?.[0]?.text;
  return typeof first === "string" ? first : "";
};

/** afterClaim's refusal, thrown out of the engine's dispatch and answered as the call's result. */
class ClaimRefused extends Error {}

/** BrowserRuntime's API, each call going to the engine its session runs on. */
export class RuntimeRouter {
  readonly #old: BrowserRuntime;
  readonly #chrome: ChromeEngine;
  readonly #refusal: RuntimeRouterOptions["refusal"];
  readonly #vet: RuntimeRouterOptions["vet"];
  readonly #room: RuntimeRouterOptions["room"];
  readonly #afterClaim: RuntimeRouterOptions["afterClaim"];
  readonly #annotate: RuntimeRouterOptions["annotate"];
  readonly #afterCall: RuntimeRouterOptions["afterCall"];
  readonly #log: BrowserInputLog;
  readonly #failedCall: RuntimeRouterOptions["failedCall"];
  readonly #extension: RuntimeRouterOptions["extension"];

  constructor(old: BrowserRuntime, chrome: ChromeEngine, options: RuntimeRouterOptions = {}) {
    this.#failedCall = options.failedCall;
    this.#extension = options.extension;
    this.#log = options.inputLog ?? browserInputLog;
    this.#old = old;
    this.#chrome = chrome;
    this.#refusal = options.refusal;
    this.#vet = options.vet;
    this.#room = options.room;
    this.#afterClaim = options.afterClaim;
    this.#annotate = options.annotate;
    this.#afterCall = options.afterCall;
  }

  async agentRpc(session: string, spec: BrowserSpawnSpec, method: "tools/list" | "tools/call", params: unknown, beforeDispatch?: () => void, ctx?: StepContext): Promise<unknown> {
    if (extensionTarget(session, spec)) {
      if (!this.#extension) return { isError: true, content: [{ type: "text", text: "Bots here can't use the person's Chrome." }] };
      const result = await this.#extension.agentRpc(session, method, params, beforeDispatch, ctx);
      const action = method === "tools/call" ? pageAction((params as { name?: unknown } | null)?.name) : null;
      if (action && (result as { isError?: unknown } | null)?.isError === true) {
        this.#log.record({ who: "bot", reason: botReason(resultText(result)), what: action, engine: "extension", transport: "tools", session });
      }
      return result;
    }
    const target = chromeTarget(session, spec);
    // A script's steps come back through here one by one, each an ordinary call with this call's own gates, lane and
    // answer; the script itself holds nothing, so a step never waits behind it.
    if (method === "tools/call" && isScriptCall(params)) {
      return runBrowserScript(params, { chrome: target !== null, call: (name, args) => this.agentRpc(session, spec, "tools/call", { name, arguments: args }, beforeDispatch, ctx) });
    }
    const action = method === "tools/call" ? pageAction((params as { name?: unknown } | null)?.name) : null;
    const failed = (reason: BotReason) => {
      if (action) this.#log.record({ who: "bot", reason, what: action, engine: target ? "chrome" : "agent-browser", transport: "tools", session });
    };
    const refuse = (text: string, reason: BotReason = botReason(text)) => {
      failed(reason);
      return { isError: true, content: [{ type: "text", text }] };
    };
    const refusal = method === "tools/call" ? this.#refusal?.(session, spec, params) : null;
    if (refusal) return refuse(refusal);
    const vetting = method === "tools/call" ? this.#vet?.(session, spec, params) ?? null : null;
    const vetted = vetting ? await vetting : null;
    if (vetted) return refuse(vetted);
    const full = method === "tools/call" && target ? await this.#room?.(session, spec, params) : null;
    if (full) return refuse(full, "no_room");
    if (method === "tools/call" && target && !this.#chrome.current(target)) return refuse("The browser was changed while this call waited. Try again.");
    const afterClaim = method === "tools/call" ? this.#afterClaim : undefined;
    const dispatch = afterClaim ? () => {
      beforeDispatch?.();
      const text = afterClaim(session, spec);
      if (text) throw new ClaimRefused(text);
    } : beforeDispatch;
    let result: unknown;
    try {
      result = await (target ? this.#chrome.service.agentRpc(target, method, params, dispatch, ctx?.botId) : this.#old.agentRpc(session, spec, method, params, dispatch, ctx));
    } catch (error) {
      if (error instanceof ClaimRefused) return refuse(error.message);
      const reason = botReason(error instanceof Error ? error.message : "");
      failed(reason === "engine_error" ? "threw" : reason);
      if (method === "tools/call") await this.#failedCall?.(session, spec).catch(() => undefined);
      throw error;
    }
    if (method !== "tools/call") return withScriptTool(result, target !== null);
    if ((result as { isError?: unknown } | null)?.isError === true) {
      failed(botReason(resultText(result)));
      await this.#failedCall?.(session, spec).catch(() => undefined);
    }
    const annotated = this.#annotate ? this.#annotate(spec, result) : result;
    return this.#afterCall ? this.#afterCall(session, spec, annotated, params) : annotated;
  }

  previewFrame<T>(session: string, capture: () => Promise<T>, spec: { command: string; args?: readonly string[] }, audience?: "room"): Promise<T | { png: string; format: "jpeg" }> {
    if (extensionTarget(session, spec)) return Promise.reject(new Error("The person's Chrome has no preview here."));
    return chromeTarget(session, spec) ? this.#chrome.service.previewFrame(session, audience) : this.#old.previewFrame(session, capture, audience);
  }

  withSecretInput<T extends { ok: boolean; text: string; held?: { url: string; ms: number } }>(session: string, spec: Spec, fn: () => Promise<T>, ctx?: StepContext): Promise<T> {
    const target = chromeTarget(session, spec);
    return target ? this.#chrome.service.withSecretInput(target, fn) : this.#old.withSecretInput(session, spec, fn, ctx);
  }

  heldBy(session: string): string | null {
    return this.#chrome.service.heldBy(session) ?? this.#old.heldBy(session);
  }

  working(session: string): boolean {
    return this.#chrome.service.working(session) || this.#old.working(session);
  }

  interrupted(session: string): boolean {
    return this.#chrome.service.interrupted(session) || this.#old.interrupted(session);
  }

  interruptedCount(): number {
    return this.#chrome.service.interruptedCount() + this.#old.interruptedCount();
  }

  /** The new engine closes its own idle browsers. */
  closeIfIdle(session: string, idleMs: number, spec?: Spec & { args?: readonly string[] }): Promise<boolean> {
    if (chromeTarget(session, spec) || extensionTarget(session, spec)) return Promise.resolve(false);
    return this.#old.closeIfIdle(session, idleMs, spec ? { command: spec.command, args: spec.args ?? [], env: spec.env } : undefined);
  }

  /** Closes a session's browser now unless a call, an agent or a person is using it. */
  closeUnused(session: string, spec: Spec & { args?: readonly string[] }): Promise<boolean> {
    if (extensionTarget(session, spec)) return Promise.resolve(false);
    if (chromeTarget(session, spec)) return this.#chrome.service.closeUnused(session);
    return this.#old.closeIfIdle(session, 1, { command: spec.command, args: spec.args ?? [], env: spec.env });
  }

  async close(session: string): Promise<void> {
    await Promise.all([this.#chrome.service.close(session), this.#old.close(session)]);
  }

  async closeAll(): Promise<void> {
    await Promise.all([this.#chrome.close(), this.#old.closeAll()]);
  }
}

type OpenOptions = Parameters<BrowserLive["open"]>[0];
type SessionSpec = { session: string; spec: { command: string; args?: readonly string[] } };

/**
 * BrowserLive's API: a viewer of a new-engine session gets the v1 adapter, every other the agent-browser one. The v2
 * stream, its file pickers and its downloads exist on the new engine only.
 */
export class LiveRouter {
  readonly #old: BrowserLive;
  readonly #chrome: ChromeEngine;

  constructor(old: BrowserLive, chrome: ChromeEngine) {
    this.#old = old;
    this.#chrome = chrome;
  }

  open(options: OpenOptions): Promise<void> {
    if (chromeTarget(options.session, options.spec)) {
      const { spec: _spec, ...rest } = options;
      return this.#chrome.live.open(rest);
    }
    return this.#old.open(options);
  }

  action(options: { viewerId: string; botId: string; owner: string; body: unknown }): Promise<unknown> {
    return this.#chrome.live.has(options.viewerId) ? this.#chrome.live.action(options) : this.#old.action(options);
  }

  /** False when the session's browser cannot run on a private display: the panel keeps the picture view. */
  desktop({ session, spec, ...request }: SessionSpec & Omit<DesktopRequest, "target">): boolean {
    const target = chromeTarget(session, spec);
    if (!target || !this.#chrome.desktopView()) return false;
    this.#chrome.desktop.open({ ...request, target });
    return true;
  }

  /** False when the session runs on agent-browser, whose only view is v1. */
  stream({ session, spec, ...request }: SessionSpec & Omit<StreamRequest, "target">): boolean {
    const target = chromeTarget(session, spec);
    if (!target) return false;
    this.#chrome.stream.open({ ...request, target });
    return true;
  }

  fileChooserOffered({ session, spec }: SessionSpec, owner: string, chooserId: string): boolean {
    return chromeTarget(session, spec) ? this.#chrome.service.fileChooserOffered(session, owner, chooserId) : false;
  }

  answerFileChooser({ session, spec }: SessionSpec, owner: string, chooserId: string, paths: readonly string[]): Promise<boolean> {
    return chromeTarget(session, spec) ? this.#chrome.service.answerFileChooser(session, owner, chooserId, paths) : Promise.resolve(false);
  }

  /** The person takes a tab of a desktop pane from the bot, or hands it back; null where there is no such pane tab. */
  hold({ session, spec }: SessionSpec, tab: string, held: boolean): string | null {
    return chromeTarget(session, spec) ? this.#chrome.service.holdTab(session, tab, held) : null;
  }

  download({ session, spec }: SessionSpec, id: string): Download | undefined {
    return chromeTarget(session, spec) ? this.#chrome.service.download(session, id) : undefined;
  }

  handBack(session: string): void { this.#chrome.live.handBack(session); this.#old.handBack(session); }
  closeForSession(session: string): void { this.#chrome.live.closeForSession(session); this.#chrome.stream.closeForSession(session); this.#chrome.desktop.closeForSession(session); this.#old.closeForSession(session); }
  closeForOwner(owner: string): void { this.#chrome.live.closeForOwner(owner); this.#chrome.stream.closeForOwner(owner); this.#chrome.desktop.closeForOwner(owner); this.#old.closeForOwner(owner); }
  closeForBot(botId: string): void { this.#chrome.live.closeForBot(botId); this.#chrome.stream.closeForBot(botId); this.#chrome.desktop.closeForBot(botId); this.#old.closeForBot(botId); }
  /** `stopping`: the server is stopping, and the panels' streams reconnect to the one that starts next. */
  closeAll({ stopping = false }: { stopping?: boolean } = {}): void { this.#chrome.live.closeAll(); this.#chrome.stream.closeAll({ stopping }); this.#chrome.desktop.closeAll(); this.#old.closeAll(); }
  /** Who may see what changed: every v2 or desktop view that no longer shows its browser to a person allowed to see it closes now. */
  recheck(): void { this.#chrome.stream.recheck(); this.#chrome.desktop.recheck(); }
}
