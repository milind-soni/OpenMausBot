// A bot's page drawn once in a headless Chrome, in a sandboxed frame as it will sit in the reply, before anyone sees it:
// a picture, the height its content takes, what it wrote to the console, and whether its height follows the frame.
import type { AppDocument } from "../shared/app.ts";
import { APP_FRAME_LIMITS } from "../shared/app-frame/bridge.ts";
import { CSP_META_PREFIX } from "../shared/app-frame/document.ts";
import { PAGE_IN_REPLY_MAX_HEIGHT, PAGE_IN_REPLY_START_HEIGHT } from "../shared/app-frame/page-rules.ts";
import { STOCK_SKIN_TOKENS } from "../shared/app-frame/theme-variables.ts";
import type { DrawPage, PageChrome } from "./page-chrome.ts";
import { createCheckBridge, NOT_IN_A_CHECK } from "./page-check-bridge.ts";

export const PAGE_CHECK_WIDTHS = { reply: 728, phone: 390, min: 240, max: 1600 } as const;
/** The shortest picture sent back, and the tallest; a taller page is cut there and says so. */
const PICTURE_HEIGHT = { min: 80, max: 4_000 } as const;
/** Grown by more than this when its frame is made as tall as it is, a page may be following the frame. */
const LOOP_SLACK = 2;
/** A page is looked at once it has asked its host for nothing this long, but no later than SETTLE_MAX_MS after its load. */
const SETTLE_MS = 400;
const SETTLE_MAX_MS = 3_000;
const LOAD_TIMEOUT_MS = 15_000;
/** The longest one check may take from when it is asked for, its wait and Chrome's start included; then its Chrome is
 * closed and the check fails. */
export const CHECK_LIMIT_MS = 45_000;
/** The longest the page may take to answer the check's question about itself (a page busy in a loop never does). */
const ASK_MS = 5_000;
/** How long the check waits for the page's next message before it asks again. */
const LISTEN_MS = 5_000;
/** What the page may leave unread: messages, and characters in all of them. One longer than that is dropped. */
const UNREAD = { messages: 200, chars: 1_000_000 } as const;
/** Console lines kept per check, errors counted apart so a chatty page cannot push its error out. */
const CONSOLE_LINES = { other: 40, errors: 20 } as const;
/** Characters kept of a console line. */
const CONSOLE_TEXT = 500;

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
  /** The page's height grew each time its frame grew to it: shown in the reply it would grow forever. */
  loops: boolean;
  console: PageConsoleLine[];
  png: string;
  /** The picture stops at PICTURE_HEIGHT.max. */
  cut: boolean;
}

/** Runs first in the checked copy only: OMB's driver never turns on the Runtime domain, so the page keeps its own
 * console and errors, and the height its content flows to, and hands them to the host frame when asked. */
const RECORDER = `<script>(function(){var l=window.__ombCheck=[],n={e:0,o:0};function p(x){var e=x.level==="error";if(e?n.e<${CONSOLE_LINES.errors}:n.o<${CONSOLE_LINES.other}){e?n.e++:n.o++;x.text=String(x.text).slice(0,${CONSOLE_TEXT});l.push(x)}}function s(v){try{return typeof v==="string"?v:v instanceof Error?String(v.stack||v):JSON.stringify(v)}catch(e){return String(v)}}["log","info","warn","error"].forEach(function(k){var o=console[k];console[k]=function(){p({level:k==="warn"?"warning":k,text:Array.prototype.map.call(arguments,s).join(" ")});return o.apply(console,arguments)}});addEventListener("error",function(e){p({level:"error",text:e.message||"Error",line:e.filename===location.href&&e.lineno||undefined})});addEventListener("unhandledrejection",function(e){p({level:"error",text:"Unhandled rejection: "+s(e.reason)})});document.addEventListener("securitypolicyviolation",function(e){p({level:"error",text:"Blocked by the page sandbox: "+e.blockedURI})});addEventListener("message",function(e){if(e.source!==parent||e.data!=="omb-check")return;var h=0;try{var b=[document.documentElement,document.body].filter(Boolean),c=b.map(function(x){return x.style.cssText});b.forEach(function(x){x.style.setProperty("height","max-content","important");x.style.setProperty("min-height","0","important");x.style.setProperty("max-height","none","important")});h=Math.ceil(document.documentElement.getBoundingClientRect().height);b.forEach(function(x,i){x.style.cssText=c[i]})}catch(x){}parent.postMessage({omb:"check",height:h,lines:l.slice(0,${CONSOLE_LINES.other + CONSOLE_LINES.errors})},"*")})})();</script>`;

/** After the CSP meta and before anything of the page's, so it sees the page's first error. The viewport is the frame's
 * own width at phone widths too, as in the reply: no 980 px page and no text autosizing. */
export function withRecorder(srcdoc: string): string {
  const meta = srcdoc.startsWith(CSP_META_PREFIX) ? srcdoc.indexOf("\">", CSP_META_PREFIX.length) + 2 : 0;
  return `${srcdoc.slice(0, meta)}${RECORDER}<meta name="viewport" content="width=device-width,initial-scale=1">${srcdoc.slice(meta)}`;
}

const evaluate = async <T>(page: DrawPage, expression: string): Promise<T> => {
  const answer = await page.send<{ result?: { value?: T } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, { pageWorld: true });
  return answer.result?.value as T;
};

/** Runs in the host before the frame exists, so it hears the page's first message: what the page posts waits here for
 * the check to fetch, and the recorder's answers go to whoever asked for one. */
const HOST = `(function(){var out=[],chars=0,next=null,asked=[];function frame(){return document.getElementById("f").contentWindow}function hand(){if(next&&out.length){var n=next;next=null;chars=0;n(out.splice(0))}}addEventListener("message",function(e){if(e.source!==frame())return;var t;try{t=JSON.stringify(e.data)}catch(x){return}if(typeof t!=="string"||t.length>${UNREAD.chars})return;if(e.data&&e.data.omb==="check"){asked.splice(0).forEach(function(r){r(e.data)});return}if(out.length<${UNREAD.messages}&&chars+t.length<=${UNREAD.chars}){out.push(t);chars+=t.length;hand()}});window.__ombNext=function(){return new Promise(function(r){next=r;setTimeout(function(){if(next===r){next=null;r([])}},${LISTEN_MS});hand()})};window.__ombPost=function(t){frame().postMessage(JSON.parse(t),"*")};window.__ombAsk=function(){return new Promise(function(r){asked.push(r);setTimeout(function(){r(null)},${ASK_MS});frame().postMessage("omb-check","*")})}})()`;

/** The host the page is drawn in: the reply's own frame, sandboxed to scripts alone (an opaque origin; no top
 * navigation, popups or forms), at the width asked, with the chat's ground behind it. */
export function checkHost(srcdoc: string, theme: "light" | "dark", height: number = PAGE_IN_REPLY_START_HEIGHT): string {
  const attribute = srcdoc.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;overflow:hidden;background:${STOCK_SKIN_TOKENS[theme]["--color-app"]};color-scheme:${theme}}iframe{display:block;border:0;width:100%;height:${height}px}</style><script>${HOST}</script></head><body><iframe id="f" sandbox="allow-scripts" srcdoc="${attribute}"></iframe></body></html>`;
}

interface Answer { height: number; lines: RecordedLine[] }

const ask = async (page: DrawPage): Promise<Answer> => {
  const answer = await evaluate<Answer | null>(page, "window.__ombAsk()");
  if (!answer || !Number.isFinite(answer.height)) throw new Error(`the page did not answer within ${ASK_MS / 1000}s (is a script stuck in a loop?)`);
  return { height: answer.height, lines: Array.isArray(answer.lines) ? answer.lines : [] };
};

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The phone widths: drawn as a phone, so a page's own phone layout applies. */
const mobileAt = (width: number) => width <= 430;

const metricsAt = (page: DrawPage, width: number, height: number) =>
  page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: mobileAt(width) });

const loadInto = async (page: DrawPage, html: string, width: number, height: number) => {
  await metricsAt(page, width, height);
  // Watched before the navigation, and settled either way, so a draw that fails first leaves nothing unhandled.
  const loaded = page.waitFor("Page.loadEventFired", { timeoutMs: LOAD_TIMEOUT_MS });
  loaded.catch(() => {});
  const navigated = page.send("Page.navigate", { url: `data:text/html;charset=utf-8;base64,${Buffer.from(html).toString("base64")}` });
  navigated.catch(() => {});
  await navigated;
  await loaded;
};

/** Answers the page as the reply's host would, until stopped. */
function answerPage(page: DrawPage, input: { doc: AppDocument; width: number; theme: "light" | "dark" }): {
  settled(): Promise<void>;
  /** The height the reply would give the page's frame, once the page has said its size. */
  height(): number | undefined;
  stop(): void;
} {
  const loaded = Date.now();
  let heard = loaded, stopped = false, said: number | undefined;
  const bridge = createCheckBridge({
    ...input,
    post: (message) => {
      if (!stopped) void evaluate(page, `window.__ombPost(${JSON.stringify(JSON.stringify(message))})`).catch(() => {});
    },
    resize: (height) => { said = height; },
  });
  const listen = async () => {
    while (!stopped) {
      const messages = await evaluate<string[]>(page, "window.__ombNext()");
      if (!Array.isArray(messages)) return;
      for (const message of messages) { heard = Date.now(); bridge.receive(JSON.parse(message)); }
    }
  };
  listen().catch(() => {});
  return {
    settled: async () => {
      for (;;) {
        const left = Math.min(heard + SETTLE_MS, loaded + SETTLE_MAX_MS) - Date.now();
        if (left <= 0) return;
        await pause(left);
      }
    },
    height: () => said,
    stop: () => { stopped = true; bridge.close(); },
  };
}

/** The height the page's content flows to with its frame as tall as it, and never under `least`, as the reply makes it.
 * A page that is still loading grows once more and is done; one that follows its frame grows each time the frame does. */
async function settleHeight(page: DrawPage, width: number, first: number, least: () => number): Promise<{ height: number; loops: boolean }> {
  let height = first;
  for (let grown = 0; ; grown++) {
    const frame = Math.max(least(), Math.min(height, PAGE_IN_REPLY_MAX_HEIGHT));
    await metricsAt(page, width, Math.max(PICTURE_HEIGHT.min, Math.min(frame, PICTURE_HEIGHT.max)));
    await evaluate(page, `void (document.getElementById("f").style.height = "${frame}px")`);
    await pause(SETTLE_MS / 2);
    const next = (await ask(page)).height;
    if (next <= height + LOOP_SLACK) return { height: next, loops: false };
    if (grown === 1) return { height: next, loops: true };
    height = next;
  }
}

const picture = async (page: DrawPage, width: number, height: number): Promise<string> =>
  (await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 1 } })).data;

const NAVIGATION = /^(.*) \(navigation\)$/;

export async function checkPage(input: {
  chrome: PageChrome; doc: AppDocument; width: number; theme: "light" | "dark";
  /** The height the reply loads the page at, when it is not the usual one. */
  startHeight?: number;
  /** The HTML the bot wrote, as it sits in the document, so an error's line is counted in it. */
  source?: string;
  limitMs?: number;
}): Promise<PageCheck> {
  const { width, theme, startHeight = PAGE_IN_REPLY_START_HEIGHT } = input;
  const checked = withRecorder(input.doc.srcdoc);
  return input.chrome.draw(input.limitMs ?? CHECK_LIMIT_MS, async (page, notes) => {
    await loadInto(page, checkHost(checked, theme, startHeight), width, startHeight);
    const host = answerPage(page, { doc: input.doc, width, theme });
    try {
      await host.settled();
      const first = await ask(page).catch((error: unknown) => {
        // A page that tried to leave its own document no longer answers: that is the finding.
        const left = notes.blocked.map((entry) => NAVIGATION.exec(entry)?.[1]).find((url) => url !== undefined);
        if (left === undefined) throw error;
        return { left };
      });
      if ("left" in first) {
        return { width, contentHeight: 0, loops: false, png: await picture(page, width, PICTURE_HEIGHT.min), cut: false,
          console: [{ level: "error", text: `It tried to leave its own document for ${first.left}; a page in the reply stays on its own document (open links in a new tab with target=_blank)` }] };
      }
      // A page drawn to its window asks to stay at the height it loaded at, however little its content flows to, and one
      // whose loading screen covered it asks for less once that is gone.
      const stays = () => host.height() === startHeight;
      const { height: flows, loops } = await settleHeight(page, width, first.height, () => (stays() ? startHeight : APP_FRAME_LIMITS.minHeight));
      const height = stays() ? Math.max(flows, startHeight) : flows;
      const png = await picture(page, width, Math.max(PICTURE_HEIGHT.min, Math.min(height, PICTURE_HEIGHT.max)));
      const lines = (await ask(page)).lines.map(({ level, text, line }): PageConsoleLine => {
        const own = sourceLine(checked, input.source, line);
        return { level: level === "error" && text.includes(NOT_IN_A_CHECK) ? "warning" : level, text: own ? `${text} (line ${own})` : text };
      });
      if (notes.blocked.length) lines.push({ level: "warning", text: `Blocked (a page in the reply cannot reach these either): ${notes.blocked.slice(0, 5).join(", ")}` });
      return { width, contentHeight: height, loops, console: lines, png, cut: height > PICTURE_HEIGHT.max };
    } finally {
      host.stop();
    }
  });
}

/** What stops a checked page from being shown, in the words the bot reads; null when it may be shown. */
export function pageCheckRefusal(check: Pick<PageCheck, "loops" | "console">): string | null {
  if (check.loops) return "Its height follows the frame (a height:100% or viewport-height chain), so in the reply it would grow again and again. Let content set the height; give charts fixed pixel heights.";
  const errors = check.console.filter((line) => line.level === "error");
  if (errors.length) return `It logged ${errors.length === 1 ? "an error" : `${errors.length} errors`}: ${errors.slice(0, 3).map((line) => line.text).join(" | ")}. Fix it before you show it.`;
  return null;
}
