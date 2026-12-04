// Screenshots of the running app (the Vite UI on the fixture) in a headless Chrome with a throwaway profile: 390, 768 and
// 1440 wide in Midnight (dark) and Daylight (light), and one annotated copy of each state at 1440 in Midnight.
// node --experimental-strip-types proof/hars-html-visuals/shoot.ts <app url> <ids.json> <gate file> <phase: stream|shots>
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openHeadlessChrome, type HeadlessPage } from "../../scripts/testing/headless-chrome.ts";

const [appUrl, idsFile, gate, phase] = process.argv.slice(2) as [string, string, string, "stream" | "shots"];
const ids = JSON.parse(readFileSync(idsFile, "utf8")) as Record<string, string>;
const OUT = new URL("final/", import.meta.url);
const SIZES = [{ width: 390, height: 844, mobile: true }, { width: 768, height: 1024, mobile: true }, { width: 1440, height: 900, mobile: false }];
const SKINS = [{ id: "midnight", scheme: "dark" }, { id: "daylight", scheme: "light" }] as const;

type Mark = { el: string; text: string; right?: boolean };
type State = { name: string; focus: string; marks: Mark[]; before?: string; after?: string; ready?: string };

const row = (id: string) => `document.querySelector('[data-app="${id}"]')`;
const inRow = (id: string, selector: string) => `${row(id)}?.querySelector(${JSON.stringify(selector)})`;
const SHOW_OPEN = (id: string) => `(() => { const b = ${inRow(id, "[data-page-open]")}; if (b) b.style.opacity = "1"; })()`;
/** OMB keeps at most three pages live; a row whose frame the pool took shows its own "Open app", pressed here as a person would. */
const REOPEN = (id: string) => `[...(${row(id)}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === "Open app")?.click()`;

const OVERLAY = `(marks, pageHeight, pageWidth) => {
  document.getElementById("proof-overlay")?.remove();
  const layer = document.createElement("div");
  layer.id = "proof-overlay";
  layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;font:600 12px system-ui,sans-serif";
  const legend = document.createElement("div");
  legend.id = "proof-legend";
  legend.style.cssText = "position:absolute;left:0;right:0;top:" + pageHeight + "px;background:#b00020;color:#fff;padding:6px 10px;display:flex;flex-wrap:wrap;gap:4px 16px";
  marks.forEach((mark, i) => {
    const el = (0, eval)(mark.el);
    const n = String(i + 1);
    const item = document.createElement("span");
    item.textContent = n + ". " + mark.text + (el ? "" : " (not on screen)");
    legend.appendChild(item);
    if (!el) return;
    const r = el.getBoundingClientRect();
    const box = document.createElement("div");
    box.style.cssText = "position:absolute;border:2px solid #e00;border-radius:4px;left:" + Math.max(1, r.left - 3) + "px;top:" + Math.max(1, r.top - 3) + "px;width:" + Math.min(r.width + 2, pageWidth - Math.max(1, r.left - 3) - 3) + "px;height:" + Math.min(r.height + 2, pageHeight - Math.max(1, r.top - 3) - 3) + "px";
    layer.appendChild(box);
    const badge = document.createElement("div");
    badge.textContent = n;
    const side = mark.right ? (r.right + 30 <= pageWidth ? r.right + 6 : null) : r.left >= 30 ? r.left - 28 : r.right + 30 <= pageWidth ? r.right + 6 : null;
    const left = side ?? Math.min(Math.max(2, r.left), pageWidth - 24);
    const top = side === null ? (r.top - 28 >= 0 ? r.top - 27 : r.bottom + 6) : Math.max(2, r.top - 1);
    badge.style.cssText = "position:absolute;width:20px;height:20px;border-radius:10px;background:#e00;color:#fff;display:flex;align-items:center;justify-content:center;left:" + left + "px;top:" + top + "px";
    layer.appendChild(badge);
  });
  layer.appendChild(legend);
  document.body.appendChild(layer);
}`;

const DISMISS = `[...document.querySelectorAll("button")].filter((b) => b.textContent.trim() === "Not now"
  || (b.textContent.trim() === "Done" && b.closest("[role=dialog],dialog,div")?.parentElement?.textContent.includes("Simple mode"))).forEach((b) => b.click())`;
const PIN = (height: number) => `(() => { const s = document.getElementById("proof-pin") ?? document.head.appendChild(Object.assign(document.createElement("style"), { id: "proof-pin" }));
  s.textContent = "html,body,#root{height:${height}px!important;max-height:${height}px!important;overflow:hidden!important}.h-dvh,.h-screen,.min-h-dvh,.h-svh{height:${height}px!important;max-height:${height}px!important;min-height:0!important}"; })()`;

async function shot(page: HeadlessPage, size: (typeof SIZES)[number], file: string, state: State, annotate: boolean) {
  await page.evaluate(PIN(size.height));
  await page.evaluate(DISMISS);
  await delay(300);
  if (state.before) { await page.evaluate(state.before); await delay(900); }
  if (state.ready) await page.until(state.ready, 20_000).catch(() => console.log("not live after reopening:", file));
  await page.evaluate(`(${state.focus})?.scrollIntoView({ block: "center" })`);
  await delay(700);
  await page.evaluate(`(${state.focus})?.scrollIntoView({ block: "center" })`);
  await delay(400);
  let legend = 0;
  if (annotate) {
    await page.evaluate(`(${OVERLAY})(${JSON.stringify(state.marks)}, ${size.height}, ${size.width})`);
    legend = Math.ceil(await page.evaluate(`document.getElementById("proof-legend").getBoundingClientRect().height`));
    await page.send("Emulation.setDeviceMetricsOverride", { ...size, height: size.height + legend, deviceScaleFactor: 1 });
    await delay(400);
    await page.evaluate(`(${OVERLAY})(${JSON.stringify(state.marks)}, ${size.height}, ${size.width})`);
    await delay(200);
  }
  writeFileSync(new URL(file, OUT), await page.capture());
  if (annotate) {
    await page.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 1 });
    await page.evaluate(`document.getElementById("proof-overlay")?.remove()`);
  }
  if (state.after) { await page.evaluate(state.after); await delay(600); }
  console.log("wrote", file);
}

const fitMarks = (id: string, what: string): Mark[] => [
  { el: inRow(id, "[data-app-box]"), text: `${what}: on the chat's background, the reply's width, no card, header or side padding` },
  { el: inRow(id, "iframe"), text: "the frame is the page's own height: no inner scrollbar", right: true },
  { el: inRow(id, "[data-page-open]"), text: "Open: the page pane (or full screen without one); shown on hover, always on touch", right: true },
];

const STATES: State[] = [
  { name: "01-chart-in-reply", focus: row(ids.chart!), before: `${REOPEN(ids.chart!)}; ${SHOW_OPEN(ids.chart!)}`, ready: `!!${inRow(ids.chart!, "iframe")}`, marks: fitMarks(ids.chart!, "bar chart") },
  { name: "02-diagram-in-reply", focus: row(ids.diagram!), before: `${REOPEN(ids.diagram!)}; ${SHOW_OPEN(ids.diagram!)}`, ready: `!!${inRow(ids.diagram!, "iframe")}`, marks: fitMarks(ids.diagram!, "diagram") },
  { name: "03-table-note-in-reply", focus: row(ids.table!), before: `${REOPEN(ids.table!)}; ${SHOW_OPEN(ids.table!)}`, ready: `!!${inRow(ids.table!, "iframe")}`, marks: fitMarks(ids.table!, "table with a note") },
  { name: "04-card-switch-off", focus: row(ids.before!), before: REOPEN(ids.before!), ready: `!!${inRow(ids.before!, "iframe")}`, marks: [
    { el: row(ids.before!), text: "the same request with the switch off: today's card, unchanged (title, footer, clipped 296px preview)" },
  ] },
  { name: "05-open-large", focus: `document.querySelector("[data-app-fit]")`, before: `${REOPEN(ids.chart!)}; setTimeout(() => ${inRow(ids.chart!, "[data-page-open]")}?.click(), 3000)`, ready: `!!document.querySelector("[data-page-pane] iframe")`, after: `${inRow(ids.chart!, "[data-page-open]")}?.click()`, marks: [
    { el: `[...document.querySelectorAll("iframe[data-app-frame]")].find((f) => !f.closest("[data-app-fit]"))`, text: "opened large in the page pane that already exists" },
    { el: `[...document.querySelectorAll("[data-page-pane] button")].at(-1)`, text: "the pane's own close; the chat comes back with the page in the reply", right: true },
  ] },
];

async function open(size: (typeof SIZES)[number], skin: (typeof SKINS)[number]) {
  const page = await openHeadlessChrome(mkdtempSync(join(tmpdir(), "omb-proof-chrome-")));
  await page.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.mobile });
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: skin.scheme }] });
  await page.send("Page.navigate", { url: appUrl });
  await page.until(`!!document.querySelector("main")`, 30_000);
  await delay(1500);
  await page.evaluate(DISMISS);
  await page.until(`!!${row(ids.table!)} && document.querySelectorAll("iframe[data-app-frame]").length >= 2`, 90_000);
  await delay(2000);
  return page;
}

if (phase === "stream") {
  // One window watches the three pages while the turn's reply streams and ends: frame mounts, size changes, DOM changes.
  const page = await open(SIZES[2]!, SKINS[0]);
  try {
    await page.evaluate(`(() => {
      const keys = ${JSON.stringify([ids.chart, ids.diagram, ids.table])};
      window.__redraws = { mutations: 0, frameHeights: 0, frameMounts: 0, loads: 0 };
      for (const key of keys) {
        const el = document.querySelector('[data-app="' + key + '"]');
        el?.querySelectorAll("iframe").forEach((f) => f.addEventListener("load", () => window.__redraws.loads++));
        new MutationObserver((list) => { for (const m of list) { window.__redraws.mutations++;
          if (m.type === "attributes" && m.target.tagName === "IFRAME") window.__redraws.frameHeights++;
          if (m.type === "childList" && [...m.addedNodes].some((n) => n.tagName === "IFRAME")) window.__redraws.frameMounts++; } })
          .observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
      }
    })()`);
    writeFileSync(gate, "finish");
    await delay(6000);
    const counts = await page.evaluate("window.__redraws");
    console.log("redraws of the three pages while the reply streamed and ended:", JSON.stringify(counts));
    writeFileSync(new URL("07-redraws.json", OUT), `${JSON.stringify(counts, null, 2)}\n`);
  } finally {
    page.close();
  }
} else {
  const only = process.env.SHOOT_ONLY;
  const widths = process.env.SHOOT_WIDTHS?.split(",").map(Number);
  for (const skin of SKINS) for (const size of SIZES) {
    if (widths && !widths.includes(size.width)) continue;
    const page = await open(size, skin);
    try {
      for (const state of STATES) {
        if (only && !only.split(",").some((name) => state.name.startsWith(name))) continue;
        if (state.name === "05-open-large" && size.width < 1440) continue;
        await shot(page, size, `${state.name}-${skin.id}-${size.width}.png`, state, false);
        if (size.width === 1440 && skin.id === "midnight") await shot(page, size, `${state.name}-annotated.png`, state, true);
      }
      if (!only && size.width === 1440 && skin.id === "midnight") {
        // The person's system turns light while the page is open: the page follows without reloading.
        await page.evaluate(`(() => { window.__reloads = 0; window.__frame = ${inRow(ids.chart!, "iframe")}; window.__frame?.addEventListener("load", () => window.__reloads++); })()`);
        await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
        await delay(1500);
        const reloads = await page.evaluate(`window.__reloads`);
        const same = await page.evaluate(`window.__frame === ${inRow(ids.chart!, "iframe")}`);
        const state: State = { name: "08-skin-follows-while-open", focus: row(ids.chart!), before: SHOW_OPEN(ids.chart!), marks: [
          { el: inRow(ids.chart!, "iframe"), text: `system turned light while open: the page restyled to Daylight; same frame ${same ? "yes" : "no"}, reloads ${reloads}` },
        ] };
        await shot(page, size, `${state.name}-annotated.png`, state, true);
      }
    } finally {
      page.close();
    }
  }
}
