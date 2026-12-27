// A page drawn in front of the person while its bot still writes it, in the real renderer: a new page in a card and in the
// large view, a change to a page, and the bot's cursor at what it draws.
import { expect, it } from "vitest";

import { runControlOmb } from "../control-omb.ts";
import { PAGE_UI_LAUNCH_TIMEOUT, pageUiEnabled, withPageUi } from "./page-ui.ts";

const STYLE = `<style>[data-artboard]{box-sizing:border-box;width:390px;min-height:640px;padding:32px 24px;background:#fff;color:#1c1917;font:16px/24px system-ui;display:flex;flex-direction:column;gap:16px}
h1{margin:0;font-size:28px;line-height:34px}.row{display:flex;justify-content:space-between;padding:14px 16px;border:1px solid #d6d3d1;border-radius:12px}.go{padding:14px;border-radius:12px;background:#1f6f5c;color:#fff;text-align:center}</style>`;
const board = (name: string, title: string) => `<section data-artboard="${name}"><h1>${title}</h1><p>Change or cancel at any time.</p>
<div class="row"><span>Starter</span><span>$0 a month</span></div><div class="row"><span>Pro</span><span>$12 a month</span></div><div class="go">Continue</div></section>`;
const REPORT = `<script>setInterval(function () { parent.postMessage({ fixture: 'drawing', names: Array.from(document.querySelectorAll('[data-artboard]'), function (each) { return each.dataset.artboard; }),
  title: document.querySelector('h1').textContent, cursor: Boolean(document.querySelector('[data-mausbot-cursor][data-on]')) }, '*'); }, 60);</script>`;
type Report = { names: string[]; title: string; cursor: boolean };

const FIRST = `${STYLE}<main><div data-section="Plans">${board("Calm", "Choose a plan")}${board("Bold", "Pick yours")}</div></main>${REPORT}`;
const NEW = `${STYLE}<main>${board("Home", "Good morning")}${board("Search", "Find a place")}${board("Trip", "Your trip")}${board("Pay", "Pay for it")}</main>`;

(pageUiEnabled ? it : it.skip)("draws a page as its bot writes it, with the bot's cursor where the writing is", async () => {
  const slowly = (input: Record<string, unknown>) => [{ name: "show_html", server: "agents", chars: 60, everyMs: 90, input }];
  await withPageUi({ title: "Plans", html: FIRST, fixture: "drawing" }, async ({ info, calls, evaluate, settled, report, evidence, shot, skin }) => {
    const send = (text: string) => runControlOmb(["send", "--bot", info.botId, "--text", text, "--url", info.url]);
    const settledTurn = async () => expect((await runControlOmb(["wait", "--bot", info.botId, "--timeout", "90", "--url", info.url]) as { status: string }).status).toBe("settled");
    const has = (selector: string) => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`) as Promise<boolean>;
    const zoom = () => evaluate(`parseInt(document.querySelector('[data-page-draft-pane] [data-page-canvas]')?.textContent ?? '0', 10)`) as Promise<number>;
    await expect.poll(async () => (await report<Report>())?.names).toEqual(["Calm", "Bold"]);
    await evaluate(`document.querySelector('[data-page-fullscreen] [aria-label="Close page"]').click(); true`);
    await expect.poll(() => has("[data-page-fullscreen]")).toBe(false);

    // The drawing frame runs none of the page's scripts; what it says of itself is the canvas's own state.
    await evaluate(`window.addEventListener('message', (event) => {
      const frame = document.querySelector('[data-page-draft-pane] iframe');
      if (frame && event.source === frame.contentWindow && event.data?.method === 'mausbot/canvas-state') window.__drawing = { zoom: event.data.params.zoom, view: event.data.params.view, names: event.data.params.boards.map((each) => each.name), width: frame.clientWidth };
    }); true`);
    const pause = (ms: number) => evaluate(`new Promise((resolve) => setTimeout(() => resolve(true), ${ms}))`);

    // A new page: a card of its own, well before the page exists.
    calls(slowly({ title: "Travel", html: NEW }));
    await send("Draw a travel app");
    await expect.poll(() => has("[data-page-draft] iframe"), { timeout: 30_000, interval: 100 }).toBe(true);
    expect(await evaluate(`document.querySelectorAll('[data-app]').length`)).toBe(1);
    await expect.poll(() => evaluate(`document.querySelector('[data-page-draft]').getAttribute('aria-label')`)).toMatch(/^Travel, being drawn by /);
    await pause(1_500);
    await shot("draw-card");
    await settledTurn();
    await expect.poll(() => has("[data-page-draft]"), { timeout: 10_000 }).toBe(false);
    await expect.poll(() => evaluate(`document.querySelectorAll('[data-app]').length`)).toBe(2);

    // Opened while it is drawn: the canvas moves and zooms, and hands over to the page itself.
    calls(slowly({ title: "Travel two", html: NEW }));
    await send("Again, larger");
    await expect.poll(() => has("[data-page-draft-open]"), { timeout: 30_000, interval: 100 }).toBe(true);
    await evaluate(`document.querySelector('[data-page-draft-open]').click(); true`);
    await expect.poll(zoom, { timeout: 10_000, interval: 100 }).toBeGreaterThan(0);
    for (const at of [1, 2, 3]) {
      await pause(500);
      if (evidence) await shot(`draw-large-${at}`);
    }
    const drawn = await evaluate("window.__drawing") as { zoom: number; view: unknown; names: string[]; width: number };
    expect([drawn.names, drawn.view]).toEqual([["Home", "Search", "Trip", "Pay"], null]);
    expect((4 * 390 + 3 * 64) * (drawn.zoom / 100)).toBeLessThanOrEqual(drawn.width - 60);
    await settledTurn();
    await expect.poll(() => has("[data-page-fullscreen]"), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => has("[data-page-draft-pane]"), { timeout: 10_000 }).toBe(false);
    expect(await evaluate(`document.querySelector('[data-page-fullscreen]').getAttribute('aria-label')`)).toBe("Travel two");

    // A change to a page that is open: drawn over it, from the page as it was, with a way back to the page.
    const thread = await evaluate(`fetch('/api/bots').then((answer) => answer.json()).then(({ bots }) => bots.find((each) => each.id === ${JSON.stringify(info.botId)}).threadId)`) as string;
    const plans = await evaluate(`document.querySelector('[data-app]').dataset.app`) as string;
    await evaluate(`import('/src/lib/open-page.ts').then(({ askForPage }) => { askForPage(${JSON.stringify(thread)}, ${JSON.stringify(plans)}); return true; })`);
    await expect.poll(() => evaluate(`document.querySelector('[data-page-fullscreen]')?.dataset.pageFullscreen`), { timeout: 15_000 }).toBe(plans);
    await expect.poll(async () => (await report<Report>())?.names).toEqual(["Calm", "Bold"]);
    calls(slowly({ title: "Plans", app_id: plans, html: FIRST.replace("Choose a plan", "Choose what fits") }));
    await send("Friendlier words");
    await expect.poll(() => has(`[data-page-fullscreen] [data-page-drawing=${JSON.stringify(plans)}]`), { timeout: 30_000, interval: 100 }).toBe(true);
    expect(await has("[data-page-draft]")).toBe(false);
    expect(await has("[data-design-toolbar]")).toBe(false);
    await pause(900);
    await shot("draw-change");
    await settledTurn();
    await expect.poll(() => has("[data-page-drawing]"), { timeout: 10_000 }).toBe(false);
    await expect.poll(async () => (await report<Report>()).title, { timeout: 15_000 }).toBe("Choose what fits");
    await expect.poll(() => has("[data-design-toolbar]")).toBe(true);

    // One more design, sent whole: it joins its section, and the cursor goes to it.
    await skin("daylight");
    calls([{ name: "show_html", server: "agents", input: { title: "Plans", app_id: plans, add: true, html: `<div data-section="Plans">${board("Playful", "Pick a treat")}</div>` } }]);
    await send("One more");
    await expect.poll(async () => { const page = await report<Report>(); return [page.names.join(), page.cursor]; }, { timeout: 30_000, interval: 60 }).toEqual(["Calm,Bold,Playful", true]);
    await shot("draw-add");
    await expect.poll(async () => (await report<Report>()).cursor, { timeout: 10_000 }).toBe(false);
    expect((await settled<Report>()).title).toBe("Choose what fits");
  });
}, PAGE_UI_LAUNCH_TIMEOUT + 240_000);
