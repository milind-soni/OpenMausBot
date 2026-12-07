// One headless Chrome kept warm for drawing bots' pages (checks and the heights a page in the reply opens at): started
// on first use, closed once nothing has been drawn for PAGE_CHROME_IDLE_MS, started again on the next. Draws run one at
// a time, a bot waiting on its check before any background measure. Each draw gets fresh tabs, closed after it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CdpConnection, type CdpSession } from "./browser/cdp/connection.ts";
import { sandboxDisabled } from "./browser/chrome/host-setup.ts";
import { FIRST_START_MS, launchChrome } from "./browser/chrome/launch.ts";
import { removeTempDir } from "./testing/cleanup.ts";

export type DrawPage = CdpSession;
/** "now": someone is waiting on it (a check). "later": nobody is (a measure that missed its budget). */
export type DrawPriority = "now" | "later";
/** Opens one more tab for the draw; every tab it opened is closed when the draw ends. */
export type OpenPage = () => Promise<DrawPage>;

export const PAGE_CHROME_IDLE_MS = 120_000;
const CDP_TIMEOUT_MS = 15_000;

interface Job { run(): Promise<void> }

export interface PageChrome {
  draw<T>(priority: DrawPriority, limitMs: number, draw: (open: OpenPage) => Promise<T>): Promise<T>;
  /** Starts Chrome now if it is not running, so the next draw does not wait for it. */
  warm(): void;
  close(): Promise<void>;
}

interface Running {
  connection: CdpConnection;
  close(): Promise<void>;
}

export function createPageChrome(executablePath: string, options: { idleMs?: number } = {}): PageChrome {
  const idleMs = options.idleMs ?? PAGE_CHROME_IDLE_MS;
  const queues: Record<DrawPriority, Job[]> = { now: [], later: [] };
  let busy = false;
  let running: Promise<Running> | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const start = (): Promise<Running> => {
    if (running) return running;
    const started = (async () => {
      const dir = mkdtempSync(join(tmpdir(), "omb-page-check-"));
      try {
        const chrome = await launchChrome({
          executablePath, userDataDir: join(dir, "profile"), mode: "headless",
          host: process.platform === "linux" ? "server" : "desktop", sandbox: !sandboxDisabled(process.env), handshakeTimeoutMs: FIRST_START_MS,
          startUrl: "about:blank",
        });
        const connection = new CdpConnection(chrome.transport, { defaultTimeoutMs: CDP_TIMEOUT_MS, firstId: 1 });
        let closing: Promise<void> | null = null;
        const close = () => closing ??= (async () => {
          await connection.root.send("Browser.close", {}, { timeoutMs: 3_000 }).catch(() => {});
          connection.close();
          await chrome.close(3_000).catch(() => chrome.kill());
          await removeTempDir(dir).catch(() => {});
        })();
        // A Chrome that dies on its own is started again by the next draw.
        connection.onClose(() => { if (running === started) running = null; void close(); });
        return { connection, close };
      } catch (error) {
        await removeTempDir(dir).catch(() => {});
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
    idle = setTimeout(() => { if (!busy) void stop(); }, idleMs);
    idle.unref?.();
  };

  const pump = () => {
    if (busy) return;
    const job = queues.now.shift() ?? queues.later.shift();
    if (!job) return armIdle();
    busy = true;
    if (idle) clearTimeout(idle);
    void job.run().finally(() => { busy = false; pump(); });
  };

  const drawOnce = async <T>(limitMs: number, draw: (open: OpenPage) => Promise<T>): Promise<T> => {
    const chrome = await start();
    const { connection } = chrome;
    const targets: string[] = [];
    let late = false;
    const limit = setTimeout(() => { late = true; void stop(); }, limitMs);
    const open: OpenPage = async () => {
      const { targetId } = await connection.root.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      targets.push(targetId);
      const { sessionId } = await connection.root.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const page = connection.session(sessionId);
      if (!page) throw new Error("Chrome opened no page to draw in.");
      await page.send("Page.enable");
      return page;
    };
    try {
      return await draw(open);
    } catch (error) {
      if (late) throw new Error(`the page took longer than ${limitMs / 1000}s to draw`);
      throw error;
    } finally {
      clearTimeout(limit);
      await Promise.all(targets.map((targetId) => connection.root.send("Target.closeTarget", { targetId }, { timeoutMs: 3_000 }).catch(() => {})));
    }
  };

  return {
    draw: (priority, limitMs, draw) => new Promise((resolve, reject) => {
      queues[priority].push({ run: () => drawOnce(limitMs, draw).then(resolve, reject) });
      pump();
    }),
    warm: () => { void start().then(() => { if (!busy) armIdle(); }, () => {}); },
    close: stop,
  };
}

const shared = new Map<string, PageChrome>();

/** The one warm Chrome for this executable. */
export function sharedPageChrome(executablePath: string): PageChrome {
  let chrome = shared.get(executablePath);
  if (!chrome) shared.set(executablePath, chrome = createPageChrome(executablePath));
  return chrome;
}

export async function closePageChromes(): Promise<void> {
  const all = [...shared.values()];
  shared.clear();
  await Promise.all(all.map((chrome) => chrome.close()));
}
