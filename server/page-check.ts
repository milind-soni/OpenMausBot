// A bot's page drawn once in a headless Chrome of its own, the way it will sit in the reply, before anyone sees it:
// a picture, the height its content takes, what it wrote to the console, and whether its height follows the frame.
// Ported from T3 Code (MIT), apps/server/src/htmlRender/HtmlRender.ts `preview` at aadf2c57, on OMB's own Chrome.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSP_META_PREFIX } from "../shared/app-frame/document.ts";
import { APP_ON_CHAT_VARIABLES, APP_THEME_VARIABLES, resolveThemeVariables, STOCK_SKIN_TOKENS } from "../shared/app-frame/theme-variables.ts";
import { CdpConnection } from "./browser/cdp/connection.ts";
import { sandboxDisabled } from "./browser/chrome/host-setup.ts";
import { FIRST_START_MS, launchChrome } from "./browser/chrome/launch.ts";
import { agentBrowserChrome, chromeHost, installedGoogleChrome } from "./browser/chrome/resolve.ts";
import { removeTempDir } from "./testing/cleanup.ts";

export const PAGE_CHECK_WIDTHS = { reply: 728, phone: 390, min: 240, max: 1600 } as const;
/** The tallest picture sent back; a taller page is cut there and says so. */
const PICTURE_MAX_HEIGHT = 4_000;
/** A page whose height still grows by more than this when its frame is made as tall as it is follows the frame. */
const LOOP_SLACK = 2;
const SETTLE_MS = 400;
const LOAD_TIMEOUT_MS = 15_000;
/** The longest one check may take, Chrome's start included; then its Chrome is closed and the check fails. */
const CHECK_LIMIT_MS = 60_000;
/** Console lines kept per check, errors counted apart so a chatty page cannot push its error out. */
const CONSOLE_LINES = { other: 40, errors: 20 } as const;

export interface PageConsoleLine { level: "log" | "info" | "warning" | "error"; text: string }

/** A script error in the document itself carries the document's line. */
type RecordedLine = PageConsoleLine & { line?: number };

const lineCount = (text: string) => text.split("\n").length;

/** A line of the checked document as a line of the bot's own HTML; none when the error is outside it or the HTML
 * was rewritten on its way into the document (a jsx page). */
export function sourceLine(document: string, source: string | undefined, line: number | undefined): number | undefined {
  if (!source || !line) return undefined;
  const at = document.indexOf(source);
  if (at < 0) return undefined;
  const own = line - lineCount(document.slice(0, at)) + 1;
  return own >= 1 && own <= lineCount(source) ? own : undefined;
}

export interface PageCheck {
  width: number;
  contentHeight: number;
  /** The page's height grew when its frame grew to it: shown in the reply it would grow forever. */
  loops: boolean;
  console: PageConsoleLine[];
  png: string;
  /** The picture stops at PICTURE_MAX_HEIGHT. */
  cut: boolean;
}

/** Runs first in the checked copy only: OMB's driver never turns on the Runtime domain, so the page reports its own
 * console and errors into a global the check reads back. */
const RECORDER = `<script>(function(){var l=window.__ombCheck=[],n={e:0,o:0};function p(x){var e=x.level==="error";if(e?n.e<${CONSOLE_LINES.errors}:n.o<${CONSOLE_LINES.other}){e?n.e++:n.o++;l.push(x)}}function s(v){try{return typeof v==="string"?v:v instanceof Error?String(v.stack||v):JSON.stringify(v)}catch(e){return String(v)}}["log","info","warn","error"].forEach(function(k){var o=console[k];console[k]=function(){p({level:k==="warn"?"warning":k,text:Array.prototype.map.call(arguments,s).join(" ").slice(0,500)});return o.apply(console,arguments)}});addEventListener("error",function(e){p({level:"error",text:e.message||"Error",line:e.filename===location.href&&e.lineno||undefined})});addEventListener("unhandledrejection",function(e){p({level:"error",text:"Unhandled rejection: "+s(e.reason)})});document.addEventListener("securitypolicyviolation",function(e){p({level:"error",text:"Blocked by the page sandbox: "+e.blockedURI})})})();</script>`;

/** After the CSP meta and before anything of the page's, so it sees the page's first error; the stock skin's variables,
 * on the chat's ground, as the reply's host context would give them. */
export function withRecorder(srcdoc: string, theme: "light" | "dark" = "dark"): string {
  const meta = srcdoc.startsWith(CSP_META_PREFIX) ? srcdoc.indexOf("\">", CSP_META_PREFIX.length) + 2 : 0;
  const tokens: Record<string, string> = STOCK_SKIN_TOKENS[theme];
  const lookup = (token: string) => tokens[token] ?? "";
  const variables = { ...resolveThemeVariables(lookup, APP_THEME_VARIABLES), ...resolveThemeVariables(lookup, APP_ON_CHAT_VARIABLES) };
  const declarations = Object.entries(variables).map(([name, value]) => `${name}:${value}`).join(";");
  const skin = `<style>:root:root{color-scheme:${theme};${declarations}}:where(html){background:${tokens["--color-app"]}}</style>`;
  return srcdoc.slice(0, meta) + RECORDER + skin + srcdoc.slice(meta);
}

/** The bots' browser's named Chrome, else the installed Google Chrome, else the one agent-browser unpacked. A Windows
 * environment without ProgramFiles (a service, a sealed test server) looks on the system drive. */
export function pageCheckChrome(dataDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env.OMB_CHROME_PATH?.trim();
  if (named && existsSync(named)) return named;
  const drive = /^[A-Za-z]:/.exec(env.SYSTEMROOT ?? env.SystemRoot ?? "")?.[0];
  const programs = process.platform === "win32" && !env.ProgramFiles && drive ? { ProgramFiles: `${drive}\\Program Files`, "ProgramFiles(x86)": `${drive}\\Program Files (x86)` } : {};
  const host = chromeHost({ dataDir, env: { ...env, ...programs } });
  return installedGoogleChrome(host) ?? agentBrowserChrome(host);
}

const evaluate = async <T>(page: ReturnType<CdpConnection["session"]> & object, expression: string): Promise<T> => {
  const answer = await page.send<{ result?: { value?: T } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, { pageWorld: true });
  return answer.result?.value as T;
};

const HEIGHT = "Math.ceil(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0))";

export async function checkPage(input: {
  executablePath: string; srcdoc: string; width: number; theme: "light" | "dark";
  /** The HTML the bot wrote, as it sits in `srcdoc`, so an error's line is counted in it. */
  source?: string;
}): Promise<PageCheck> {
  const checked = withRecorder(input.srcdoc, input.theme);
  const dir = mkdtempSync(join(tmpdir(), "omb-page-check-"));
  let chrome: Awaited<ReturnType<typeof launchChrome>> | undefined;
  let connection: CdpConnection | undefined;
  let late = false;
  const limit = setTimeout(() => {
    late = true;
    connection?.close();
    void chrome?.kill();
  }, CHECK_LIMIT_MS);
  try {
    chrome = await launchChrome({
      executablePath: input.executablePath, userDataDir: join(dir, "profile"), mode: "headless",
      host: process.platform === "linux" ? "server" : "desktop", sandbox: !sandboxDisabled(process.env), handshakeTimeoutMs: Math.min(FIRST_START_MS, CHECK_LIMIT_MS),
      startUrl: "about:blank",
    });
    if (late) throw new Error("Chrome started too late");
    connection = new CdpConnection(chrome.transport, { defaultTimeoutMs: LOAD_TIMEOUT_MS, firstId: 1 });
    let targetId: string | undefined;
    for (let tries = 0; !targetId && tries < 200; tries++) {
      const { targetInfos } = await connection.root.send<{ targetInfos: Array<{ targetId: string; type: string }> }>("Target.getTargets");
      targetId = targetInfos.find((info) => info.type === "page")?.targetId;
      if (!targetId) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!targetId) throw new Error("Chrome opened no page to draw in.");
    const { sessionId } = await connection.root.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const page = connection.session(sessionId)!;
    await page.send("Page.enable");
    const metrics = (height: number) => page.send("Emulation.setDeviceMetricsOverride", { width: input.width, height, deviceScaleFactor: 1, mobile: false });
    await metrics(80);
    const loaded = page.waitFor("Page.loadEventFired", { timeoutMs: LOAD_TIMEOUT_MS });
    await page.send("Page.navigate", { url: `data:text/html;charset=utf-8;base64,${Buffer.from(checked).toString("base64")}` });
    await loaded;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    const contentHeight = await evaluate<number>(page, HEIGHT);
    await metrics(Math.max(80, Math.min(contentHeight, PICTURE_MAX_HEIGHT)));
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS / 2));
    const grown = await evaluate<number>(page, HEIGHT);
    const loops = contentHeight < PICTURE_MAX_HEIGHT && grown > contentHeight + LOOP_SLACK;
    const shown = Math.max(80, Math.min(contentHeight, PICTURE_MAX_HEIGHT));
    const { data } = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: input.width, height: shown, scale: 1 } });
    const recorded = (await evaluate<RecordedLine[]>(page, `(window.__ombCheck || []).slice(0, ${CONSOLE_LINES.other + CONSOLE_LINES.errors})`)) ?? [];
    const lines = recorded.map(({ level, text, line }) => {
      const own = sourceLine(checked, input.source, line);
      return { level, text: own ? `${text} (line ${own})` : text };
    });
    return { width: input.width, contentHeight, loops, console: lines, png: data, cut: contentHeight > PICTURE_MAX_HEIGHT };
  } catch (error) {
    if (late) throw new Error(`the page took longer than ${CHECK_LIMIT_MS / 1000}s to draw`);
    throw error;
  } finally {
    clearTimeout(limit);
    if (connection) {
      await connection.root.send("Browser.close", {}, { timeoutMs: 5_000 }).catch(() => {});
      connection.close();
    }
    const started = chrome;
    if (started) await started.close(3_000).catch(() => started.kill());
    await removeTempDir(dir).catch(() => {});
  }
}

/** What stops a checked page from being shown, in the words the bot reads; null when it may be shown. */
export function pageCheckRefusal(check: Pick<PageCheck, "loops" | "console">): string | null {
  if (check.loops) return "Its height follows the frame (a height:100% or viewport-height chain), so in the reply it would grow again and again. Let content set the height; give charts fixed pixel heights.";
  const errors = check.console.filter((line) => line.level === "error");
  if (errors.length) return `It logged ${errors.length === 1 ? "an error" : `${errors.length} errors`}: ${errors.slice(0, 3).map((line) => line.text).join(" | ")}. Fix it before you show it.`;
  return null;
}
