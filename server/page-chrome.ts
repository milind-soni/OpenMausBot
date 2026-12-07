// The headless Chrome a bot's page is checked in (show_html `check: true`), and nothing else: pages in the reply are
// measured by the reader's own frame, never here. A bot's page is untrusted, so the check draws it the way the reply
// does and no wider:
// - every connection goes through an egress gate of its own that reaches public addresses on 80 and 443 only, never
//   this computer, its network, link-local or a cloud metadata service;
// - the page sits in a sandboxed frame (`allow-scripts`, an opaque origin, no top navigation), and every document load
//   but data: is refused, so it cannot open a page of this computer's or a file;
// - each check gets a browser context of its own, gone after it;
// - Chrome is found off the request path, started under the bots' memory group where there is one, registered with the
//   bots' browsers' process registry (so a crash's leftover is swept), and closed at shutdown. A check's deadline runs
//   from when it is asked for, its wait in the queue included; at the deadline Chrome is closed. The queue is short.
// Chrome stays warm for PAGE_CHROME_IDLE_MS between checks, except on a computer with 2 GB or less, where it closes after
// each.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";

import { CdpConnection, type CdpSession } from "./browser/cdp/connection.ts";
import { sandboxDisabled } from "./browser/chrome/host-setup.ts";
import { chromeForTestingExecutable, chromeForTestingPin } from "./browser/chrome/install.ts";
import { launchChrome, type ChromeProcess, type LaunchOptions } from "./browser/chrome/launch.ts";
import { isBrowserProcess, killProcessTree, listProcesses, processAlive, ProcessRegistry, strays, userDataDirOf } from "./browser/chrome/processes.ts";
import { browserRoot } from "./browser/chrome/profile.ts";
import { agentBrowserChrome, chromeHost, chromePolicyManaged, installedGoogleChrome, isHeadlessShell, registryData, type ChromeHost } from "./browser/chrome/resolve.ts";
import { openGate, type EgressGate, type GateTarget, type ResolvedAddress } from "./browser/egress/gate.ts";
import { addressClass, ownAddresses } from "./browser/egress/policy.ts";
import { BROWSER_CGROUP_ENV, browserCgroupDir, ownCgroupDir, spawnInCgroup } from "./browser/memory-cgroup.ts";
import { removeTempDir } from "./testing/cleanup.ts";

export type DrawPage = CdpSession;

export const PAGE_CHROME_IDLE_MS = 120_000;
/** Checks waiting behind the one being drawn; more are turned away at once. */
export const PAGE_CHECK_QUEUE = 4;
/** A computer this small does not keep a Chrome around between checks. */
const WARM_MIN_MEMORY = 2 * 1024 ** 3;
/** After a failed start, the next waits this long, doubling to LAUNCH_BACKOFF_MAX_MS. */
const LAUNCH_BACKOFF_MS = 30_000;
const LAUNCH_BACKOFF_MAX_MS = 10 * 60_000;
const CDP_TIMEOUT_MS = 15_000;
/** Where a check's Chrome profile lives: the bots' browsers' temporary profiles, which their sweep clears. */
const PROFILE_PREFIX = "page-check-";
/** Round 2 put profiles here; a stale one is cleared at start. */
const LEGACY_TMP_PREFIX = "omb-page-check-";
const STALE_MS = 10 * 60_000;
/** How long the name of a Chrome that was not found is kept before looking again (one may be installed meanwhile). */
const NOT_FOUND_TTL_MS = 10 * 60_000;

/** What a check's page tried and was refused: the gate's refusals and the navigations refused. */
export interface DrawNotes { blocked: string[] }

export interface PageChrome {
  /** Whether there is a Chrome to draw in; found once, off the request path. */
  available(): Promise<boolean>;
  /** Draws once in a fresh browser context. `limitMs` counts from now, the queue included. */
  draw<T>(limitMs: number, draw: (page: DrawPage, notes: DrawNotes) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface PageChromeOptions {
  dataDir: string;
  /** The Chrome to start, null where there is none; resolveCheckChrome by default. */
  resolve?(): Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  idleMs?: number;
  queueMax?: number;
  totalMemory?: number;
  launch?: (options: LaunchOptions) => Promise<ChromeProcess>;
  /** The check's own gate; a public-only gate by default. */
  gate?: (onRefusal: (target: GateTarget, reason: string) => void) => Promise<EgressGate>;
  /** Clears leftovers from an earlier run at start (true by default). */
  sweepAtStart?: boolean;
  now?: () => number;
}

/** Public addresses on the web's two ports only: everything else a page in the reply may not reach either. */
export function checkGateRefusal(target: GateTarget, addresses: readonly ResolvedAddress[], own = ownAddresses()): string | null {
  if (target.port !== 80 && target.port !== 443) return "port";
  if (!addresses.length) return "unresolved";
  for (const { address } of addresses) {
    const kind = addressClass(address, own);
    if (kind !== "public") return kind;
  }
  return null;
}

export function openCheckGate(onRefusal: (target: GateTarget, reason: string) => void): Promise<EgressGate> {
  return openGate({ decide: async (target, addresses) => checkGateRefusal(target, addresses), onRefusal });
}

/** Document loads a checked page may make: its own data: document (the host and the sandboxed frame's srcdoc make no request). */
export function refusedLoad(url: string, resourceType: string): string | null {
  if (/^(?:data|blob|about):/i.test(url)) return null;
  if (resourceType === "Document") return "navigation";
  if (!/^https?:/i.test(url)) return "scheme";
  return null;
}

function execText(file: string, args: readonly string[]): Promise<string | null> {
  return new Promise((done) => execFile(file, [...args], { encoding: "utf8", timeout: 5_000, windowsHide: true }, (error, stdout) => done(error ? null : stdout)));
}

const APP_PATHS = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe";
const WINDOWS_POLICIES = "HKLM\\SOFTWARE\\Policies\\Google\\Chrome";

/** The Chrome a check draws in, looked up without blocking the server: OMB_CHROME_PATH or AGENT_BROWSER_EXECUTABLE_PATH
 * as named, else the installed Google Chrome (not one an organization manages), else the Chrome for Testing agent-browser
 * unpacked, else the one OMB downloaded for the bots' browser. The registry is read with child processes here, before the
 * lookup, never with a synchronous spawn. */
export async function resolveCheckChrome(dataDir: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const named = env.OMB_CHROME_PATH?.trim() || env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
  if (named) return statSafe(named) ? resolve(named) : null;
  const drive = /^[A-Za-z]:/.exec(env.SYSTEMROOT ?? env.SystemRoot ?? "")?.[0];
  const programs = platform === "win32" && !env.ProgramFiles && drive ? { ProgramFiles: `${drive}\\Program Files`, "ProgramFiles(x86)": `${drive}\\Program Files (x86)` } : {};
  const values = new Map<string, string | null>();
  const keys = new Set<string>();
  if (platform === "win32") {
    await Promise.all([
      ...["HKLM", "HKCU"].map(async (hive) => {
        const out = await execText("reg", ["query", `${hive}\\${APP_PATHS}`, "/ve"]);
        values.set(`${hive}\\${APP_PATHS}`, out === null ? null : registryData(out, undefined));
      }),
      execText("reg", ["query", WINDOWS_POLICIES]).then((out) => { if (out !== null) keys.add(WINDOWS_POLICIES); }),
    ]);
  }
  const base = chromeHost({ dataDir, env: { ...env, ...programs }, platform });
  const host: ChromeHost = {
    ...base,
    registryValue: (key, name) => (name === undefined ? values.get(key) ?? null : null),
    registryKeyExists: (key) => keys.has(key),
    // LaunchServices is asked only on a Mac, through osascript; the usual install paths are enough for a check.
    appForBundleId: () => null,
  };
  const installed = installedGoogleChrome(host);
  if (installed && !chromePolicyManaged(host)) return installed;
  const own = agentBrowserChrome(host);
  if (own && !isHeadlessShell(own)) return own;
  const pin = chromeForTestingPin(platform, process.arch);
  const downloaded = pin ? chromeForTestingExecutable(dataDir, pin) : null;
  return downloaded && statSafe(downloaded) ? downloaded : null;
}

function statSafe(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** A run's leftovers: a crashed server's check Chrome (killed), its profiles, and round 2's profiles in the temp folder. */
export async function sweepPageChecks(dataDir: string, registry = new ProcessRegistry(browserRoot(dataDir)), now = Date.now()): Promise<void> {
  const root = browserRoot(dataDir);
  const temp = join(root, "temp");
  const processes = await listProcesses();
  if (processes) {
    const ours = (dir: string | null) => dir !== null && resolve(dir).startsWith(resolve(temp, PROFILE_PREFIX));
    for (const stray of strays({ processes, registered: registry.list(), root, alive: processAlive })) {
      if (ours(userDataDirOf(stray))) await killProcessTree(stray.pid).catch(() => {});
    }
    const inUse = new Set([
      ...processes.filter((listed) => isBrowserProcess(listed) && processAlive(listed.pid)).map((listed) => resolve(userDataDirOf(listed)!)),
      ...registry.list().filter((entry) => processAlive(entry.ownerPid)).map((entry) => resolve(entry.userDataDir)),
    ]);
    for (const name of listDir(temp)) {
      const dir = join(temp, name);
      if (!name.startsWith(PROFILE_PREFIX) || registry.reserved(join(dir, "profile"))) continue;
      if (inUse.has(resolve(dir, "profile")) || inUse.has(resolve(dir))) continue;
      await removeTempDir(dir).catch(() => {});
    }
  }
  for (const name of listDir(tmpdir())) {
    if (!name.startsWith(LEGACY_TMP_PREFIX)) continue;
    const dir = join(tmpdir(), name);
    try { if (now - statSync(dir).mtimeMs < STALE_MS) continue; } catch { continue; }
    await removeTempDir(dir).catch(() => {});
  }
}

function listDir(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

interface Running {
  connection: CdpConnection;
  notes: DrawNotes | null;
  close(): Promise<void>;
}

interface Job {
  run(): Promise<void>;
  /** Fails a job that never started: its deadline passed in the queue, or Chrome is closing. */
  drop(error: Error): void;
}

export class PageCheckBusy extends Error {}

export function createPageChrome(options: PageChromeOptions): PageChrome {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const idleMs = options.idleMs ?? ((options.totalMemory ?? totalmem()) <= WARM_MIN_MEMORY ? 0 : PAGE_CHROME_IDLE_MS);
  const queueMax = options.queueMax ?? PAGE_CHECK_QUEUE;
  const launch = options.launch ?? launchChrome;
  const gateFor = options.gate ?? openCheckGate;
  const registry = new ProcessRegistry(browserRoot(options.dataDir));
  /** The Chrome found, kept until `until`: for good once found, NOT_FOUND_TTL_MS when none was. */
  let executable: { until: number; path: Promise<string | null> } | null = null;
  const queue: Job[] = [];
  let busy = false;
  let closed = false;
  let running: Promise<Running> | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let failedUntil = 0;
  let lastFailure: Error | null = null;

  const swept = options.sweepAtStart === false ? Promise.resolve() : sweepPageChecks(options.dataDir, registry).catch(() => {});

  const find = (): Promise<string | null> => {
    if (executable && now() < executable.until) return executable.path;
    const path = (options.resolve ? options.resolve() : resolveCheckChrome(options.dataDir, env)).catch(() => null);
    const entry = { until: Infinity, path };
    executable = entry;
    void path.then((found) => { if (!found) entry.until = now() + NOT_FOUND_TTL_MS; });
    return path;
  };

  const start = (): Promise<Running> => {
    if (running) return running;
    if (now() < failedUntil && lastFailure) return Promise.reject(lastFailure);
    const started = (async () => {
      await swept;
      const executablePath = await find();
      if (!executablePath) throw new Error("this computer has no Chrome to draw the page in");
      const temp = join(browserRoot(options.dataDir), "temp");
      mkdirSync(temp, { recursive: true, mode: 0o700 });
      const dir = join(temp, `${PROFILE_PREFIX}${randomBytes(6).toString("hex")}`);
      const userDataDir = join(dir, "profile");
      const release = registry.reserve(userDataDir);
      const box: { notes: DrawNotes | null } = { notes: null };
      let gate: EgressGate | null = null;
      try {
        gate = await gateFor((target, reason) => {
          const text = `${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port} (${reason})`;
          if (box.notes && box.notes.blocked.length < 20 && !box.notes.blocked.includes(text)) box.notes.blocked.push(text);
        });
        const launchOptions: LaunchOptions = {
          executablePath, userDataDir, mode: "headless", egressPort: gate.port,
          host: process.platform === "linux" ? "server" : "desktop", sandbox: !sandboxDisabled(env), handshakeTimeoutMs: 30_000,
          startUrl: "about:blank", registry, env,
        };
        // The bots' memory group (OMB_BROWSER_MEMORY_MAX, set up by a Cloud home's supervisor): Chrome is born in it.
        const group = process.platform === "linux" ? browserCgroupDir(env[BROWSER_CGROUP_ENV]) : null;
        let own: string | null = null;
        if (group) { try { own = ownCgroupDir(readFileSync("/proc/self/cgroup", "utf8")); } catch {} }
        const chrome = await (group && own ? spawnInCgroup(group, own, () => launch(launchOptions)) : launch(launchOptions));
        const connection = new CdpConnection(chrome.transport, { defaultTimeoutMs: CDP_TIMEOUT_MS, firstId: 1 });
        const opened = gate;
        let closing: Promise<void> | null = null;
        const close = () => closing ??= (async () => {
          await connection.root.send("Browser.close", {}, { timeoutMs: 3_000 }).catch(() => {});
          connection.close();
          await chrome.close(3_000).catch(() => chrome.kill());
          await opened.close().catch(() => {});
          await removeTempDir(dir).catch(() => {});
          release();
        })();
        // A Chrome that dies on its own is started again by the next draw.
        connection.onClose(() => { if (running === started) running = null; void close(); });
        failures = 0;
        return Object.assign(box, { connection, close });
      } catch (error) {
        await gate?.close().catch(() => {});
        await removeTempDir(dir).catch(() => {});
        release();
        failures += 1;
        failedUntil = now() + Math.min(LAUNCH_BACKOFF_MAX_MS, LAUNCH_BACKOFF_MS * 2 ** (failures - 1));
        lastFailure = error instanceof Error ? error : new Error(String(error));
        throw error;
      }
    })();
    running = started;
    started.catch(() => { if (running === started) running = null; });
    return started;
  };

  const stop = async () => {
    const was = running;
    running = null;
    if (idle) clearTimeout(idle);
    idle = undefined;
    if (was) await was.then((chrome) => chrome.close(), () => {});
  };

  const armIdle = () => {
    if (idle) clearTimeout(idle);
    if (idleMs <= 0) return void stop();
    idle = setTimeout(() => { if (!busy) void stop(); }, idleMs);
    idle.unref?.();
  };

  const pump = () => {
    if (busy) return;
    const job = queue.shift();
    if (!job) return armIdle();
    busy = true;
    if (idle) clearTimeout(idle);
    void job.run().finally(() => { busy = false; pump(); });
  };

  /** Frames of other processes (a sandboxed frame may get its own) are held at their start until they follow the same rules. */
  const guard = async (session: CdpSession): Promise<void> => {
    session.on("Fetch.requestPaused", (params) => {
      const request = params.request as { url?: string } | undefined;
      const url = typeof request?.url === "string" ? request.url : "";
      const refusal = refusedLoad(url, typeof params.resourceType === "string" ? params.resourceType : "");
      const requestId = params.requestId;
      if (refusal) {
        const notes = runningNotes();
        const shown = url.length > 120 ? `${url.slice(0, 117)}...` : url;
        if (notes && notes.blocked.length < 20) notes.blocked.push(`${shown} (${refusal})`);
        void session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
      } else {
        void session.send("Fetch.continueRequest", { requestId }).catch(() => {});
      }
    });
    session.on("Target.attachedToTarget", (params) => {
      const child = typeof params.sessionId === "string" ? connectionOf(session)?.session(params.sessionId) : undefined;
      if (!child) return;
      void (async () => {
        if (child.kind === "page" || child.kind === "frame") await guard(child).catch(() => {});
        await child.send("Runtime.runIfWaitingForDebugger").catch(() => {});
      })();
    });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    await session.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  };

  let current: Running | null = null;
  const runningNotes = () => current?.notes ?? null;
  const connectionOf = (_session: CdpSession) => current?.connection;

  const drawOnce = async <T>(deadline: number, limitMs: number, draw: (page: DrawPage, notes: DrawNotes) => Promise<T>): Promise<T> => {
    let late = false;
    let limit: ReturnType<typeof setTimeout> | undefined;
    // At the deadline Chrome is closed and the check fails then, whatever its draw is waiting on.
    const expired = new Promise<never>((_, reject) => {
      limit = setTimeout(() => { late = true; void stop(); reject(new Error("late")); }, Math.max(0, deadline - now()));
    });
    expired.catch(() => {});
    let contextId: string | undefined;
    let chrome: Running | undefined;
    const work = async (): Promise<T> => {
      chrome = await start();
      if (late) throw new Error("late");
      current = chrome;
      const notes: DrawNotes = { blocked: [] };
      chrome.notes = notes;
      const { connection } = chrome;
      ({ browserContextId: contextId } = await connection.root.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true }));
      const { targetId } = await connection.root.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId: contextId });
      const { sessionId } = await connection.root.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const page = connection.session(sessionId);
      if (!page) throw new Error("Chrome opened no page to draw in.");
      await page.send("Page.enable");
      await guard(page);
      return await draw(page, notes);
    };
    try {
      const working = work();
      working.catch(() => {});
      return await Promise.race([working, expired]);
    } catch (error) {
      if (late) throw new Error(`the page took longer than ${limitMs / 1000}s to draw`);
      throw error;
    } finally {
      clearTimeout(limit);
      const used = chrome as Running | undefined;
      if (used) used.notes = null;
      current = null;
      if (contextId && used && running) await used.connection.root.send("Target.disposeBrowserContext", { browserContextId: contextId }, { timeoutMs: 3_000 }).catch(() => {});
    }
  };

  return {
    available: async () => (await find()) !== null,
    draw: (limitMs, draw) => new Promise((resolveDraw, reject) => {
      if (closed) return reject(new Error("page checks have stopped"));
      if (queue.length >= queueMax) return reject(new PageCheckBusy("too many pages are being checked right now; show it without check, or try again shortly"));
      const deadline = now() + limitMs;
      let started = false;
      const job: Job = {
        run: () => { started = true; clearTimeout(waiting); return drawOnce(deadline, limitMs, draw).then(resolveDraw, reject); },
        drop: (error) => { const at = queue.indexOf(job); if (at !== -1) queue.splice(at, 1); reject(error); },
      };
      const waiting = setTimeout(() => { if (!started) job.drop(new Error(`the page waited longer than ${limitMs / 1000}s to be drawn`)); }, limitMs);
      waiting.unref?.();
      queue.push(job);
      pump();
    }),
    close: async () => {
      closed = true;
      for (const job of queue.splice(0)) job.drop(new Error("page checks have stopped"));
      await stop();
    },
  };
}
