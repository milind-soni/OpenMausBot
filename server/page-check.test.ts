import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { botHtmlDocument } from "../shared/app-frame/document.ts";
import { createChatApps, type ChatApps } from "./chat-apps.ts";
import type { CdpTransport } from "./browser/cdp/transport.ts";
import type { ChromeProcess, LaunchOptions } from "./browser/chrome/launch.ts";
import type { EgressGate } from "./browser/egress/gate.ts";
import { checkGateRefusal, createPageChrome, PageCheckBusy, refusedLoad, type PageChrome } from "./page-chrome.ts";
import { checkHost, checkPage, pageCheckRefusal, sourceLine, withRecorder, type PageCheck } from "./page-check.ts";

const CHART = "<div style=\"display:flex;gap:8px;align-items:end;height:160px\"><div style=\"width:40px;height:60%;background:var(--color-text-info)\"></div><div style=\"width:40px;height:90%;background:var(--color-text-info)\"></div></div><p>Signups by month</p>";
const passed: PageCheck = { width: 728, contentHeight: 190, loops: false, console: [], png: "iVBOR", cut: false };

/** A PageChrome that is there and draws nothing: what a check asks to be drawn is `run`'s to see. */
const present = (available = true): PageChrome => ({ available: async () => available, draw: async () => { throw new Error("unused"); }, close: async () => {} });

const dataDir = mkdtempSync(join(tmpdir(), "omb-check-unit-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));
const opened: ChatApps[] = [];
afterEach(() => { for (const apps of opened.splice(0)) apps.close(); });

/** show_html's check in a conversation where pages sit in the reply, with nothing shown in it yet. */
function checking(options: { chrome?: PageChrome | null; fit?: boolean } = {}) {
  const run = vi.fn(async (_input: Parameters<typeof checkPage>[0]) => passed);
  const chrome = options.chrome === undefined ? present() : options.chrome;
  const shows = () => { throw new Error("a check shows nothing"); };
  const apps = createChatApps({
    store: { groupByThread: () => undefined, messagesFor: () => [], appendMessage: shows, patchMessage: shows },
    dataDir, sweeps: false, fit: () => options.fit ?? true, ...(chrome ? { checks: chrome } : {}), runCheck: run,
  });
  opened.push(apps);
  return { run, chrome, check: (input: Record<string, unknown>) => apps.checkPage(input, { botId: "bot-scout", threadId: "thread-scout" }) };
}

describe("a page check", () => {
  it("puts its recorder right after the sandbox's CSP, before anything of the page's", () => {
    const { srcdoc } = botHtmlDocument({ messageId: "check", rev: 0, html: "<script>boom()</script>" });
    const checked = withRecorder(srcdoc);
    expect(checked.indexOf("window.__ombCheck")).toBeGreaterThan(checked.indexOf("Content-Security-Policy"));
    expect(checked.indexOf("window.__ombCheck")).toBeLessThan(checked.indexOf("boom()"));
  });

  it("draws the page on the chat's ground, dark or light", () => {
    expect(checkHost("<p>x</p>", "dark")).toContain("background:#171717;color-scheme:dark");
    expect(checkHost("<p>x</p>", "light")).toContain("background:#ffffff;color-scheme:light");
  });

  it("draws the page in a frame sandboxed to scripts alone, its document escaped into the attribute", () => {
    const host = checkHost("<p title=\"a&b\">x</p>", "dark");
    expect(host).toContain("<iframe id=\"f\" sandbox=\"allow-scripts\" srcdoc=\"<p title=&quot;a&amp;b&quot;>x</p>\"");
    expect(host).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups|allow-forms/);
  });

  it("holds little of what a page says: an answer or a message too long is dropped, and so is what comes after a full wait", async () => {
    const script = /<script>(.*?)<\/script>/.exec(checkHost("<p>x</p>", "dark"))![1]!;
    const frame = { postMessage() {} };
    const host = {} as { __ombAsk(): Promise<unknown>; __ombNext(): Promise<string[]> };
    let hear: (event: { source: unknown; data: unknown }) => void = () => {};
    new Function("window", "document", "addEventListener", script)(host, { getElementById: () => ({ contentWindow: frame }) }, (_type: string, listener: typeof hear) => { hear = listener; });
    const say = (data: unknown) => hear({ source: frame, data });

    const answer = host.__ombAsk();
    say({ omb: "check", height: 5, lines: [{ level: "log", text: "x".repeat(1_000_000) }] });
    say({ omb: "check", height: 40, lines: [] });
    expect(await answer).toEqual({ omb: "check", height: 40, lines: [] });

    for (const length of [400_000, 1_200_000, 500_000, 300_000]) say("x".repeat(length));
    expect((await host.__ombNext()).map((message) => message.length - 2)).toEqual([400_000, 500_000]);
    say("read, so there is room again");
    expect(await host.__ombNext()).toEqual(["\"read, so there is room again\""]);
  });

  it("refuses a page that loops or logs an error, with the reason, and passes a quiet one", () => {
    expect(pageCheckRefusal(passed)).toBeNull();
    expect(pageCheckRefusal({ ...passed, loops: true })).toMatch(/follows the frame/);
    expect(pageCheckRefusal({ ...passed, console: [{ level: "warning", text: "slow" }] })).toBeNull();
    expect(pageCheckRefusal({ ...passed, console: [{ level: "error", text: "ReferenceError: draw is not defined" }] }))
      .toBe("It logged an error: ReferenceError: draw is not defined. Fix it before you show it.");
  });

  it("checks html at the reply's width in dark by default, and refuses a viewport height before starting Chrome", async () => {
    const { check, run, chrome } = checking();
    expect(await check({ tool: "show_html", check: true, html: CHART })).toEqual({ ok: true, check: passed, refusal: null });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ chrome, width: 728, theme: "dark" }));
    await check({ html: CHART, jsx: null, path: null, width: 20, appearance: "light" });
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ width: 240, theme: "light" }));
    expect(run.mock.lastCall).not.toHaveProperty("0.startHeight");
    await check({ html: CHART, height: 2_000 });
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ startHeight: 720 }));
    run.mockClear();
    expect(await check({ html: "<div style=\"height:100vh\"></div>" })).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("100vh") });
    expect(await check({ path: "site" })).toMatchObject({ ok: false, status: 400 });
    expect(run).not.toHaveBeenCalled();
    for (const missing of [checking({ chrome: present(false) }), checking({ chrome: null })]) {
      expect(await missing.check({ html: CHART })).toMatchObject({ ok: false, status: 503 });
      expect(missing.run).not.toHaveBeenCalled();
    }
  });

  it("has nothing to check where a page gets a card of its own", async () => {
    const { check, run } = checking({ fit: false });
    expect(await check({ html: CHART })).toEqual({ ok: false, status: 400,
      error: "check: this page is shown in a card of its own, not in the reply, so there is nothing to check here. Show it without check." });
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
    const { check, run } = checking();
    await check({ html: CHART });
    const call = run.mock.lastCall![0];
    expect(call.source).toBe(CHART);
    expect(call.doc.srcdoc).toContain(CHART);
    await check({ jsx: "export default function Page() { return <p>Hi</p>; }" });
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

/** A Chrome that answers the check's commands and draws nothing; it is gone once `leaves` settles. */
function fakeChrome(log: string[], leaves: Promise<void> = Promise.resolve()) {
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
    const done = async () => { log.push("chrome closing"); await leaves; log.push("chrome closed"); transport.close(); return exit; };
    return { pid: 1, argv: [], transport, version: { product: "Fake", userAgent: "", protocolVersion: "1.3", revision: "" }, exited: new Promise(() => {}), output: () => "", close: done, kill: done } as unknown as ChromeProcess;
  });
  const gate = vi.fn(async (): Promise<EgressGate> => ({ port: 41_000, close: async () => { log.push("gate closed"); } }));
  return { launch, launches, gate };
}

describe("the check's Chrome", () => {
  const make = (log: string[], extra: Partial<Parameters<typeof createPageChrome>[0]> = {}, leaves?: Promise<void>) => {
    const fake = fakeChrome(log, leaves);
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

  it.each([
    { left: "after its last check", last: (chrome: PageChrome) => chrome.draw(5_000, async () => {}) },
    { left: "at a check's deadline", last: (chrome: PageChrome) => expect(chrome.draw(100, () => new Promise(() => {}))).rejects.toThrow(/longer than/) },
  ])("waits, when closed, for a Chrome that began to leave $left", async ({ last }) => {
    const log: string[] = [];
    let gone: () => void = () => {};
    const { chrome } = make(log, { totalMemory: 2 * 1024 ** 3 }, new Promise<void>((done) => { gone = done; }));
    await last(chrome);
    await vi.waitFor(() => expect(log).toContain("chrome closing"));
    let closed = false;
    const closing = chrome.close().then(() => { closed = true; });
    await new Promise((done) => setTimeout(done, 20));
    expect(closed).toBe(false);
    gone();
    await closing;
    expect(log).toEqual(expect.arrayContaining(["chrome closed", "gate closed"]));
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
