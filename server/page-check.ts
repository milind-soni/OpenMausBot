// A bot's page drawn once in a headless Chrome of its own, the way it will sit in the reply, before anyone sees it:
// a picture, the height its content takes, what it wrote to the console, and whether its height follows the frame.
// Ported from T3 Code (MIT), apps/server/src/htmlRender/HtmlRender.ts `preview` at aadf2c57, on OMB's own Chrome.
import { existsSync } from "node:fs";

import { CSP_META_PREFIX } from "../shared/app-frame/document.ts";
import { APP_ON_CHAT_VARIABLES, APP_THEME_VARIABLES, resolveThemeVariables, STOCK_SKIN_TOKENS } from "../shared/app-frame/theme-variables.ts";
import { agentBrowserChrome, chromeHost, installedGoogleChrome } from "./browser/chrome/resolve.ts";
import { sharedPageChrome, type DrawPage, type PageChrome } from "./page-chrome.ts";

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
  // Drawn as a phone at phone widths, laid out at the frame's own width as the reply's frame is (no 980 px page, no text
  // autosizing).
  const skin = `<meta name="viewport" content="width=device-width,initial-scale=1"><style>:root:root{color-scheme:${theme};${declarations}}:where(html){background:${tokens["--color-app"]}}</style>`;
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

const evaluate = async <T>(page: DrawPage, expression: string): Promise<T> => {
  const answer = await page.send<{ result?: { value?: T } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, { pageWorld: true });
  return answer.result?.value as T;
};

const HEIGHT = "Math.ceil(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0))";

/** The phone widths: drawn as a phone, so a page's own phone layout applies. */
const mobileAt = (width: number) => width <= 430;

const metricsAt = (page: DrawPage, width: number, height = 80) =>
  page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: mobileAt(width) });

const loadInto = async (page: DrawPage, html: string, width: number, settleMs = SETTLE_MS) => {
  await metricsAt(page, width);
  const loaded = page.waitFor("Page.loadEventFired", { timeoutMs: LOAD_TIMEOUT_MS });
  await page.send("Page.navigate", { url: `data:text/html;charset=utf-8;base64,${Buffer.from(html).toString("base64")}` });
  await loaded;
  if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
};

export async function checkPage(input: {
  executablePath: string; srcdoc: string; width: number; theme: "light" | "dark";
  /** The HTML the bot wrote, as it sits in `srcdoc`, so an error's line is counted in it. */
  source?: string;
  /** The warm Chrome to draw in; the shared one for executablePath by default. */
  chrome?: PageChrome;
}): Promise<PageCheck> {
  const checked = withRecorder(input.srcdoc, input.theme);
  return (input.chrome ?? sharedPageChrome(input.executablePath)).draw("now", CHECK_LIMIT_MS, async (open) => {
    const page = await open();
    const metrics = (height: number) => metricsAt(page, input.width, height);
    await loadInto(page, checked, input.width);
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
  });
}

/** The widths a page in the reply is measured at before it is shown, phone to the widest reply. T3 Code measures at
 * these too (HTML_RENDER_MEASURE_WIDTHS, MIT), so a frame opens at its page's height for its width, before the page
 * has loaded: nothing under it moves when it arrives. 760 is the reply column's own width on a desktop, where a page
 * between two measured widths could be a pixel off. */
export const PAGE_MEASURE_WIDTHS = [320, 375, 430, 520, 640, 728, 760, 860] as const;
/** The longest one measure may take, a Chrome start included. */
export const PAGE_MEASURE_LIMIT_MS = 8_000;
/** The height the page's helper will report in the reply: the document's own box with its height freed, rounded up
 * (scrollHeight rounds, so a 207.4 px page would open a pixel short and then grow). */
const REPORTED_HEIGHT = `(() => { const boxes = [document.documentElement, document.body].filter(Boolean); const saved = boxes.map((b) => b.style.cssText);
  for (const b of boxes) { b.style.setProperty("height", "max-content", "important"); b.style.setProperty("min-height", "0", "important"); b.style.setProperty("max-height", "none", "important"); }
  const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
  boxes.forEach((b, i) => { b.style.cssText = saved[i]; });
  return height; })()`;
/** Once loaded: fonts in, then two frames, so what is measured is what is drawn. */
const DRAWN_HEIGHT = `document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(${REPORTED_HEIGHT})))))`;

/** The page's content height at each width, as [width, height] pairs, smallest width first: loaded once in one tab of
 * the warm Chrome (a background tab draws no frames), then made each width in turn, as the reply's frame is when the
 * window is resized. */
export async function measurePage(input: { executablePath: string; srcdoc: string; widths?: readonly number[]; chrome?: PageChrome; priority?: "now" | "later" }): Promise<Array<[number, number]>> {
  const widths = [...(input.widths ?? PAGE_MEASURE_WIDTHS)].sort((a, b) => a - b);
  const html = withRecorder(input.srcdoc, "dark");
  return (input.chrome ?? sharedPageChrome(input.executablePath)).draw(input.priority ?? "now", PAGE_MEASURE_LIMIT_MS, async (open) => {
    const page = await open();
    const heights: Array<[number, number]> = [];
    for (const [i, width] of widths.entries()) {
      if (i === 0) await loadInto(page, html, width, 0);
      else await metricsAt(page, width);
      heights.push([width, await evaluate<number>(page, DRAWN_HEIGHT)]);
    }
    return heights;
  });
}

/** What stops a checked page from being shown, in the words the bot reads; null when it may be shown. */
export function pageCheckRefusal(check: Pick<PageCheck, "loops" | "console">): string | null {
  if (check.loops) return "Its height follows the frame (a height:100% or viewport-height chain), so in the reply it would grow again and again. Let content set the height; give charts fixed pixel heights.";
  const errors = check.console.filter((line) => line.level === "error");
  if (errors.length) return `It logged ${errors.length === 1 ? "an error" : `${errors.length} errors`}: ${errors.slice(0, 3).map((line) => line.text).join(" | ")}. Fix it before you show it.`;
  return null;
}
