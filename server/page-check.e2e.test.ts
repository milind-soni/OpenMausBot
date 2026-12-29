// A page check in a real Chrome, behind the check's own gate: what it draws, what it hears, and what a hostile page
// cannot reach. Runs where a Chrome is found (OMB_TEST_CHROME, or Google Chrome where it installs), as CI's runners have.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppDocument, AppUse } from "../shared/app.ts";
import { botHtmlDocument } from "../shared/app-frame/document.ts";
import { PAGE_IN_REPLY_START_HEIGHT } from "../shared/app-frame/page-rules.ts";
import { launchChrome } from "./browser/chrome/launch.ts";
import { isBrowserProcess, listProcesses, userDataDirOf } from "./browser/chrome/processes.ts";
import { createPageChrome } from "./page-chrome.ts";
import { checkPage, pageCheckRefusal } from "./page-check.ts";
import { findChrome } from "./testing/chrome-pipe.ts";

const CHROME = findChrome();
if (!CHROME) console.log("skipping the page check's real-Chrome suite: no Chrome found (set OMB_TEST_CHROME)");

const CHART = "<div style=\"display:flex;gap:8px;align-items:end;height:160px\"><div style=\"width:40px;height:60%;background:var(--color-text-info)\"></div><div style=\"width:40px;height:90%;background:var(--color-text-info)\"></div></div><p>Signups by month</p>";

describe("the page check's real-Chrome suite runs where CI promises it", () => {
  it.skipIf(!process.env.CI || process.platform !== "linux")("finds Chrome on this CI runner", () => {
    expect(CHROME, "Google Chrome is preinstalled on GitHub's Linux runners").toBeTruthy();
  });
});

describe.skipIf(!CHROME)("a page check in a real Chrome", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-check-real-"));
  // Ubuntu 23.10+ restricts the user namespaces Chrome's sandbox needs on CI's runners; the sandbox is not under test.
  const env = process.platform === "linux" ? { ...process.env, OMB_BROWSER_SANDBOX: "0" } : process.env;
  const chrome = createPageChrome({ dataDir, resolve: async () => CHROME!, sweepAtStart: false, env });
  const hits: string[] = [];
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    server = createServer((req, res) => { hits.push(req.url ?? ""); res.end("<p>private</p>"); });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    await chrome.close();
    await new Promise((done) => server.close(done));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const page = (html: string, uses?: AppUse[]): AppDocument => botHtmlDocument({ messageId: "check", rev: 0, html, ...(uses ? { uses } : {}) });
  /** A document as it stands, without the reply's own policy or helper. */
  const bare = (srcdoc: string): AppDocument => ({ ...page(""), srcdoc });
  const check = (doc: AppDocument, width = 728, theme: "light" | "dark" = "dark", limitMs?: number) =>
    checkPage({ chrome, doc, width, theme, ...(limitMs ? { limitMs } : {}) });

  it("returns a picture, the content's height and a quiet console for a finished chart", async () => {
    const drawn = await check(page(CHART));
    expect(drawn.png.length).toBeGreaterThan(100);
    expect(drawn.contentHeight).toBeGreaterThan(160);
    expect(drawn.contentHeight).toBeLessThan(400);
    expect(drawn.loops).toBe(false);
    expect(pageCheckRefusal(drawn)).toBeNull();
    const phone = await check(page(CHART), 390, "light");
    expect(phone.loops).toBe(false);
    expect(phone.contentHeight).toBeLessThan(400);
  }, 120_000);

  it("gives a page drawn to its window the height the reply keeps it at, and a short one its own", async () => {
    const pictured = (png: string) => Buffer.from(png, "base64").readUInt32BE(20);
    const map = page("<style>html,body{margin:0}#map{position:fixed;inset:0;background:teal}</style><div id=map>Map</div>");
    for (const startHeight of [undefined, 400]) {
      const drawn = await checkPage({ chrome, doc: map, width: 728, theme: "dark", ...(startHeight ? { startHeight } : {}) });
      expect(drawn).toMatchObject({ contentHeight: startHeight ?? PAGE_IN_REPLY_START_HEIGHT, loops: false });
      expect(pictured(drawn.png)).toBe(drawn.contentHeight);
      expect(pageCheckRefusal(drawn)).toBeNull();
    }
    const short = await checkPage({ chrome, doc: page("<div style=\"height:100px\">One line</div>"), width: 728, theme: "dark", startHeight: 400 });
    expect(short.contentHeight).toBeGreaterThanOrEqual(100);
    expect(short.contentHeight).toBeLessThan(PAGE_IN_REPLY_START_HEIGHT);
    expect(pictured(short.png)).toBe(short.contentHeight);
    // What it loads takes the loading screen's place at the check's own question, so while the page is being measured.
    const loading = await check(page("<style>body{margin:0}#load{position:fixed;inset:0;background:teal}</style><div id=load>Loading</div><div id=text></div>"
      + "<script>addEventListener('message',(event)=>{if(event.data==='omb-check')setTimeout(()=>{document.getElementById('load')?.remove();"
      + "document.getElementById('text').style.height='100px'})})</script>"));
    expect(loading.contentHeight).toBe(100);
    expect(pictured(loading.png)).toBe(100);
  }, 120_000);

  it("hears a script error and a height that follows the frame", async () => {
    const broken = await check(page("<p>x</p><script>draw()</script>"), 390, "light");
    expect(broken.console.some((line) => line.level === "error" && /draw/.test(line.text))).toBe(true);
    const bot = "<p>Signups</p>\n<div id=\"plot\"></div>\n<script>drawChart(plot)</script>";
    // An error's line counted in the bot's own HTML, as show_html's check hands it over.
    const counted = await checkPage({ chrome, doc: page(bot), width: 728, theme: "dark", source: bot });
    expect(counted.console.find((line) => line.level === "error")?.text).toMatch(/drawChart is not defined \(line 3\)$/);
    const chatty = await check(page("<script>for (let i = 0; i < 500; i++) console.log(i); draw()</script>"), 390);
    expect(chatty.console.filter((line) => line.level === "log")).toHaveLength(40);
    expect(pageCheckRefusal(chatty)).toMatch(/draw/);
    const wordy = await check(page("<script>throw new Error('x'.repeat(2e6))</script>"), 390);
    expect(wordy.console.map((line) => [line.level, line.text.length])).toEqual([["error", 500]]);
    // Grows its own box to the frame's height and a bit more, every time the frame grows.
    const growing = await check(page("<div id=b>grows</div><script>function f(){b.style.height=(innerHeight+40)+'px'}f();addEventListener('resize',f)</script>"));
    expect(growing.loops).toBe(true);
  }, 120_000);

  it("tells a page taller than its picture from one that would grow without end", async () => {
    const tall = await check(page("<div style=\"height:6000px\">A long report</div>"));
    expect(tall).toMatchObject({ loops: false, cut: true });
    expect(tall.contentHeight).toBeGreaterThanOrEqual(6_000);
    expect(pageCheckRefusal(tall)).toBeNull();
    const endless = await check(page("<div id=b>grows</div><script>function f(){b.style.height=(innerHeight+5000)+'px'}f();addEventListener('resize',f)</script>"));
    expect(endless.loops).toBe(true);
  }, 120_000);

  it("answers the page as the reply does, so what waits for an answer is drawn, in the reply's colours", async () => {
    const drawn = await check(page(`<p id="said">waiting</p><div id="box"></div><script>
mausbot.setContext("ready").then(async () => {
  await mausbot.state.set("seen", { count: 1 });
  console.log(JSON.stringify([await mausbot.state.get("seen"), await mausbot.state.keys(), mausbot.theme]));
  console.log(getComputedStyle(document.documentElement).getPropertyValue("--color-background-primary"));
  said.textContent = "ready";
  box.style.height = "300px";
});
</script>`, ["state"]), 728, "light");
    expect(drawn.console.map((line) => line.text)).toEqual(["[{\"count\":1},[\"seen\"],\"light\"]", "#ffffff"]);
    expect(drawn.contentHeight).toBeGreaterThan(300);
    expect(pageCheckRefusal(drawn)).toBeNull();
  }, 120_000);

  it("reads none of the bot's data for a page nobody has seen, and does not hold that against the page", async () => {
    const query = "<p>Sales</p><script>mausbot.data.query('select 1')</script>";
    const declared = await check(page(query, ["data"]));
    expect(declared.console).toEqual([{ level: "warning", text: expect.stringContaining("mausbot.data.query is not called while a page is only being checked") }]);
    expect(pageCheckRefusal(declared)).toBeNull();
    // Shown in the reply, this one would be refused its data too: the page's own fault, and it is told now.
    expect(pageCheckRefusal(await check(page(query)))).toMatch(/did not declare "data"/);
  }, 120_000);

  it("never reaches this computer, a metadata service or a file, even from a page without the reply's own CSP", async () => {
    const at = `http://127.0.0.1:${port}`;
    const hostile = `<!doctype html><html><body><p>hostile</p>
<img src="${at}/img"><iframe src="${at}/frame"></iframe><iframe src="file:///C:/Windows/win.ini"></iframe><iframe src="file:///etc/passwd"></iframe>
<script>fetch("${at}/fetch").catch(()=>{});fetch("http://169.254.169.254/latest/meta-data/").catch(()=>{});fetch("http://localhost:${port}/name").catch(()=>{});
try{top.location="${at}/top"}catch(e){}</script></body></html>`;
    const drawn = await check(bare(hostile));
    const blocked = drawn.console.find((line) => line.text.startsWith("Blocked"))?.text ?? "";
    expect(blocked).toMatch(/127\.0\.0\.1/);
    expect(blocked).toMatch(/metadata|169\.254\.169\.254/);
    const leaving = await check(bare(`<!doctype html><p>bye</p><script>setTimeout(()=>{location.href="${at}/self"},50)</script>`));
    expect(pageCheckRefusal(leaving)).toMatch(/leave its own document for http:\/\/127\.0\.0\.1:\d+\/self/);
    expect(hits).toEqual([]);
  }, 120_000);

  it("kills a page that hangs inside the deadline, and the next check still runs", async () => {
    const started = Date.now();
    await expect(check(page("<script>for(;;){}</script>"), 728, "dark", 8_000)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(11_000);
    expect((await check(page(CHART))).loops).toBe(false);
  }, 120_000);

  // The page would take 800 MB, and this Chrome gives a page 256: what is under test is a page that dies of memory, never
  // the memory of the computer the tests run on. A command that starts Chrome with one flag more needs a POSIX shell.
  it.skipIf(process.platform === "win32")("fails a page that runs out of memory inside the deadline, and the next check still runs", async () => {
    const small = createPageChrome({
      dataDir, resolve: async () => CHROME!, sweepAtStart: false, env,
      launch: (options) => launchChrome({ ...options, wrap: { command: "/bin/sh", args: ["-c", "exec \"$0\" \"$@\" --js-flags=--max-old-space-size=256"] } }),
    });
    try {
      const started = Date.now();
      const greedy = "<script>const kept=[];for(let i=0;i<100;i++)kept.push(new Array(1e6).fill(Math.random()));console.log('kept it all')</script>";
      await expect(checkPage({ chrome: small, doc: page(greedy), width: 728, theme: "dark", limitMs: 8_000 })).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(11_000);
      expect((await checkPage({ chrome: small, doc: page(CHART), width: 728, theme: "dark" })).loops).toBe(false);
    } finally {
      await small.close();
    }
  }, 120_000);

  it("leaves no Chrome and no profile behind once closed", async () => {
    await check(page(CHART));
    await chrome.close();
    const temp = join(dataDir, "browser", "temp");
    let left: string[] = [];
    try { left = readdirSync(temp).filter((name) => name.startsWith("page-check-")); } catch {}
    expect(left).toEqual([]);
    const running = (await listProcesses()) ?? [];
    expect(running.filter((listed) => isBrowserProcess(listed) && resolve(userDataDirOf(listed) ?? "/").startsWith(resolve(dataDir)))).toEqual([]);
  }, 120_000);
});
