// A canvas of many screens in the real renderer: sections, pages, playing the screens, tweaks, notes and drawings, asking
// the bot about a part, and the other pages of the chat.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { runControlOmb } from "../control-omb.ts";
import { PAGE_UI_LAUNCH_TIMEOUT, pageUiEnabled, withPageUi } from "./page-ui.ts";

const screen = (id: string, name: string, inner: string) => `<section data-artboard="${name}" id="${id}"><h1>${name.slice(3)}</h1>${inner}</section>`;
const PAGE = `<!DOCTYPE html><html><head><style data-tweaks>:root { --accent: #a34a17; --gap: 16px }</style><style>
[data-artboard] { box-sizing: border-box; width: 390px; min-height: 700px; padding: 32px 24px; background: #fff; color: #1c1917; font: 16px/24px system-ui; display: flex; flex-direction: column; gap: var(--gap); }
h1 { margin: 0; font-size: 28px; line-height: 34px; } a { display: block; padding: 14px; border-radius: 10px; background: var(--accent); color: #fff; text-align: center; text-decoration: none; } #a3 { min-height: 1600px; }
</style></head><body><main>
<div data-section="A. Sign in">${screen("a1", "A1 Welcome", '<p>Pay and get paid.</p><a href="#a2">Start</a>')}${screen("a2", "A2 Your code", '<label><input type="checkbox"> Remember me</label><a href="#A3%20Done">Continue</a><a href="#back">Not now</a>')}${screen("a3", "A3 Done", "<p>You are in.</p>")}</div>
<div data-section="B. Pay someone">${screen("b1", "B1 Amount", '<p>How much?</p>')}</div>
</main>
<script type="application/json" data-tweaks>[{"var":"--accent","label":"Accent","type":"color","options":["#a34a17","#1f6f5c"]},{"var":"--gap","label":"Spacing","type":"range","min":8,"max":40,"step":4,"unit":"px"}]</script>
<script>setInterval(function () {
  var rect = function (element) { if (!element) return null; var r = element.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
  var all = function (selector) { return Array.from(document.querySelectorAll(selector)); };
  parent.postMessage({ fixture: 'prototype', boards: all('[data-artboard]').map(rect), names: all('[data-artboard]').map(function (each) { return each.dataset.artboard; }), sections: all('[data-mausbot-section-name]').map(function (each) { return Object.assign({ text: each.textContent }, rect(each)); }),
    tools: all('[data-mausbot-tool=play]').map(rect), links: all('a').map(rect), box: rect(document.querySelector('input')), checked: document.querySelector('input').checked, heading: rect(document.querySelector('#b1 h1')),
    accent: getComputedStyle(document.querySelector('a')).backgroundColor, notes: all('[data-note]').map(function (each) { return Object.assign({ text: each.textContent }, rect(each)); }), drawings: all('[data-drawing]').map(rect), typing: Boolean(document.querySelector('[data-mausbot-typing]')),
    pages: all('[data-page]').map(function (each) { return each.dataset.page; }), width: innerWidth, height: innerHeight }, '*');
}, 80);</script></body></html>`;
type Rect = { left: number; top: number; width: number; height: number };
type Named = Rect & { text: string };
type Report = { boards: Rect[]; names: string[]; sections: Named[]; tools: Rect[]; links: Rect[]; box: Rect; checked: boolean; heading: Rect; accent: string; notes: Named[]; drawings: Rect[]; typing: boolean; pages: string[]; width: number; height: number };
const middle = (rect: Rect): [number, number] => [rect.left + rect.width / 2, rect.top + rect.height / 2];

(pageUiEnabled ? it : it.skip)("lays screens out in sections and pages, plays them, tunes them, and asks the bot about them", async () => {
  await withPageUi({ title: "Wallet", html: PAGE, fixture: "prototype" }, async ({ info, ui, evaluate, report: read, settled, mouse, key, over, drag, within, evidence, shot, skin }) => {
    const report = () => read<Report>();
    const now = <T>(pick: (page: Report) => T) => expect.poll(async () => { const page = await report(); return page ? pick(page) : undefined; }, { timeout: 15_000 });
    const press = async (at: [number, number]) => { await over(...at); await mouse("down"); await mouse("up"); };
    const text = (selector: string) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`) as Promise<string>;
    const menu = async (item: string) => {
      await expect.poll(() => evaluate(`Array.from(document.querySelectorAll('[role^=menuitem]'), (each) => each.textContent)`)).toContain(item);
      await evaluate(`Array.from(document.querySelectorAll('[role^=menuitem]')).find((each) => each.textContent === ${JSON.stringify(item)}).click(); true`);
    };
    const stored = async (download = false) => evaluate(`(async () => {
      const row = document.querySelector('[data-page-fullscreen]').dataset.pageFullscreen;
      const bot = (await (await fetch('/api/bots')).json()).bots.find((each) => each.id === ${JSON.stringify(info.botId)});
      const path = '/api/threads/' + bot.threadId + '/messages/' + row + '/app';
      return ${download} ? await (await fetch(path + '/download')).text() : (await (await fetch(path)).json()).srcdoc;
    })()`) as Promise<string>;

    await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-design-panel]'))`), { timeout: 15_000 }).toBe(true);
    const laid = await settled<Report>();
    expect(laid.sections.map((each) => each.text)).toEqual(["A. Sign in", "B. Pay someone"]);
    expect([laid.boards[0]!.top, laid.boards[1]!.top].map(Math.round)).toEqual([laid.boards[2]!.top, laid.boards[2]!.top].map(Math.round));
    expect(laid.boards[3]!.top).toBeGreaterThan(laid.boards[2]!.top + laid.boards[2]!.height);
    expect(Math.round(laid.boards[3]!.left)).toBe(Math.round(laid.boards[0]!.left));
    laid.sections.forEach((each, index) => expect(each.top + each.height).toBeLessThanOrEqual(laid.boards[index ? 3 : 0]!.top));
    // More screens than fit at a readable size: it opens on the first ones, and Fit shows the rest.
    expect(Math.round(laid.boards[0]!.width)).toBeGreaterThanOrEqual(120);
    if (evidence) for (const name of ["daylight", "midnight"] as const) { await skin(name); await shot(`flow-${name}`); }

    // Play, from the button above the first screen: links move between screens, and what is filled in stays there.
    const { tools } = await settled<Report>();
    await press(middle(tools[0]!));
    await expect.poll(() => text("[data-design-playing]"), { timeout: 15_000 }).toBe("A1 Welcome1 of 4");
    await within("player");
    await now((page) => page.links[0]!.width > 300).toBe(true);
    await shot("flow-play");
    await press(middle((await settled<Report>()).links[0]!));
    await expect.poll(() => text("[data-design-playing]")).toBe("A2 Your code2 of 4");
    await press(middle((await settled<Report>()).box));
    await now((page) => page.checked).toBe(true);
    await press(middle((await report()).links[1]!));
    await expect.poll(() => text("[data-design-playing]")).toBe("A3 Done3 of 4");
    const top = (await settled<Report>()).boards[2]!.top;
    await mouse("wheel", "4000");
    await now((page) => Math.round(page.boards[2]!.top + page.boards[2]!.height - page.height)).toBe(0);
    expect(top).toBe(0);
    await ui("click", "--name", "Go back");
    await expect.poll(() => text("[data-design-playing]")).toBe("A2 Your code2 of 4");
    await now((page) => page.checked).toBe(true);
    await ui("click", "--name", "Start again");
    await expect.poll(() => text("[data-design-playing]"), { timeout: 15_000 }).toBe("A1 Welcome1 of 4");
    await now((page) => page.checked).toBe(false);
    await key("ArrowRight");
    await expect.poll(() => text("[data-design-playing]")).toBe("A2 Your code2 of 4");
    await key("Escape");
    await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-design-player]'))`)).toBe(false);
    await within("canvas");
    await now((page) => [page.checked, page.pages.length]).toEqual([false, 0]);

    // Tweaks: one control changes every screen, and is a step to take back.
    await ui("click", "--name", "Tweaks");
    await ui("click", "--name", "#1f6f5c");
    await now((page) => page.accent).toBe("rgb(31, 111, 92)");
    await shot("flow-tweaks");
    await ui("click", "--name", "Undo");
    await now((page) => page.accent).toBe("rgb(163, 74, 23)");
    await ui("click", "--name", "Redo");
    await now((page) => page.accent).toBe("rgb(31, 111, 92)");

    // A note and a drawing lie on the canvas beside the screens.
    await evaluate(`Array.from(document.querySelectorAll('[data-page-canvas] button'))[1].click(); true`);
    const space = await settled<Report>();
    const free: [number, number] = [space.boards[3]!.left + space.boards[3]!.width + 60, space.boards[3]!.top + 20];
    await ui("click", "--name", "Note");
    await press(free);
    await now((page) => page.typing).toBe(true);
    for (const letter of ["A", "s", "k"]) await key(letter);
    await key("Enter");
    await now((page) => page.notes.map((each) => each.text)).toEqual(["Ask"]);
    await ui("click", "--name", "Pencil");
    await drag([free[0] + 10, free[1] + 80], [free[0] + 90, free[1] + 130]);
    await now((page) => page.drawings.length).toBe(1);
    const drawn = (await report()).drawings[0]!;
    expect([Math.abs(drawn.left - free[0] - 10) < 8, Math.abs(drawn.width - 80) < 12]).toEqual([true, true]);
    await key("v");
    await shot("flow-notes");
    await expect.poll(stored, { timeout: 15_000 }).toContain("data-drawing");
    const html = await stored();
    expect(html).toMatch(/<aside data-note=""[^>]*>Ask<\/aside>/);
    expect(html).toContain("--accent: #1f6f5c");
    expect(html).toContain('data-section="B. Pay someone"');
    expect(html.slice(html.lastIndexOf("<main>"), html.lastIndexOf("</main>"))).not.toMatch(/data-mausbot|inert/);
    expect(await stored(true)).not.toMatch(/<aside|<svg/);

    // A second page takes the first one's place on screen.
    await ui("click", "--name", "Pages");
    await menu("New page");
    await now((page) => [page.pages, page.boards.filter((each) => each.left > -10_000).length]).toEqual([["Page 1", "Page 2"], 1]);
    await expect.poll(stored, { timeout: 15_000 }).toContain('data-page="Page 2"');
    await ui("click", "--name", "Pages");
    await menu("Page 1");
    await now((page) => page.boards.filter((each) => each.left > -10_000).length).toBe(4);

    // Asked about what is selected, the bot hears which part it is, the words, and what was changed.
    await press(middle((await settled<Report>()).heading));
    await evaluate(`document.querySelector('[data-design-ask]').click(); true`);
    await expect.poll(() => text("[data-design-askbox]")).toContain("Amount");
    await evaluate(`(() => { const field = document.querySelector('[data-design-askbox] textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, 'Make this friendlier'); field.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await shot("flow-ask");
    await ui("click", "--name", "Send");
    const heard = () => { try { return JSON.stringify(JSON.parse(readFileSync(join(info.dataDir, "fake-claude-dump.json"), "utf8")).prompt); } catch { return ""; } };
    await expect.poll(heard, { timeout: 30_000 }).toContain("Make this friendlier");
    expect(heard()).toMatch(/B1 Amount.{0,20} > h1:nth-of-type\(1\)/);
    expect(heard()).toMatch(/added note .{0,4}Ask.{0,4} beside .{0,4}B1 Amount/);
    expect((await runControlOmb(["wait", "--bot", info.botId, "--timeout", "60", "--url", info.url]) as { status: string }).status).toBe("settled");

    // The bot answered with a page of its own: the two are a step apart.
    await expect.poll(() => text("[data-chat-pages]"), { timeout: 20_000 }).toBe("1 of 2");
    const first = await evaluate(`document.querySelector('[data-page-fullscreen]').dataset.pageFullscreen`);
    await ui("click", "--name", "Next page in this chat");
    await expect.poll(() => text("[data-chat-pages]"), { timeout: 20_000 }).toBe("2 of 2");
    expect(await evaluate(`Array.from(document.querySelectorAll('[data-page-fullscreen]'), (each) => each.dataset.pageFullscreen)`)).not.toContain(first);
  });
}, PAGE_UI_LAUNCH_TIMEOUT + 300_000);
