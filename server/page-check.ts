// A bot's page drawn once in a headless Chrome, in a sandboxed frame as it will sit in the reply, before anyone sees it:
// a picture, the height its content takes, what it wrote to the console, and whether its height follows the frame.
// Ported from T3 Code (MIT), apps/server/src/htmlRender/HtmlRender.ts `preview` at aadf2c57, on OMB's own Chrome; the
// Chrome's guards are in page-chrome.ts.
import { CSP_META_PREFIX } from "../shared/app-frame/document.ts";
import { APP_ON_CHAT_VARIABLES, APP_THEME_VARIABLES, resolveThemeVariables, STOCK_SKIN_TOKENS } from "../shared/app-frame/theme-variables.ts";
import type { DrawPage, PageChrome } from "./page-chrome.ts";

export const PAGE_CHECK_WIDTHS = { reply: 728, phone: 390, min: 240, max: 1600 } as const;
/** The tallest picture sent back; a taller page is cut there and says so. */
const PICTURE_MAX_HEIGHT = 4_000;
/** A page whose height still grows by more than this when its frame is made as tall as it is follows the frame. */
const LOOP_SLACK = 2;
const SETTLE_MS = 400;
const LOAD_TIMEOUT_MS = 15_000;
/** The longest one check may take from when it is asked for, its wait and Chrome's start included; then its Chrome is
 * closed and the check fails. */
export const CHECK_LIMIT_MS = 45_000;
/** The longest the page may take to answer the check's question about itself (a page busy in a loop never does). */
const ASK_MS = 5_000;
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

/** Runs first in the checked copy only: OMB's driver never turns on the Runtime domain, so the page keeps its own
 * console and errors, and its height as the reply's helper reports it, and hands them to the host frame when asked. */
const RECORDER = `<script>(function(){var l=window.__ombCheck=[],n={e:0,o:0};function p(x){var e=x.level==="error";if(e?n.e<${CONSOLE_LINES.errors}:n.o<${CONSOLE_LINES.other}){e?n.e++:n.o++;l.push(x)}}function s(v){try{return typeof v==="string"?v:v instanceof Error?String(v.stack||v):JSON.stringify(v)}catch(e){return String(v)}}["log","info","warn","error"].forEach(function(k){var o=console[k];console[k]=function(){p({level:k==="warn"?"warning":k,text:Array.prototype.map.call(arguments,s).join(" ").slice(0,500)});return o.apply(console,arguments)}});addEventListener("error",function(e){p({level:"error",text:e.message||"Error",line:e.filename===location.href&&e.lineno||undefined})});addEventListener("unhandledrejection",function(e){p({level:"error",text:"Unhandled rejection: "+s(e.reason)})});document.addEventListener("securitypolicyviolation",function(e){p({level:"error",text:"Blocked by the page sandbox: "+e.blockedURI})});addEventListener("message",function(e){if(e.source!==parent||e.data!=="omb-check")return;var h=0;try{var b=[document.documentElement,document.body].filter(Boolean),c=b.map(function(x){return x.style.cssText});b.forEach(function(x){x.style.setProperty("height","max-content","important");x.style.setProperty("min-height","0","important");x.style.setProperty("max-height","none","important")});h=Math.ceil(document.documentElement.getBoundingClientRect().height);b.forEach(function(x,i){x.style.cssText=c[i]})}catch(x){}parent.postMessage({omb:"check",height:h,lines:l.slice(0,${CONSOLE_LINES.other + CONSOLE_LINES.errors})},"*")})})();</script>`;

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

const evaluate = async <T>(page: DrawPage, expression: string): Promise<T> => {
  const answer = await page.send<{ result?: { value?: T } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, { pageWorld: true });
  return answer.result?.value as T;
};

/** The host the page is drawn in: the reply's own frame, sandboxed to scripts alone (an opaque origin; no top
 * navigation, popups or forms), at the width asked, with the chat's ground behind it. */
export function checkHost(srcdoc: string, theme: "light" | "dark"): string {
  const ground = STOCK_SKIN_TOKENS[theme]["--color-app"] ?? (theme === "light" ? "#fff" : "#000");
  const attribute = srcdoc.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const ask = `window.__ombAsk=function(){var f=document.getElementById("f");return new Promise(function(r){var t=setTimeout(function(){r(null)},${ASK_MS});addEventListener("message",function m(e){if(e.source!==f.contentWindow||!e.data||e.data.omb!=="check")return;removeEventListener("message",m);clearTimeout(t);r(e.data)});f.contentWindow.postMessage("omb-check","*")})}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;background:${ground};color-scheme:${theme}}iframe{display:block;border:0;width:100%;height:80px}</style></head><body><iframe id="f" sandbox="allow-scripts" srcdoc="${attribute}"></iframe><script>${ask}</script></body></html>`;
}

interface Answer { height: number; lines: RecordedLine[] }

const ask = async (page: DrawPage): Promise<Answer> => {
  const answer = await evaluate<Answer | null>(page, "window.__ombAsk()");
  if (!answer || typeof answer.height !== "number") throw new Error(`the page did not answer within ${ASK_MS / 1000}s (is a script stuck in a loop?)`);
  return { height: answer.height, lines: Array.isArray(answer.lines) ? answer.lines : [] };
};

const frameHeight = (page: DrawPage, height: number) => evaluate(page, `void (document.getElementById("f").style.height = "${Math.round(height)}px")`);

/** The phone widths: drawn as a phone, so a page's own phone layout applies. */
const mobileAt = (width: number) => width <= 430;

const metricsAt = (page: DrawPage, width: number, height = 80) =>
  page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: mobileAt(width) });

const loadInto = async (page: DrawPage, html: string, width: number) => {
  await metricsAt(page, width);
  // Watched before the navigation, and settled either way, so a draw that fails first leaves nothing unhandled.
  const loaded = page.waitFor("Page.loadEventFired", { timeoutMs: LOAD_TIMEOUT_MS });
  loaded.catch(() => {});
  const navigated = page.send("Page.navigate", { url: `data:text/html;charset=utf-8;base64,${Buffer.from(html).toString("base64")}` });
  navigated.catch(() => {});
  await navigated;
  await loaded;
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
};

export async function checkPage(input: {
  chrome: PageChrome; srcdoc: string; width: number; theme: "light" | "dark";
  /** The HTML the bot wrote, as it sits in `srcdoc`, so an error's line is counted in it. */
  source?: string;
  limitMs?: number;
}): Promise<PageCheck> {
  const checked = withRecorder(input.srcdoc, input.theme);
  return input.chrome.draw(input.limitMs ?? CHECK_LIMIT_MS, async (page, notes) => {
    await loadInto(page, checkHost(checked, input.theme), input.width);
    const first = await ask(page).catch(async (error: unknown) => {
      // A page that tried to leave its own document no longer answers: that is the finding.
      const left = notes.blocked.find((entry) => entry.endsWith("(navigation)"));
      if (!left) throw error;
      return null;
    });
    if (!first) {
      const { data } = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: input.width, height: 80, scale: 1 } });
      const left = notes.blocked.find((entry) => entry.endsWith("(navigation)"))!.replace(/ (navigation)$/, "");
      return { width: input.width, contentHeight: 0, loops: false, png: data, cut: false,
        console: [{ level: "error", text: `It tried to leave its own document for ${left}; a page in the reply stays on its own document (open links in a new tab with target=_blank)` }] };
    }
    const contentHeight = first.height;
    // The frame made as tall as its page, as the reply's is: a page whose height follows its frame grows again.
    const shown = Math.max(80, Math.min(contentHeight, PICTURE_MAX_HEIGHT));
    await metricsAt(page, input.width, shown);
    await frameHeight(page, shown);
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS / 2));
    const grown = (await ask(page)).height;
    const loops = contentHeight < PICTURE_MAX_HEIGHT && grown > contentHeight + LOOP_SLACK;
    const { data } = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: input.width, height: shown, scale: 1 } });
    const recorded = (await ask(page)).lines;
    const lines: PageConsoleLine[] = recorded.map(({ level, text, line }) => {
      const own = sourceLine(checked, input.source, line);
      return { level, text: own ? `${text} (line ${own})` : text };
    });
    if (notes.blocked.length) lines.push({ level: "warning", text: `Blocked (a page in the reply cannot reach these either): ${notes.blocked.slice(0, 5).join(", ")}` });
    return { width: input.width, contentHeight, loops, console: lines, png: data, cut: contentHeight > PICTURE_MAX_HEIGHT };
  });
}

/** What stops a checked page from being shown, in the words the bot reads; null when it may be shown. */
export function pageCheckRefusal(check: Pick<PageCheck, "loops" | "console">): string | null {
  if (check.loops) return "Its height follows the frame (a height:100% or viewport-height chain), so in the reply it would grow again and again. Let content set the height; give charts fixed pixel heights.";
  const errors = check.console.filter((line) => line.level === "error");
  if (errors.length) return `It logged ${errors.length === 1 ? "an error" : `${errors.length} errors`}: ${errors.slice(0, 3).map((line) => line.text).join(" | ")}. Fix it before you show it.`;
  return null;
}
