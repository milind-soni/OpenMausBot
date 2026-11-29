import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";

import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { findChrome } from "../../server/testing/chrome-pipe.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { launchVerificationServer } from "../control-omb.ts";
import { ensureUiBrowser, UI_TOOLS_DIR } from "./control-omb-ui.ts";
import { openHeadlessChrome, type HeadlessPage } from "./headless-chrome.ts";
import { fixtureApi, mountPreview } from "./preview-fixture.ts";

const enabled = process.env.OMB_CDP_CHROME || process.env.OMB_UI_E2E === "1" || resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env });
const drawer = "#room-topics-drawer";
const topics = "[data-roomhead-identity] [data-room-topics]";
const field = '[data-tour="composer"] textarea';
const groupRow = (id: string) => `[data-sidebar-group-row="${id}"]`;
const chat = (id: string) => `[data-room-chat-thread="${id}"]`;
const row = (id: string) => `[data-feed-thread="${id}"]`;
const el = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

async function until(probe: (signal: AbortSignal) => Promise<boolean>, what: string) {
  const signal = AbortSignal.timeout(45_000);
  try {
    while (!(await probe(signal))) await delay(150, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new Error(`Timed out waiting for ${what}`, { cause: error });
  }
}

function roomUi(page: HeadlessPage) {
  const click = (selector: string) => page.until(`(() => { const b = ${el(selector)}; if (!b || b.disabled) return false; b.click(); return true; })()`);
  const visible = (selector: string) => page.until(el(selector));
  const gone = (selector: string) => page.until(`!${el(selector)}`);
  const key = async (key: string, code: number) => {
    for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code });
  };
  const menu = async (selector: string, label: string) => {
    await click(selector);
    await page.until(`(() => { const b = [...document.querySelectorAll('[data-thread-overlay]:not([inert]) button')].find(b => b.textContent === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true; })()`);
  };
  const point = async (selector: string) => {
    await page.until(`(() => { const e = ${el(selector)}; if (!e || e.closest('${drawer}')?.getAnimations().some(a => a.playState === 'running')) return false;
      const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })()`);
    const { x, y } = await page.evaluate(`(() => { const r=${el(selector)}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  return { click, point, visible, gone, key, menu,
    viewport: (width: number) => page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false }),
    focused: (selector: string) => page.until(`${el(selector)} && document.activeElement === ${el(selector)}`),
    type: (text: string) => page.send("Input.insertText", { text }),
    list: async () => { await click(topics); await visible(`${drawer} [data-feed-thread]`); },
    pick: async (id: string) => { await click(`${row(id)} > button:first-child`); await gone(drawer); await visible(chat(id)); },
  };
}

async function slide(page: HeadlessPage, open: boolean): Promise<Array<{ panel: { x: number; width: number } | null; resized: boolean }>> {
  return page.evaluate(`(async () => {
    await Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().endTime < 1000).map(a => a.finished.catch(() => {})));
    const chat = ${el("[data-room-chat]")}, before = chat.getBoundingClientRect(), frames = [], start = performance.now();
    ${el(open ? topics : `${drawer} button[aria-label="Close"]`)}.click();
    await new Promise(done => { const tick = t => {
      const panel = ${el(drawer)}?.getBoundingClientRect();
      frames.push({ panel: panel ? { x: Math.round(panel.left - before.left), width: Math.round(panel.width) } : null,
        resized: Math.abs(chat.getBoundingClientRect().width - before.width) > 1 });
      if (t - start < 450) requestAnimationFrame(tick); else done();
    }; requestAnimationFrame(tick); }); return frames;
  })()`);
}

it.skipIf(!enabled)("opens the room chat, slides Topics in and out at its left edge, and keeps replies and actions on the chosen topic", async ({ skip, onTestFinished }) => {
  const chrome = process.env.OMB_CDP_CHROME?.trim() || (await ensureUiBrowser()).chrome || findChrome();
  if (!chrome) {
    const reason = "No Chrome executable for the Topics UI test; set OMB_CDP_CHROME";
    if (process.env.OMB_UI_E2E === "1") throw new Error(reason);
    return skip(reason);
  }
  const fixture = await launchVerificationServer(process.env);
  onTestFinished(async () => {
    await fixture.close();
    expect(existsSync(fixture.info.dataDir)).toBe(false);
  }, 30_000);
  let browser: HeadlessPage | undefined, profile: string | undefined;
  try {
    const api = fixtureApi(fixture.info.url, { headers: { origin: fixture.info.url } });
    const idle = () => until(async (signal) => (await api("GET", "/api/bots", undefined, signal)).bots.every((bot: { busy: boolean }) => !bot.busy), "the bots to settle");
    await api("PATCH", "/api/config", { language: "en" });
    for (const bot of (await api("GET", "/api/bots")).bots) if (bot.defaultBot) await api("PATCH", `/api/bots/${bot.id}`, { welcomed: true });
    const bots: string[] = [];
    for (const name of ["Pepper", "Basil"]) bots.push((await api("POST", "/api/bots", { name })).bot.id);
    const room = async (name: string) => (await api("POST", "/api/groups", { name, memberIds: bots, setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[0] } } })).group as { id: string; threadId: string };
    const launch = await room("Launch room"), studio = await room("Studio room");
    const groupPath = `/api/groups/${launch.id}`;
    const snapshot = async () => (await api("GET", "/api/bots")).groups.find((g: { id: string }) => g.id === launch.id) as { threadId: string; tasks: { threadId: string; title: string; pinned?: boolean; closedAt?: number }[] };
    const messages = async (id: string, signal?: AbortSignal) => (await api("GET", `/api/threads/${id}/messages`, undefined, signal)).messages.map((m: { text?: string }) => m.text);
    const home = launch.threadId;
    const make = async () => (await api("POST", `${groupPath}/tasks`, { activate: false })).task.threadId as string;
    const logos = await make(), demo = await make();
    for (const [threadId, text] of [[home, "Launch checklist"], [logos, "Who has the logo files?"], [demo, "Book the demo room"]]) {
      await api("POST", `${groupPath}/messages`, { threadId, text }); await idle();
      await api("POST", `${groupPath}/read`, { threadId });
    }
    const preview = await mountPreview(fixture, { entry: "/scripts/testing/threads-preview.tsx", route: "/__topics.html", title: "Room topics", logLevel: "warn" });
    onTestFinished(() => preview.close(), 30_000);
    profile = mkdtempSync(join(tmpdir(), "omb-room-topics-chrome-"));
    const page = browser = await openHeadlessChrome(profile, chrome);
    const ui = roomUi(page);
    await ui.viewport(1440);
    await page.send("Page.navigate", { url: preview.previewUrl });
    await page.until(el(groupRow(launch.id)), 240_000);
    await ui.point(groupRow(launch.id)); await ui.visible(`${chat(home)} ${field}`); await ui.visible(`${drawer} ${row(logos)}`);
    await ui.gone("[data-thread-panel], [data-room-panel]"); await ui.focused(drawer);
    await ui.point(groupRow(studio.id)); await ui.visible(`${chat(studio.threadId)} ${field}`); await ui.visible(drawer);
    await ui.point(groupRow(launch.id)); await ui.visible(`${drawer} ${row(home)}`);
    await ui.point(`${chat(home)} ${field}`); await ui.gone(drawer); await ui.focused(`${chat(home)} ${field}`); await ui.type("An unsent checklist note");
    await ui.point(groupRow(launch.id)); await ui.focused(drawer); await ui.key("Escape", 27); await ui.gone(drawer);
    expect(await page.evaluate(`${el(`${chat(home)} ${field}`)}.value`)).toBe("An unsent checklist note");
    await ui.point("[data-room-name]"); await ui.visible(drawer); await ui.gone("[data-room-panel]");
    await ui.point(`${drawer} button[aria-label="Open settings for Launch room"]`); await ui.gone(drawer); await ui.visible("[data-room-panel]");
    await ui.point(groupRow(launch.id)); await ui.gone("[data-room-panel]"); await ui.focused(drawer); await ui.key("Escape", 27); await ui.gone(drawer);
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
    for (const width of [1440, 800]) {
      await ui.viewport(width); await ui.visible(topics);
      const entering = await slide(page, true), leaving = await slide(page, false);
      const settled = entering.at(-1)?.panel;
      expect(entering.some(f => f.panel && f.panel.x < -20)).toBe(true);
      expect(settled?.x).toBe(0);
      expect(leaving.findLast(f => f.panel)?.panel?.x).toBeLessThan(-20);
      expect(leaving.at(-1)?.panel).toBeNull();
      const frames = [...entering, ...leaving];
      expect(frames.filter(f => f.resized || (f.panel && (f.panel.x > 1 || f.panel.width !== settled?.width)))).toEqual([]);
      await ui.gone(drawer); await ui.focused(topics);
    }
    await ui.viewport(1440);
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await ui.list();
    expect(await page.evaluate(`${el(drawer)}.getAnimations().length`)).toBe(0);
    expect(await page.evaluate("[...document.querySelectorAll('[data-feed-thread]')].map(e => e.dataset.feedThread)")).toEqual([demo, logos, home]);
    await ui.key("Escape", 27); await ui.gone(drawer); await ui.focused(topics);
    expect(await page.evaluate(`${el(`${chat(home)} ${field}`)}.value`)).toBe("An unsent checklist note");
    const sharedThread = (await snapshot()).threadId;
    expect(sharedThread).not.toBe(logos);
    await ui.list(); await ui.pick(logos); await ui.focused(`${chat(logos)} ${field}`);
    await ui.type("Reply to the logo topic"); await ui.key("Enter", 13);
    await until(async (signal) => (await messages(logos, signal)).includes("Reply to the logo topic"), "the reply on the chosen topic");
    expect((await snapshot()).threadId).toBe(sharedThread);
    await idle();
    expect(await messages(home)).not.toContain("Reply to the logo topic");
    expect((await snapshot()).tasks).toHaveLength(3);
    await ui.point(groupRow(studio.id)); await ui.visible(chat(studio.threadId));
    await ui.point(groupRow(launch.id)); await ui.visible(chat(logos)); await ui.visible(`${drawer} ${row(logos)}`);
    await page.send("Page.reload"); await ui.visible(chat(logos)); await ui.gone(drawer);
    await ui.list(); await ui.pick(home); expect(await page.evaluate(`${el(`${chat(home)} ${field}`)}.value`)).toBe("An unsent checklist note");

    await ui.point(groupRow(studio.id)); await ui.visible(chat(studio.threadId)); await ui.visible(drawer);
    await ui.click(`[data-sidebar-room="${launch.id}"] button[aria-label="New thread"]`);
    const draft = `${drawer} [data-room-feed-composer] textarea`;
    await ui.focused(draft); expect((await snapshot()).tasks).toHaveLength(3);
    await ui.key("Escape", 27); await ui.gone(drawer);
    await ui.click('button[aria-label="New or share"]'); await ui.click(`[data-plus-room-thread="${launch.id}"]`);
    await ui.focused(draft); await ui.type("Draft the outage email"); await ui.key("Enter", 13); await ui.gone(drawer);
    await page.until(`${el("[data-room-chat] [role=log]")}?.textContent.includes('Draft the outage email')`); await idle();
    const started = await page.evaluate(`${el("[data-room-chat]")}.dataset.roomChatThread`);
    expect([home, logos, demo]).not.toContain(started); expect((await snapshot()).tasks).toHaveLength(4);
    expect(await messages(started)).toContain("Draft the outage email");

    await ui.list();
    const more = (id: string) => `${row(id)} button[aria-expanded]`;
    for (const threadId of [logos, demo]) await api("POST", `${groupPath}/read`, { threadId });
    await ui.menu(more(demo), "Close"); await api("PATCH", `${groupPath}/tasks/${logos}`, { closed: true });
    await page.until(`${el("[data-feed-fold]")}?.textContent === '2 closed threads'`);
    await ui.click("[data-feed-fold]"); await ui.visible(`${row(demo)} [data-feed-closed]`); await ui.pick(logos);
    await ui.visible("[data-thread-closed]"); await ui.click("[data-thread-reopen]"); await ui.gone("[data-thread-closed]");
    await ui.list(); await ui.menu(more(logos), "Pin"); await ui.visible(`${row(logos)} [data-feed-pinned]`);
    await ui.pick(started); await ui.list(); await ui.menu(more(logos), "Archive"); await ui.gone(row(logos));
    await ui.click("[data-feed-archived-toggle]"); await ui.menu(more(logos), "Unarchive"); await ui.pick(logos);
    const heading = "[data-roomhead-identity]", actions = `${heading} button[aria-expanded]:not([aria-haspopup])`;
    await ui.menu(actions, "Rename thread");
    await ui.focused(`${heading} input`); await ui.type("Logo files"); await ui.key("Enter", 13);
    await page.until(`${el(`${heading} h2`)}?.textContent === 'Logo files'`);
    await ui.point(groupRow(studio.id)); await ui.visible(chat(studio.threadId)); await ui.point("[data-sidebar-inbox]");
    await ui.click("[data-inbox-pinned] [data-pinned-row]"); await ui.visible(chat(logos)); await ui.gone(drawer);
    await ui.visible("[data-inbox-panel]"); await ui.click("[data-sidebar-inbox]");
    await ui.list(); await ui.click("[data-feed-fold]"); await ui.menu(more(demo), "Delete thread");
    const confirm = `(() => { const b = [...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent === 'Delete thread'); b?.click(); return Boolean(b); })()`;
    await page.until(confirm); await ui.gone(row(demo)); await ui.focused(drawer); await ui.key("Escape", 27); await ui.gone(drawer);
    await ui.menu(actions, "Delete thread"); await page.until(confirm); await ui.visible(chat(home));
    expect((await snapshot()).threadId).toBe(home);
    await ui.viewport(390); await ui.gone(topics); await ui.gone(drawer); await ui.visible('main[data-look="chat"] [role=log]');
    if (process.env.OMB_UI_EVIDENCE_DIR) {
      const dir = resolve(process.env.OMB_UI_EVIDENCE_DIR); mkdirSync(dir, { recursive: true }); await ui.viewport(1440); await ui.list();
      writeFileSync(join(dir, "room-topics-left.png"), await page.capture());
    }
  } finally {
    browser?.close();
    const exited = !browser || await browser.exited(10_000);
    expect.soft(exited, `Chrome did not exit; keeping its profile at ${profile}`).toBe(true);
    if (exited && profile) await removeTempDir(profile);
  }
}, 600_000);
