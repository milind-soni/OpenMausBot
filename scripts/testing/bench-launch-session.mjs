// What scripts/bench-launch.mjs --session does with the app's real window once it is at rest: ten still seconds, the long
// chat scrolled to its top and back, switches between two chats, and a long reply twice (its cost, then its frames).
// Every number is of this Electron: the page's own counters, and the CPU and memory of all its processes.
import { app } from "electron";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PAGE_COUNTERS = ["TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "LayoutCount", "RecalcStyleCount"];
const BUSY = `document.querySelector('button[aria-label="Stop this turn"]')`;
const START = (frames) => `(() => {
  const s = window.__session = { long: [], slow: [], frames: [], on: true };
  s.seen = ["longtask", "long-animation-frame"].map((type, i) => {
    const o = new PerformanceObserver((list) => { for (const e of list.getEntries()) (i ? s.slow : s.long).push(Math.round(e.duration)); });
    o.observe({ type });
    return o;
  });
  let last = performance.now();
  const step = () => { const now = performance.now(); s.frames.push(now - last); last = now; if (s.on) requestAnimationFrame(step); };
  if (${frames}) requestAnimationFrame(step);
})()`;
const STOP = `(() => {
  const s = window.__session;
  s.on = false;
  for (const o of s.seen) o.disconnect();
  return { long: s.long, slow: s.slow, frames: s.frames.slice(1), nodes: document.getElementsByTagName("*").length, rows: document.querySelectorAll("[data-mid]").length };
})()`;
/** Counted from Enter, because until the bot starts a person sees only the own message. `comes` and `stands` ask the page for
 * the reply's text: a page that draws nothing has no late frame either. */
const REPLY_ENDS = ({ comes, stands }) => `new Promise((done) => {
  const sent = window.__sentAt;
  let from = 0, gone = 0, live = false;
  const look = () => {
    const now = performance.now();
    if (${BUSY}) { from ||= now; gone = 0; live ||= ${comes}; } else if (from) gone ||= now;
    if (gone && now - gone > 700) done({ startedMs: Math.round(from - sent), ms: Math.round(gone - from), live, shown: ${stands} });
    else if (now - sent > 120000) done({ timedOut: true, from });
    else setTimeout(look, from ? 50 : 5);
  };
  look();
})`;
const SCROLLER = `(() => {
  let el = document.querySelector("[data-mid]");
  while (el && !(el.scrollHeight > el.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
  if (!el) return null;
  window.__scroller = el;
  const box = el.getBoundingClientRect();
  return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
})()`;
const SWITCH = (botId, ready) => `new Promise((done, fail) => {
  const start = performance.now();
  document.querySelector('[data-sidebar-bot-row="${botId}"]').click();
  const look = () => {
    if (${ready}) requestAnimationFrame(() => done(Math.round(performance.now() - start)));
    else if (performance.now() - start > 30000) fail(new Error("the other chat did not open within 30 s"));
    else setTimeout(look, 0);
  };
  look();
})`;

const round = (value, digits = 0) => Math.round(value * 10 ** digits) / 10 ** digits;
const at = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? null;

/** One number of every process, added up by kind: Browser is the app's main process, Tab a page, Utility the server and Chromium's own helpers. */
function byProcess(pick) {
  const out = {};
  for (const entry of app.getAppMetrics()) {
    const name = entry.type === "Utility" ? `Utility ${entry.name ?? entry.serviceName ?? ""}`.trim() : entry.type;
    out[name] = (out[name] ?? 0) + pick(entry);
  }
  return out;
}
const cpuMs = () => byProcess((entry) => (entry.cpu.cumulativeCPUUsage ?? 0) * 1000);

export async function useWindow(page, { botId, lastMessageId, otherBotId, reply: shows, pictures }) {
  const tools = page.debugger;
  tools.attach("1.3");
  await tools.sendCommand("Performance.enable", { timeDomain: "threadTicks" });
  // The window stays behind the others, so the page is told what a person's window tells it.
  await tools.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  const js = (code) => page.executeJavaScript(code, true);
  const counters = async () => {
    const { metrics } = await tools.sendCommand("Performance.getMetrics");
    return Object.fromEntries(metrics.filter((entry) => PAGE_COUNTERS.includes(entry.name)).map((entry) => [entry.name, entry.value]));
  };
  let last = performance.now(), stalls = [];
  const beat = setInterval(() => { const now = performance.now(); if (now - last > 60) stalls.push(Math.round(now - last - 10)); last = now; }, 10);
  const result = {};
  const measure = async (name, work, { frames = false } = {}) => {
    await js(START(frames));
    stalls = [];
    const before = await counters(), used = cpuMs(), from = performance.now();
    const answer = await work();
    const ms = performance.now() - from, after = await counters(), now = cpuMs(), seen = await js(STOP);
    const sorted = seen.frames.toSorted((a, b) => a - b);
    result[name] = {
      ms: round(ms), ...answer,
      page: Object.fromEntries(PAGE_COUNTERS.map((key) => [key, key.endsWith("Duration") ? round((after[key] - before[key]) * 1000) : after[key] - before[key]])),
      longTasks: seen.long.length, longTaskMs: seen.long.reduce((sum, value) => sum + value, 0), slowFrames: seen.slow.length, longestFrameMs: Math.max(0, ...seen.slow),
      ...(frames ? { frames: { count: sorted.length, p50: round(at(sorted, 0.5), 1), p95: round(at(sorted, 0.95), 1), max: round(sorted.at(-1) ?? 0, 1), over33ms: sorted.filter((value) => value > 33.4).length } } : {}),
      cpuMs: Object.fromEntries(Object.entries(now).map(([key, value]) => [key, round(value - (used[key] ?? 0))])),
      mainStalls: { count: stalls.length, ms: stalls.reduce((sum, value) => sum + value, 0), longest: Math.max(0, ...stalls) },
      nodes: seen.nodes, rows: seen.rows,
    };
    await sleep(700);
  };
  const picture = async (name) => { if (pictures) writeFileSync(join(pictures, `${name}.png`), (await page.capturePage()).toPNG()); };
  const reply = async () => {
    await js(`document.querySelector('.mention-editor[role="textbox"], [role="textbox"][aria-label^="Message "], textarea[aria-label^="Message "]').focus()`);
    await tools.sendCommand("Input.insertText", { text: "Write the long report, please." });
    const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await js("window.__sentAt = performance.now()");
    await tools.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...key });
    await tools.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    return { reply: await js(REPLY_ENDS(shows)) };
  };
  const wheel = async (deltaY) => {
    const { x, y } = await js(SCROLLER);
    for (let turn = 0; turn < 150; turn += 1) {
      await tools.sendCommand("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
      await sleep(16);
    }
    await sleep(500);
    return { top: await js("Math.round(window.__scroller.scrollTop)"), height: await js("window.__scroller.scrollHeight") };
  };
  try {
    await picture("rest");
    await measure("still", async () => { await sleep(10_000); });
    await measure("scrollUp", () => wheel(-600), { frames: true });
    await picture("top");
    await measure("scrollDown", () => wheel(600), { frames: true });
    const ready = `document.querySelector('[data-mid="${lastMessageId}"]')`;
    await measure("switches", async () => {
      const ms = { away: [], back: [] };
      for (let turn = 0; turn < 4; turn += 1) {
        ms.away.push(await js(SWITCH(otherBotId, `document.querySelector("[data-mid]") && !${ready}`)));
        await sleep(400);
        if (turn === 0) await picture("other");
        ms.back.push(await js(SWITCH(botId, ready)));
        await sleep(400);
      }
      return { switchMs: ms };
    });
    await measure("reply", reply);
    await picture("reply");
    await measure("replyFrames", reply, { frames: true });
    result.memoryMb = byProcess((entry) => Math.round((entry.memory?.workingSetSize ?? 0) / 1024));
  } catch (error) {
    result.error = String(error?.stack ?? error);
  }
  clearInterval(beat);
  tools.detach();
  return result;
}
