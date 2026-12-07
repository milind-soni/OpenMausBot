// The heights a bot's page in the reply opens at, measured in the warm Chrome when the page is shown (as T3 Code does at
// publish), so the row goes in at its final height for its width and nothing under it moves. Measured once per page:
// a page checked first, or shown again, is known already.
import { createHash } from "node:crypto";

import { botHtmlDocument } from "../shared/app-frame/document.ts";
import { measurePage } from "./page-check.ts";
import type { DrawPriority } from "./page-chrome.ts";

export type PageHeights = Array<[number, number]>;
/** What a page is measured from: its document, and a key for the page's own content (the title does not change its height). */
export interface MeasureInput { srcdoc: string; key: string }
export type PageMeasurer = (page: MeasureInput, priority?: DrawPriority) => Promise<PageHeights | null>;

/** How long showing a page may wait for its heights; past this it is shown without and they are added when measured. */
export const MEASURE_BUDGET_MS = 400;
const KNOWN_PAGES = 200;

export function measureInput(page: { html: string; title: string; format?: "jsx" }): MeasureInput {
  const { srcdoc } = botHtmlDocument({ messageId: "measure", rev: 0, html: page.html, title: page.title, ...(page.format ? { format: page.format } : {}) });
  return { srcdoc, key: createHash("sha256").update(`${page.format ?? "html"}\0${page.html}`).digest("hex") };
}

/** Draws in Chrome take turns, one at a time however many bots ask: a bot waiting on its page goes first. */
const turns: Record<DrawPriority, Array<() => void>> = { now: [], later: [] };
let drawing = false;
export function takeDrawTurn<T>(priority: DrawPriority, run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    turns[priority].push(() => { void run().then(resolve, reject).finally(() => { drawing = false; next(); }); });
    next();
  });
}
function next() {
  if (drawing) return;
  const go = turns.now.shift() ?? turns.later.shift();
  if (!go) return;
  drawing = true;
  go();
}

const known = new Map<string, PageHeights>();
export function rememberHeights(key: string, heights: PageHeights): void {
  known.delete(key);
  known.set(key, heights);
  while (known.size > KNOWN_PAGES) known.delete(known.keys().next().value!);
}
export function knownHeights(key: string): PageHeights | undefined {
  return known.get(key);
}

/** Measures in this computer's Chrome; null when there is no Chrome or the measure failed. Chrome is looked up once (on
 * Windows the lookup asks the registry, which blocks); the same page measured twice at once is measured once. */
export function chromeMeasurer(chrome: () => string | null, run: typeof measurePage = measurePage): PageMeasurer {
  let found: string | null | undefined;
  const inFlight = new Map<string, Promise<PageHeights | null>>();
  return ({ srcdoc, key }, priority = "now") => {
    const hit = knownHeights(key);
    if (hit) return Promise.resolve(hit);
    const already = inFlight.get(key);
    if (already) return already;
    const measured = takeDrawTurn(priority, async () => {
      if (found === undefined) found = chrome();
      return found ? run({ executablePath: found, srcdoc, priority }) : [];
    }).then((heights) => {
      if (!heights.length) return null;
      rememberHeights(key, heights);
      return heights;
    }, () => null).finally(() => inFlight.delete(key));
    inFlight.set(key, measured);
    return measured;
  };
}

/** The heights if they come within `budgetMs`, else undefined (they keep coming, for `later`). */
export function withinBudget(measuring: Promise<PageHeights | null>, budgetMs = MEASURE_BUDGET_MS): Promise<PageHeights | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
    timer.unref?.();
  });
  return Promise.race([measuring.then((heights) => heights ?? undefined), late]).finally(() => clearTimeout(timer));
}
