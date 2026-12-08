// A page check in a real Chrome, behind the check's own gate: what it draws, what it hears, and what a hostile page
// cannot reach. Runs where a Chrome is found (OMB_TEST_CHROME, or Google Chrome where it installs), as CI's runners have.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { botHtmlDocument } from "../shared/app-frame/document.ts";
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
  const srcdoc = (html: string) => botHtmlDocument({ messageId: "check", rev: 0, html }).srcdoc;
  const check = (doc: string, width = 728, theme: "light" | "dark" = "dark", limitMs?: number) =>
    checkPage({ chrome, srcdoc: doc, width, theme, ...(limitMs ? { limitMs } : {}) });

  it("returns a picture, the content's height and a quiet console for a finished chart", async () => {
    const drawn = await check(srcdoc(CHART));
    expect(drawn.png.length).toBeGreaterThan(100);
    expect(drawn.contentHeight).toBeGreaterThan(160);
    expect(drawn.contentHeight).toBeLessThan(400);
    expect(drawn.loops).toBe(false);
    expect(pageCheckRefusal(drawn)).toBeNull();
    const phone = await check(srcdoc(CHART), 390, "light");
    expect(phone.loops).toBe(false);
    expect(phone.contentHeight).toBeLessThan(400);
  }, 120_000);

  it("hears a script error and a height that follows the frame", async () => {
    const broken = await check(srcdoc("<p>x</p><script>draw()</script>"), 390, "light");
    expect(broken.console.some((line) => line.level === "error" && /draw/.test(line.text))).toBe(true);
    const bot = "<p>Signups</p>\n<div id=\"plot\"></div>\n<script>drawChart(plot)</script>";
    // An error's line counted in the bot's own HTML, as show_html's check hands it over.
    const counted = await checkPage({ chrome, srcdoc: srcdoc(bot), width: 728, theme: "dark", source: bot });
    expect(counted.console.find((line) => line.level === "error")?.text).toMatch(/drawChart is not defined \(line 3\)$/);
    const chatty = await check(srcdoc("<script>for (let i = 0; i < 500; i++) console.log(i); draw()</script>"), 390);
    expect(chatty.console.filter((line) => line.level === "log")).toHaveLength(40);
    expect(pageCheckRefusal(chatty)).toMatch(/draw/);
    // Grows its own box to the frame's height and a bit more, every time the frame grows.
    const growing = await check(srcdoc("<div id=b>grows</div><script>function f(){b.style.height=(innerHeight+40)+'px'}f();addEventListener('resize',f)</script>"));
    expect(growing.loops).toBe(true);
  }, 120_000);

  it("never reaches this computer, a metadata service or a file, even from a page without the reply's own CSP", async () => {
    const at = `http://127.0.0.1:${port}`;
    const page = `<!doctype html><html><body><p>hostile</p>
<img src="${at}/img"><iframe src="${at}/frame"></iframe><iframe src="file:///C:/Windows/win.ini"></iframe><iframe src="file:///etc/passwd"></iframe>
<script>fetch("${at}/fetch").catch(()=>{});fetch("http://169.254.169.254/latest/meta-data/").catch(()=>{});fetch("http://localhost:${port}/name").catch(()=>{});
try{top.location="${at}/top"}catch(e){}</script></body></html>`;
    const drawn = await check(page);
    const blocked = drawn.console.find((line) => line.text.startsWith("Blocked"))?.text ?? "";
    expect(blocked).toMatch(/127\.0\.0\.1/);
    expect(blocked).toMatch(/metadata|169\.254\.169\.254/);
    const leaving = await check(`<!doctype html><p>bye</p><script>setTimeout(()=>{location.href="${at}/self"},50)</script>`);
    expect(pageCheckRefusal(leaving)).toMatch(/leave its own document for http:\/\/127\.0\.0\.1:\d+\/self/);
    expect(hits).toEqual([]);
  }, 120_000);

  it("kills a page that hangs, or eats memory, inside the deadline, and the next check still runs", async () => {
    for (const html of ["<script>for(;;){}</script>", "<script>const a=[];for(;;)a.push(new Array(1e6).fill(Math.random()))</script>"]) {
      const started = Date.now();
      await expect(check(srcdoc(html), 728, "dark", 8_000)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(11_000);
    }
    expect((await check(srcdoc(CHART))).loops).toBe(false);
  }, 120_000);

  it("leaves no Chrome and no profile behind once closed", async () => {
    await check(srcdoc(CHART));
    await chrome.close();
    const temp = join(dataDir, "browser", "temp");
    let left: string[] = [];
    try { left = readdirSync(temp).filter((name) => name.startsWith("page-check-")); } catch {}
    expect(left).toEqual([]);
    const running = (await listProcesses()) ?? [];
    expect(running.filter((listed) => isBrowserProcess(listed) && resolve(userDataDirOf(listed) ?? "/").startsWith(resolve(dataDir)))).toEqual([]);
  }, 120_000);
});
