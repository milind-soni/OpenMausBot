import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { botHtmlDocument } from "../shared/app-frame/document.ts";
import { checkBotPage } from "./chat-apps.ts";
import { CHROME } from "./browser/cdp/testing/real-chrome.ts";
import { closePageChromes } from "./page-chrome.ts";
import { checkPage, measurePage, pageCheckRefusal, sourceLine, withRecorder, type PageCheck } from "./page-check.ts";

const CHART = "<div style=\"display:flex;gap:8px;align-items:end;height:160px\"><div style=\"width:40px;height:60%;background:var(--color-text-info)\"></div><div style=\"width:40px;height:90%;background:var(--color-text-info)\"></div></div><p>Signups by month</p>";
const passed: PageCheck = { width: 728, contentHeight: 190, loops: false, console: [], png: "iVBOR", cut: false };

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

  it("refuses a page that loops or logs an error, with the reason, and passes a quiet one", () => {
    expect(pageCheckRefusal(passed)).toBeNull();
    expect(pageCheckRefusal({ ...passed, loops: true })).toMatch(/follows the frame/);
    expect(pageCheckRefusal({ ...passed, console: [{ level: "warning", text: "slow" }] })).toBeNull();
    expect(pageCheckRefusal({ ...passed, console: [{ level: "error", text: "ReferenceError: draw is not defined" }] }))
      .toBe("It logged an error: ReferenceError: draw is not defined. Fix it before you show it.");
  });

  it("checks html at the reply's width in dark by default, and refuses a viewport height before starting Chrome", async () => {
    const run = vi.fn(async () => passed);
    const result = await checkBotPage({ tool: "show_html", check: true, html: CHART }, { chrome: () => "chrome.exe", run });
    expect(result).toEqual({ ok: true, check: passed, refusal: null });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ executablePath: "chrome.exe", width: 728, theme: "dark" }));
    await checkBotPage({ html: CHART, width: 20, appearance: "light" }, { chrome: () => "chrome.exe", run });
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ width: 240, theme: "light" }));
    run.mockClear();
    expect(await checkBotPage({ html: "<div style=\"height:100vh\"></div>" }, { chrome: () => "chrome.exe", run })).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("100vh") });
    expect(await checkBotPage({ html: CHART }, { chrome: () => null, run })).toMatchObject({ ok: false, status: 503 });
    expect(await checkBotPage({ path: "site" }, { chrome: () => "chrome.exe", run })).toMatchObject({ ok: false, status: 400 });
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
    await checkBotPage({ html: CHART }, { chrome: () => "chrome.exe", run });
    const call = run.mock.lastCall![0];
    expect(call.source).toBe(CHART);
    expect(call.srcdoc).toContain(CHART);
    await checkBotPage({ jsx: "export default function Page() { return <p>Hi</p>; }" }, { chrome: () => "chrome.exe", run });
    expect(run.mock.lastCall).not.toHaveProperty("0.source");
  });

  it("runs one check at a time, and a failed one does not hold up the next", async () => {
    let running = 0;
    let most = 0;
    const run = vi.fn(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      if (run.mock.calls.length === 1) throw new Error("Chrome crashed");
      return passed;
    });
    const results = await Promise.all([1, 2, 3].map(() => checkBotPage({ html: CHART }, { chrome: () => "chrome.exe", run })));
    expect(most).toBe(1);
    expect(results.map((result) => result.ok)).toEqual([false, true, true]);
  });

  it("removes its profile folder when Chrome does not start", async () => {
    const left = () => readdirSync(tmpdir()).filter((name) => name.startsWith("omb-page-check-")).length;
    const before = left();
    await expect(checkPage({ executablePath: join(tmpdir(), "no-such-chrome.exe"), srcdoc: "<p>x</p>", width: 728, theme: "dark" })).rejects.toThrow();
    expect(left()).toBe(before);
  });
});

describe.skipIf(!CHROME)("a page check in a real Chrome", () => {
  afterAll(() => closePageChromes());
  const srcdoc = (html: string) => botHtmlDocument({ messageId: "check", rev: 0, html }).srcdoc;
  /** The input a bot's show_html check hands to Chrome, made the way the server makes it. */
  const checkedThroughBotPage = async (html: string) => {
    const inputs: Array<Parameters<typeof checkPage>[0]> = [];
    await checkBotPage({ html }, { chrome: () => CHROME!, run: async (input) => { inputs.push(input); return passed; } });
    return inputs;
  };

  it("returns a picture, the content's height and a quiet console for a finished chart", async () => {
    const check = await checkPage({ executablePath: CHROME!, srcdoc: srcdoc(CHART), width: 728, theme: "dark" });
    expect(check.png.length).toBeGreaterThan(100);
    expect(check.contentHeight).toBeGreaterThan(160);
    expect(check.contentHeight).toBeLessThan(400);
    expect(check.loops).toBe(false);
    expect(pageCheckRefusal(check)).toBeNull();
    const phone = await checkPage({ executablePath: CHROME!, srcdoc: srcdoc(CHART), width: 390, theme: "light" });
    expect(phone.loops).toBe(false);
    expect(phone.contentHeight).toBeLessThan(400);
  }, 120_000);

  it("hears a script error and a height that follows the frame", async () => {
    const broken = await checkPage({ executablePath: CHROME!, srcdoc: srcdoc("<p>x</p><script>draw()</script>"), width: 390, theme: "light" });
    expect(broken.console.some((line) => line.level === "error" && /draw/.test(line.text))).toBe(true);
    const bot = "<p>Signups</p>\n<div id=\"plot\"></div>\n<script>drawChart(plot)</script>";
    const [checkedBot] = await checkedThroughBotPage(bot);
    const counted = await checkPage(checkedBot!);
    expect(counted.console.find((line) => line.level === "error")?.text).toMatch(/drawChart is not defined \(line 3\)$/);
    const unmapped = await checkPage({ executablePath: CHROME!, srcdoc: srcdoc(bot), width: 728, theme: "dark" });
    expect(unmapped.console.find((line) => line.level === "error")?.text).not.toMatch(/\(line/);
    const chatty = await checkPage({ executablePath: CHROME!, srcdoc: srcdoc("<script>for (let i = 0; i < 500; i++) console.log(i); draw()</script>"), width: 390, theme: "dark" });
    expect(chatty.console.filter((line) => line.level === "log")).toHaveLength(40);
    expect(pageCheckRefusal(chatty)).toMatch(/draw/);
    const growing = await checkPage({ executablePath: CHROME!, srcdoc: srcdoc("<style>html,body{height:100%}.box{height:calc(100% + 40px)}</style><div class=box>grows</div>"), width: 728, theme: "dark" });
    expect(growing.loops).toBe(true);
  }, 120_000);

  it("measures a page at every reply width in one warm Chrome, fast once it is running", async () => {
    const page = srcdoc(CHART);
    await measurePage({ executablePath: CHROME!, srcdoc: page });
    const started = performance.now();
    const heights = await measurePage({ executablePath: CHROME!, srcdoc: page });
    const took = performance.now() - started;
    expect(heights.map(([width]) => width)).toEqual([320, 375, 430, 520, 640, 728, 760, 860]);
    for (const [, height] of heights) expect(height).toBeGreaterThan(160);
    expect(took).toBeLessThan(2_000);
  }, 120_000);
});
