// A bot's page drawn once in a headless Chrome of its own, the way it will sit in the reply, before anyone sees it:
// a picture, the height its content takes, what it wrote to the console, and whether its height follows the frame.
// Ported from T3 Code (MIT), apps/server/src/htmlRender/HtmlRender.ts `preview` at aadf2c57, on OMB's own Chrome.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSP_META_PREFIX } from "../shared/app-frame/document.ts";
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

export interface PageConsoleLine { level: "log" | "info" | "warning" | "error"; text: string }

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

/** The chat's ground in the stock skins, behind a page that leaves its own background clear. */
const GROUND = { dark: "#121212", light: "#f5f1eb" } as const;

/** Runs first in the checked copy only: OMB's driver never turns on the Runtime domain, so the page reports its own
 * console and errors into a global the check reads back. */
const RECORDER = `<script>(function(){var l=window.__ombCheck=[];function s(v){try{return typeof v==="string"?v:v instanceof Error?String(v.stack||v):JSON.stringify(v)}catch(e){return String(v)}}["log","info","warn","error"].forEach(function(k){var o=console[k];console[k]=function(){l.push({level:k==="warn"?"warning":k,text:Array.prototype.map.call(arguments,s).join(" ").slice(0,500)});return o.apply(console,arguments)}});addEventListener("error",function(e){l.push({level:"error",text:(e.message||"Error")+(e.filename?" at "+e.filename.split("/").pop()+":"+e.lineno:"")})});addEventListener("unhandledrejection",function(e){l.push({level:"error",text:"Unhandled rejection: "+s(e.reason)})});document.addEventListener("securitypolicyviolation",function(e){l.push({level:"error",text:"Blocked by the page sandbox: "+e.blockedURI})})})();</script>`;

/** After the CSP meta and before anything of the page's, so it sees the page's first error; the theme the person has,
 * on the chat's ground, as the reply's host context would give it. */
export function withRecorder(srcdoc: string, theme: "light" | "dark" = "dark"): string {
  const meta = srcdoc.startsWith(CSP_META_PREFIX) ? srcdoc.indexOf("\">", CSP_META_PREFIX.length) + 2 : 0;
  const skin = `<style>:root:root{color-scheme:${theme};--color-background-primary:${GROUND[theme]}}:where(html){background:${GROUND[theme]}}</style>`;
  return srcdoc.slice(0, meta) + RECORDER + skin + srcdoc.slice(meta);
}

export function pageCheckChrome(dataDir: string): string | null {
  const host = chromeHost({ dataDir });
  return installedGoogleChrome(host) ?? agentBrowserChrome(host);
}

const evaluate = async <T>(page: ReturnType<CdpConnection["session"]> & object, expression: string): Promise<T> => {
  const answer = await page.send<{ result?: { value?: T } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, { pageWorld: true });
  return answer.result?.value as T;
};

const HEIGHT = "Math.ceil(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0))";

export async function checkPage(input: {
  executablePath: string; srcdoc: string; width: number; theme: "light" | "dark";
}): Promise<PageCheck> {
  const dir = mkdtempSync(join(tmpdir(), "omb-page-check-"));
  const chrome = await launchChrome({
    executablePath: input.executablePath, userDataDir: join(dir, "profile"), mode: "headless",
    host: process.platform === "linux" ? "server" : "desktop", sandbox: !sandboxDisabled(process.env), handshakeTimeoutMs: FIRST_START_MS,
    startUrl: "about:blank",
  });
  const connection = new CdpConnection(chrome.transport, { defaultTimeoutMs: LOAD_TIMEOUT_MS, firstId: 1 });
  try {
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
    const metrics = (height: number) => page.send("Emulation.setDeviceMetricsOverride", { width: input.width, height, deviceScaleFactor: 1, mobile: input.width < 500 });
    await metrics(80);
    const loaded = page.waitFor("Page.loadEventFired", { timeoutMs: LOAD_TIMEOUT_MS });
    await page.send("Page.navigate", { url: `data:text/html;charset=utf-8;base64,${Buffer.from(withRecorder(input.srcdoc, input.theme)).toString("base64")}` });
    await loaded;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    const contentHeight = await evaluate<number>(page, HEIGHT);
    await metrics(Math.max(80, Math.min(contentHeight, PICTURE_MAX_HEIGHT)));
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS / 2));
    const grown = await evaluate<number>(page, HEIGHT);
    const loops = contentHeight < PICTURE_MAX_HEIGHT && grown > contentHeight + LOOP_SLACK;
    const shown = Math.max(80, Math.min(contentHeight, PICTURE_MAX_HEIGHT));
    const { data } = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: input.width, height: shown, scale: 1 } });
    const lines = (await evaluate<PageConsoleLine[]>(page, "window.__ombCheck || []")) ?? [];
    return { width: input.width, contentHeight, loops, console: lines.slice(0, 40), png: data, cut: contentHeight > PICTURE_MAX_HEIGHT };
  } finally {
    await connection.root.send("Browser.close", {}, { timeoutMs: 5_000 }).catch(() => {});
    connection.close();
    await chrome.close(3_000).catch(() => chrome.kill());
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
