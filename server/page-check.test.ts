import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { botHtmlDocument } from "../shared/app-frame/document.ts";
import { checkBotPage } from "./chat-apps.ts";
import type { CdpTransport } from "./browser/cdp/transport.ts";
import { CHROME } from "./browser/cdp/testing/real-chrome.ts";
import type { ChromeProcess, LaunchOptions } from "./browser/chrome/launch.ts";
import { isBrowserProcess, listProcesses, userDataDirOf } from "./browser/chrome/processes.ts";
import type { EgressGate } from "./browser/egress/gate.ts";
import { checkGateRefusal, createPageChrome, PageCheckBusy, refusedLoad, type PageChrome } from "./page-chrome.ts";
import { checkHost, checkPage, pageCheckRefusal, sourceLine, withRecorder, type PageCheck } from "./page-check.ts";

const CHART = "<div style=\"display:flex;gap:8px;align-items:end;height:160px\"><div style=\"width:40px;height:60%;background:var(--color-text-info)\"></div><div style=\"width:40px;height:90%;background:var(--color-text-info)\"></div></div><p>Signups by month</p>";
const passed: PageCheck = { width: 728, contentHeight: 190, loops: false, console: [], png: "iVBOR", cut: false };

/** A PageChrome that is there and draws nothing; checkBotPage's own tests hand `run` the work. */
const present = (available = true): PageChrome => ({ available: async () => available, draw: async () => { throw new Error("unused"); }, close: async () => {} });

describe("a page check", () => {
  it("puts its recorder right after the sandbox's CSP, before anything of the page's", () => {
    const { srcdoc } = botHtmlDocument({ messageId: "check", rev: 0, html: "<script>boom()</script>" });
    const checked = withRecorder(srcdoc);
    expect(checked.indexOf("window.__ombCheck")).toBeGreaterThan(checked.indexOf("Content-Security-Policy"));
    expect(checked.indexOf("window.__ombCheck")).toBeLessThan(checked.indexOf("boom()"));
  });

  it("gives the page the stock skin's variables, on the chat's ground", () => {
    const { srcdoc } = botHtmlDocument({ messageId: "check", rev: 0, html: "<p>x</p>" });
    expect(withRecorder(srcdoc, "dark")).toContain("--color-text-info:#7fc0ff;");
    expect(withRecorder(srcdoc, "dark")).toContain("--color-background-primary:#121212;");
    expect(withRecorder(srcdoc, "light")).toContain("--color-background-primary:#fcfcfc;");
    expect(withRecorder(srcdoc, "light")).toContain("background:#fcfcfc");
  });

  it("draws the page in a frame sandboxed to scripts alone, its document escaped into the attribute", () => {
    const host = checkHost("<p title=\"a&b\">x</p>", "dark");
    expect(host).toContain("<iframe id=\"f\" sandbox=\"allow-scripts\" srcdoc=\"<p title=&quot;a&amp;b&quot;>x</p>\"");
    expect(host).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups|allow-forms/);
  });

  it("refuses a page that loops or logs an error, with the reason, and passes a quiet one", () => {
    expect(pageCheckRefusal(passed)).toBeNull();
    expect(pageCheckRefusal({ ...passed, loops: true })).toMatch(/follows the frame/);
    expect(pageCheckRefusal({ ...passed, console: [{ level: "warning", text: "slow" }] })).toBeNull();
    expect(pageCheckRefusal({ ...passed, console: [{ level: "error", text: "ReferenceError: draw is not defined" }] }))
      .toBe("It logged an error: ReferenceError: draw is not defined. Fix it before you show it.");
  });

  it("checks html at the reply's width in dark by default, and refuses a viewport height before starting Chrome", async () => {
    const run = vi.fn(async () => passed);
    const chrome = present();
    const result = await checkBotPage({ tool: "show_html", check: true, html: CHART }, { chrome, run });
    expect(result).toEqual({ ok: true, check: passed, refusal: null });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ chrome, width: 728, theme: "dark" }));
    await checkBotPage({ html: CHART, width: 20, appearance: "light" }, { chrome, run });
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ width: 240, theme: "light" }));
    run.mockClear();
    expect(await checkBotPage({ html: "<div style=\"height:100vh\"></div>" }, { chrome, run })).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("100vh") });
    expect(await checkBotPage({ html: CHART }, { chrome: present(false), run })).toMatchObject({ ok: false, status: 503 });
    expect(await checkBotPage({ html: CHART }, { chrome: null, run })).toMatchObject({ ok: false, status: 503 });
    expect(await checkBotPage({ path: "site" }, { chrome, run })).toMatchObject({ ok: false, status: 400 });
    expect(run).not.toHaveBeenCalled();
  });

  it("counts an error's line in the bot's own HTML, and gives none it cannot place there", () => {
    const source = "<p>a</p>\n<script>x()</script>";
    const document = "<!DOCTYPE html>\n<head>\n<style></style>\n</head><body>" + source + "\n</body>";
    expect(sourceLine(document, source, 4)).toBe(1);
    expect(sourceLine(document, source, 5)).toBe(2);
    expect(sourceLine(document, source, 2)).toBeUndefined();
    expect(sourceLine(document, source, 6)).toBeUndefined();
    expect(sourceLine(document, "<p>rewritten</p>", 4)).toBeUndefined();
    expect(sourceLine(document, undefined, 4)).toBeUndefined();
  });

  it("hands the check the bot's own HTML to count lines in, but not a jsx page's", async () => {
    const run = vi.fn(async (_input: Parameters<typeof checkPage>[0]) => passed);
    await checkBotPage({ html: CHART }, { chrome: present(), run });
    const call = run.mock.lastCall![0];
    expect(call.source).toBe(CHART);
    expect(call.srcdoc).toContain(CHART);
    await checkBotPage({ jsx: "export default function Page() { return <p>Hi</p>; }" }, { chrome: present(), run });
    expect(run.mock.lastCall).not.toHaveProperty("0.source");
  });
});

describe("what a checked page may reach", () => {
  it("public addresses on 80 and 443 only: never this computer, its network, link-local or metadata", () => {
    const at = (address: string, port = 443) => checkGateRefusal({ host: "x.test", port }, [{ address, family: address.includes(":") ? 6 : 4 }]);
    expect(at("93.184.216.34")).toBeNull();
    expect(at("93.184.216.34", 80)).toBeNull();
    expect(at("93.184.216.34", 8799)).toBe("port");
    expect(at("127.0.0.1")).not.toBeNull();
    expect(at("::1")).not.toBeNull();
    expect(at("10.0.0.1")).not.toBeNull();
    expect(at("192.168.1.10")).not.toBeNull();
    expect(at("169.254.169.254", 80)).not.toBeNull();
    expect(at("fe80::1")).not.toBeNull();
    // One bad answer among good ones refuses the lot (DNS rebinding).
    expect(checkGateRefusal({ host: "x.test", port: 443 }, [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }])).not.toBeNull();
    expect(checkGateRefusal({ host: "x.test", port: 443 }, [])).toBe("unresolved");
  });

  it("no document but data:, and nothing but http(s) for the rest", () => {
    expect(refusedLoad("data:text/html,hi", "Document")).toBeNull();
    expect(refusedLoad("about:srcdoc", "Document")).toBeNull();
    expect(refusedLoad("http://127.0.0.1:8799/", "Document")).toBe("navigation");
    expect(refusedLoad("https://example.com/", "Document")).toBe("navigation");
    expect(refusedLoad("file:///etc/passwd", "Document")).toBe("navigation");
    expect(refusedLoad("file:///etc/passwd", "Image")).toBe("scheme");
    expect(refusedLoad("chrome://settings", "Script")).toBe("scheme");
    expect(refusedLoad("https://cdn.jsdelivr.net/npm/chart.js", "Script")).toBeNull();
  });
});

/** A Chrome that answers the check's commands and draws nothing. */
function fakeChrome(log: string[]) {
  const launches: LaunchOptions[] = [];
  const launch = vi.fn(async (options: LaunchOptions): Promise<ChromeProcess> => {
    launches.push(options);
    const listeners: Array<(message: string) => void> = [];
    const closers: Array<(reason: string) => void> = [];
    let closed = false;
    const emit = (message: object) => queueMicrotask(() => { for (const listener of listeners) listener(JSON.stringify(message)); });
    const transport: CdpTransport = {
      send(text) {
        const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
        log.push(method);
        if (method === "Target.createBrowserContext") return emit({ id, result: { browserContextId: "ctx" } });
        if (method === "Target.createTarget") return emit({ id, result: { targetId: "t1" } });
        if (method === "Target.attachToTarget") {
          emit({ method: "Target.attachedToTarget", params: { sessionId: "s1", targetInfo: { type: "page", targetId: params.targetId } } });
          return emit({ id, result: { sessionId: "s1" } });
        }
        emit({ id, result: {} });
      },
      onMessage: (listener) => { listeners.push(listener); },
      onClose: (listener) => { closers.push(listener); },
      close: () => { if (!closed) { closed = true; for (const closer of closers) closer("closed"); } },
    };
    const exit = { code: 0, signal: null };
    const done = async () => { log.push("chrome closed"); transport.close(); return exit; };
    return { pid: 1, argv: [], transport, version: { product: "Fake", userAgent: "", protocolVersion: "1.3", revision: "" }, exited: new Promise(() => {}), output: () => "", close: done, kill: done } as unknown as ChromeProcess;
  });
  const gate = vi.fn(async (): Promise<EgressGate> => ({ port: 41_000, close: async () => { log.push("gate closed"); } }));
  return { launch, launches, gate };
}

describe("the check's Chrome", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-check-unit-"));
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));
  const make = (log: string[], extra: Partial<Parameters<typeof createPageChrome>[0]> = {}) => {
    const fake = fakeChrome(log);
    const chrome = createPageChrome({ dataDir, resolve: async () => "chrome.exe", launch: fake.launch, gate: fake.gate, sweepAtStart: false, totalMemory: 8 * 1024 ** 3, ...extra });
    return { chrome, ...fake };
  };

  it("starts through its own gate, draws each check in a browser context of its own and blocks loads it has not looked at", async () => {
    const log: string[] = [];
    const { chrome, launches } = make(log);
    expect(await chrome.draw(5_000, async () => "drawn")).toBe("drawn");
    expect(launches[0]).toMatchObject({ egressPort: 41_000, mode: "headless" });
    expect(resolve(launches[0]!.userDataDir)).toContain(resolve(dataDir, "browser", "temp"));
    expect(log).toEqual(expect.arrayContaining(["Target.createBrowserContext", "Fetch.enable", "Target.setAutoAttach", "Target.disposeBrowserContext"]));
    expect(log.indexOf("Fetch.enable")).toBeLessThan(log.lastIndexOf("Target.disposeBrowserContext"));
    await chrome.close();
    expect(log).toEqual(expect.arrayContaining(["chrome closed", "gate closed"]));
  });

  it("turns a check away at once when the queue is full", async () => {
    const log: string[] = [];
    const { chrome } = make(log, { queueMax: 1 });
    let finish: () => void = () => {};
    const first = chrome.draw(5_000, () => new Promise<void>((done) => { finish = done; }));
    await vi.waitFor(() => expect(log).toContain("Target.setAutoAttach"));
    const second = chrome.draw(5_000, async () => {});
    await expect(chrome.draw(5_000, async () => {})).rejects.toBeInstanceOf(PageCheckBusy);
    finish();
    await first;
    await second;
    await chrome.close();
  });

  it("counts a check's deadline from when it was asked for, its wait in the queue included", async () => {
    const log: string[] = [];
    const { chrome } = make(log);
    let finish: () => void = () => {};
    const first = chrome.draw(5_000, () => new Promise<void>((done) => { finish = done; }));
    const started = Date.now();
    await expect(chrome.draw(150, async () => "never")).rejects.toThrow(/longer than/);
    expect(Date.now() - started).toBeLessThan(1_000);
    finish();
    await first;
    await chrome.close();
  });

  it("closes Chrome at a check's deadline, and starts a fresh one for the next", async () => {
    const log: string[] = [];
    const { chrome, launch } = make(log);
    await expect(chrome.draw(200, () => new Promise(() => {}))).rejects.toThrow(/longer than 0.2s/);
    expect(log).toContain("chrome closed");
    expect(await chrome.draw(5_000, async () => "next")).toBe("next");
    expect(launch).toHaveBeenCalledTimes(2);
    await chrome.close();
  });

  it("backs off after Chrome fails to start, without trying again at once", async () => {
    const log: string[] = [];
    let clock = 1_000;
    const { chrome, launch } = make(log, { now: () => clock });
    launch.mockRejectedValueOnce(new Error("no start"));
    await expect(chrome.draw(5_000, async () => {})).rejects.toThrow("no start");
    await expect(chrome.draw(5_000, async () => {})).rejects.toThrow("no start");
    expect(launch).toHaveBeenCalledTimes(1);
    clock += 31_000;
    expect(await chrome.draw(5_000, async () => "up")).toBe("up");
    expect(launch).toHaveBeenCalledTimes(2);
    await chrome.close();
  });

  it("does not stay warm on a computer with 2 GB or less", async () => {
    const log: string[] = [];
    const { chrome } = make(log, { totalMemory: 2 * 1024 ** 3 });
    await chrome.draw(5_000, async () => {});
    await vi.waitFor(() => expect(log).toContain("chrome closed"));
    await chrome.close();
  });

  it("looks for Chrome once, off the request path, and says when there is none", async () => {
    const lookups = vi.fn(async () => null);
    const { chrome } = make([], { resolve: lookups });
    expect(await chrome.available()).toBe(false);
    expect(await chrome.available()).toBe(false);
    expect(lookups).toHaveBeenCalledTimes(1);
    await expect(chrome.draw(5_000, async () => {})).rejects.toThrow(/no Chrome/);
    await chrome.close();
  });
});

describe.skipIf(!CHROME)("a page check in a real Chrome", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-check-real-"));
  const chrome = createPageChrome({ dataDir, resolve: async () => CHROME!, sweepAtStart: false });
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
    const inputs: Array<Parameters<typeof checkPage>[0]> = [];
    await checkBotPage({ html: bot }, { chrome, run: async (input) => { inputs.push(input); return passed; } });
    const counted = await checkPage(inputs[0]!);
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
