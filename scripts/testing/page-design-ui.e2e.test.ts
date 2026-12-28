// Editing a page's artboards by hand, in the real renderer and a sandboxed page: what the pointer, the keyboard and the
// panel change, what is saved, and what the bot is told.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { runControlOmb } from "../control-omb.ts";
import { PAGE_UI_LAUNCH_TIMEOUT, pageUiEnabled, withPageUi } from "./page-ui.ts";

const plan = (name: string, fill: string, ink: string) => `<section data-artboard="${name}" style="width:390px;background:${fill};color:${ink}">
<h1>Choose a plan</h1><p>Change or cancel at any time.</p>
<div class="plans"><div class="plan"><b>Starter</b><span>$0 a month</span></div><div class="plan"><b>Pro</b><span>$12 a month</span></div></div>
<button>Continue</button></section>`;
const PAGE = `<!DOCTYPE html><html><head><style>
section { box-sizing: border-box; padding: 32px 24px; min-height: 560px; font-family: system-ui; }
h1 { margin: 0 0 8px; font-size: 28px; line-height: 34px; } p { margin: 0 0 24px; } .plans { display: flex; flex-direction: column; gap: 12px; }
.plan { display: flex; justify-content: space-between; padding: 20px; border: 1px solid currentColor; border-radius: 12px; }
button { width: 100%; height: 52px; margin-top: 24px; border: 0; background: #26352d; color: #fff; font: 600 16px system-ui; }
</style></head><body><main>${plan("Calm", "#f7f5f0", "#26352d")}${plan("Bold", "#1b2cc1", "#ffffff")}</main>
<script>document.querySelector('button').addEventListener('click', function () { window.presses = (window.presses || 0) + 1; });
setInterval(function () {
  var rect = function (element) { if (!element) return null; var r = element.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
  var calm = document.querySelector('[data-artboard]');
  parent.postMessage({ fixture: 'design', heading: calm.querySelector('h1') && calm.querySelector('h1').textContent, headingAt: rect(calm.querySelector('h1')), size: calm.querySelector('h1') && getComputedStyle(calm.querySelector('h1')).fontSize,
    plans: Array.from(calm.querySelectorAll('.plans > .plan > b'), function (b) { return b.textContent; }), planAt: Array.from(calm.querySelectorAll('.plan'), rect), board: rect(calm), scale: calm.getBoundingClientRect().width / calm.offsetWidth,
    button: rect(calm.querySelector('button')), shape: rect(calm.querySelector('[data-name="Rectangle"]')), boards: Array.from(document.querySelectorAll('[data-artboard]'), function (b) { return b.dataset.artboard; }),
    names: Array.from(document.querySelectorAll('[data-mausbot-artboard-name]'), rect), typing: Boolean(document.querySelector('[data-mausbot-typing]')), presses: window.presses || 0 }, '*');
}, 80);</script></body></html>`;

type Rect = { left: number; top: number; width: number; height: number };
type Report = { heading: string; headingAt: Rect; size: string; plans: string[]; planAt: Rect[]; board: Rect; scale: number; button: Rect; shape: Rect | null; boards: string[]; names: Rect[]; typing: boolean; presses: number };
const middle = (rect: Rect): [number, number] => [rect.left + rect.width / 2, rect.top + rect.height / 2];

(pageUiEnabled ? it : it.skip)("edits a design by hand, saves it as one version, tells the bot, builds and exports", async () => {
  await withPageUi({ title: "Plan picker", html: PAGE, fixture: "design" }, async ({ info, ui, evaluate, report: read, settled, mouse, key, over, drag, viewport, evidence, shot, skin, within }) => {
    const report = () => read<Report>();
    const now = <T>(pick: (page: Report) => T) => expect.poll(async () => pick(await report()), { timeout: 10_000 });
    const press = async (at: [number, number]) => { await over(...at); await mouse("down"); await mouse("up"); };
    const panel = () => evaluate(`document.querySelector('[data-design-panel]')?.textContent ?? ''`) as Promise<string>;
    const fieldSet = (label: string, value: string) => evaluate(`(() => {
      const label = Array.from(document.querySelectorAll('[data-design-panel] label')).find((each) => each.firstChild.textContent === ${JSON.stringify(label)});
      const input = label.querySelector('input'); input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true })); input.blur(); return true;
    })()`);
    const saved = () => expect.poll(() => evaluate(`document.querySelector('[data-design-saving]')?.textContent`), { timeout: 15_000 }).toBe("Saved");
    const app = async () => evaluate(`(async () => {
      const row = document.querySelector('[data-app]').dataset.app;
      const bots = (await (await fetch('/api/bots')).json()).bots;
      const bot = bots.find((each) => each.id === ${JSON.stringify(info.botId)});
      const doc = await (await fetch('/api/threads/' + bot.threadId + '/messages/' + row + '/app')).json();
      return { rev: doc.rev, html: doc.srcdoc.slice(doc.srcdoc.lastIndexOf('<main>'), doc.srcdoc.lastIndexOf('</main>')) };
    })()`) as Promise<{ rev: number; html: string }>;

    const turnToChat = () => evaluate(`document.querySelector('[data-tour="composer"] textarea').focus(); true`);
    await expect.poll(panel, { timeout: 15_000 }).toContain("Select something to change it");

    // Typing in place.
    await press(middle((await settled<Report>()).headingAt));
    await expect.poll(panel).toContain("Font size");
    await key("Enter");
    await now((page) => page.typing).toBe(true);
    await key("P"); await key("i"); await key("c"); await key("k");
    await key("Enter");
    await now((page) => page.heading).toBe("Pick");

    // The panel, and taking a step back and forward.
    await fieldSet("Font size", "40");
    await now((page) => page.size).toBe("40px");
    await now((page) => Math.round(page.headingAt.height / page.scale)).toBe(48);
    await ui("click", "--name", "Undo");
    await now((page) => page.size).toBe("28px");
    await ui("click", "--name", "Redo");
    await now((page) => page.size).toBe("40px");
    if (evidence) for (const name of ["daylight", "midnight"] as const) { await skin(name); await shot(`design-edit-${name}`); }

    // A layer in a column changes places as it is dragged past another.
    const { planAt } = await report();
    await press([planAt[0]!.left + 6, planAt[0]!.top + 6]);
    await drag([planAt[0]!.left + 6, planAt[0]!.top + 6], [planAt[1]!.left + 60, planAt[1]!.top + planAt[1]!.height - 4]);
    await now((page) => page.plans).toEqual(["Pro", "Starter"]);

    // A shape is drawn, moved and resized where the pointer says.
    await ui("click", "--name", "Rectangle");
    const { button } = await report();
    const under = button.top + button.height + 12;
    await drag([button.left + 10, under], [button.left + 90, under + 40]);
    await now((page) => Math.round(page.shape?.width ?? 0)).toBe(80);
    const drawn = (await report()).shape!;
    await drag(middle(drawn), [middle(drawn)[0] + 73, middle(drawn)[1] + 3]);
    await now((page) => Math.abs((page.shape?.left ?? 0) - drawn.left - 73) <= 6).toBe(true);
    const moved = (await report()).shape!;
    await drag([moved.left + moved.width, moved.top + moved.height], [moved.left + moved.width + 30, moved.top + moved.height + 10]);
    await now((page) => Math.round((page.shape?.width ?? 0) - moved.width)).toBe(30);

    // An artboard is copied from the keyboard and moved by its name.
    await press([(await report()).names[1]!.left + 10, (await report()).names[1]!.top + 8]);
    await key("Meta+d");
    await now((page) => page.boards).toEqual(["Calm", "Bold", "Bold 2"]);
    await shot("design-artboards");

    await expect.poll(async () => (await app()).html, { timeout: 15_000 }).toContain('data-artboard="Bold 2"');
    await saved();
    const first = await app();
    expect(first.rev).toBe(1);
    expect(first.html).toContain(">Pick</h1>");
    expect(first.html).not.toMatch(/data-mausbot|contenteditable/);

    // In a narrow pane the panel sits under the page, and the canvas keeps room to work in.
    await viewport(860, 760);
    await expect.poll(() => evaluate(`(() => { const page = document.querySelector('[data-page-fullscreen] iframe').getBoundingClientRect(), panel = document.querySelector('[data-design-panel]').getBoundingClientRect(); return panel.top >= page.bottom - 1 && page.height > 100; })()`), { timeout: 10_000 }).toBe(true);
    await shot("design-narrow");
    await viewport(1440, 900);
    await expect.poll(() => evaluate(`document.querySelector('[data-design-panel]').getBoundingClientRect().height > 400`), { timeout: 10_000 }).toBe(true);

    // What was typed but not yet settled is saved as the person turns to the chat, into the same version.
    await press(middle((await settled<Report>()).headingAt));
    await key("Enter");
    await now((page) => page.typing).toBe(true);
    await key("G"); await key("o");
    await turnToChat();
    await expect.poll(async () => (await app()).html, { timeout: 15_000 }).toContain(">Go</h1>");
    expect((await app()).rev).toBe(1);

    // The page is still the bot's own: its script runs in what the person made of it.
    await ui("click", "--name", "Play");
    await within("player");
    await expect.poll(async () => (await report())?.heading, { timeout: 15_000 }).toBe("Go");
    await expect.poll(async () => { await press(middle((await report()).button)); return (await report()).presses; }, { timeout: 10_000 }).toBeGreaterThan(0);
    await ui("click", "--name", "Stop playing");
    await within("canvas");

    // Export.
    await evaluate(`(() => { const real = URL.createObjectURL; URL.createObjectURL = (blob) => { window.__blob = blob; return real.call(URL, blob); }; return true; })()`);
    const exported = async (...path: string[]) => {
      await evaluate("window.__blob = null; true");
      await ui("click", "--name", "Export");
      for (const item of path) {
        await expect.poll(() => evaluate(`Array.from(document.querySelectorAll('[role^=menuitem]'), (each) => each.textContent)`)).toContain(item);
        await evaluate(`Array.from(document.querySelectorAll('[role^=menuitem]')).find((each) => each.textContent === ${JSON.stringify(item)}).click(); true`);
      }
      const item = path.at(-1)!;
      await expect.poll(() => evaluate("Boolean(window.__blob)"), { timeout: 30_000 }).toBe(true);
      const bytes = Buffer.from(await evaluate(`window.__blob.arrayBuffer().then((all) => { let out = ''; for (const byte of new Uint8Array(all)) out += String.fromCharCode(byte); return btoa(out); })`), "base64");
      if (evidence) writeFileSync(join(evidence, `export.${item.replace(/\W/g, "")}`), bytes);
      return bytes;
    };
    const png = await exported("Calm", "PNG");
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(780);
    expect((await exported("All designs (PDF)")).toString("latin1").match(/\/Type\/Page\//g)).toHaveLength(3);
    const alone = (await exported("Bold", "HTML")).toString();
    expect(alone.match(/data-artboard=/g)).toHaveLength(1);
    expect(alone).toContain("Change or cancel at any time.");
    expect((await exported("All designs (PNG)")).toString("latin1").split("PK\u0003\u0004")).toHaveLength(4);

    // Build this: a chip and a draft in the message box, and the bot hears of the design and of the edits.
    await ui("click", "--name", "Build this");
    await expect.poll(() => evaluate(`Array.from(document.querySelectorAll('[role^=menuitem]'), (each) => each.textContent)`)).toContain("Calm");
    await evaluate(`Array.from(document.querySelectorAll('[role^=menuitem]')).find((each) => each.textContent === 'Calm').click(); true`);
    await expect.poll(() => evaluate(`document.querySelector('[data-tour="composer"] textarea').value`)).toBe("Build the design “Calm” in my project.");
    expect(await evaluate(`document.querySelector('[data-pointed-chip]').textContent`)).toContain("Calm");
    await shot("design-build");
    await ui("click", "--name", "Send message");
    const heard = () => { try { return JSON.stringify(JSON.parse(readFileSync(join(info.dataDir, "fake-claude-dump.json"), "utf8")).prompt); } catch { return ""; } };
    await expect.poll(heard, { timeout: 30_000 }).toContain("chosen to be built");
    expect(heard()).toContain("by hand; it is now version 2");
    expect(heard()).toMatch(/text .{0,4}Choose a plan.{0,4} → .{0,4}Go/);
    expect((await runControlOmb(["wait", "--bot", info.botId, "--timeout", "60", "--url", info.url]) as { status: string }).status).toBe("settled");
  });
}, PAGE_UI_LAUNCH_TIMEOUT + 300_000);

const DRAWN = `<!DOCTYPE html><html><head><style>section { box-sizing: border-box; width: 600px; height: 480px; background: #fff; color: #111; position: relative; font-family: system-ui; }
.box { position: absolute; width: 80px; height: 60px; } .row { display: flex; gap: 12px; padding: 20px; } .row i { width: 60px; height: 40px; background: #ccc; }</style></head><body><main></main><script>
var main = document.querySelector('main');
['One', 'Two'].forEach(function (name) { main.insertAdjacentHTML('beforeend', '<section data-artboard="' + name + '"><div class="row"><i></i><i></i></div><div class="box" data-k="a" style="left:40px;top:120px;background:#c33"></div><div class="box" data-k="b" style="left:200px;top:180px;background:#3c3"></div><div class="box" data-k="c" style="left:400px;top:300px;background:#33c"></div></section>'); });
setInterval(function () {
  var one = document.querySelector('[data-artboard]'), scale = one.getBoundingClientRect().width / one.offsetWidth;
  var at = function (element) { if (!element) return null; var r = element.getBoundingClientRect(), o = one.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height, x: Math.round((r.left - o.left) / scale), y: Math.round((r.top - o.top) / scale), flip: getComputedStyle(element).scale }; };
  parent.postMessage({ fixture: 'drawn', board: at(one), a: at(one.querySelector('[data-k=a]')), b: at(one.querySelector('[data-k=b]')), c: at(one.querySelector('[data-k=c]')), cell: at(one.querySelector('.row i')),
    cellPosition: getComputedStyle(one.querySelector('.row i')).position, boxes: one.querySelectorAll('.box').length, group: one.querySelectorAll('[data-group] .box').length, image: at(one.querySelector('img')) , scale: scale, count: document.querySelectorAll('[data-artboard]').length }, '*');
}, 80);</script></body></html>`;
type Spot = Rect & { x: number; y: number; flip: string };
type Drawn = { board: Spot; a: Spot; b: Spot; c: Spot; cell: Spot; cellPosition: string; boxes: number; group: number; image: Spot | null; scale: number; count: number };

(pageUiEnabled ? it : it.skip)("aligns, groups, flips, copies and adds pictures, on a page its own scripts drew", async () => {
  await withPageUi({ title: "Shapes", html: DRAWN, fixture: "drawn" }, async ({ info, ui, evaluate, report: read, settled, mouse, key, over, drag }) => {
    const report = () => read<Drawn>();
    const now = <T>(pick: (page: Drawn) => T) => expect.poll(async () => pick(await report()), { timeout: 10_000 });
    const press = async (at: [number, number]) => { await over(...at); await mouse("down"); await mouse("up"); };
    const many = (count: number) => expect.poll(() => evaluate(`document.querySelector('[data-design-panel] h2:not([class*=tertiary])')?.textContent`), { timeout: 10_000 }).toBe(`${count} selected`);
    // Editing a page its scripts drew costs it the scripts, so that is asked for, not assumed.
    expect(await evaluate(`Boolean(document.querySelector('[data-design-panel]'))`)).toBe(false);
    await ui("click", "--name", "Edit a still copy");
    await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-design-panel]'))`), { timeout: 15_000 }).toBe(true);

    // A drag over empty ground marks out the layers it touches.
    const { a, b, scale } = await settled<Drawn>();
    await drag([a.left - 12 * scale, a.top - 12 * scale], [b.left + b.width + 8 * scale, b.top + b.height + 8 * scale]);
    await many(2);
    await ui("click", "--name", "Align left");
    await now((page) => [page.a.x, page.b.x]).toEqual([40, 40]);
    await ui("click", "--name", "Group");
    await now((page) => page.group).toBe(2);
    await now((page) => [page.a.x, page.a.y, page.b.x, page.b.y]).toEqual([40, 120, 40, 180]);
    await ui("click", "--name", "Ungroup");
    await now((page) => [page.group, page.a.x, page.a.y, page.b.y]).toEqual([0, 40, 120, 180]);

    await press(middle((await report()).c));
    await ui("click", "--name", "Flip across");
    await now((page) => page.c.flip).toBe("-1 1");
    await press(middle((await report()).c));
    await key("Shift+ArrowRight");
    await now((page) => page.c.x).toBe(410);
    await key("Meta+c"); await key("Meta+v");
    await now((page) => page.boxes).toBe(4);
    await key("Delete");
    await now((page) => page.boxes).toBe(3);
    await key("Meta+z");
    await now((page) => page.boxes).toBe(4);

    // Out of its row and back.
    const { cell } = await report();
    await press(middle(cell));
    await ui("click", "--name", "Free position");
    await now((page) => [page.cellPosition, page.cell.x, page.cell.y]).toEqual(["absolute", cell.x, cell.y]);
    await ui("click", "--name", "Free position");
    await now((page) => page.cellPosition).toBe("static");

    await evaluate(`(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 300; canvas.height = 200; canvas.getContext('2d').fillRect(0, 0, 300, 200);
      const file = new File([await new Promise((done) => canvas.toBlob(done))], 'shot.png', { type: 'image/png' });
      const files = new DataTransfer(); files.items.add(file);
      const input = document.querySelector('[data-design-toolbar] input[type=file]'); input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true })); return true;
    })()`);
    await now((page) => Math.round((page.image?.width ?? 0) / page.scale)).toBe(300);

    // The page's script would draw its designs over the edits, so what is saved stands without it.
    await evaluate(`document.querySelector('[data-tour="composer"] textarea').focus(); true`);
    await expect.poll(() => evaluate(`document.querySelector('[data-design-saving]')?.textContent`), { timeout: 15_000 }).toBe("Saved");
    const stored = async () => await evaluate(`(async () => {
      const row = document.querySelector('[data-app]').dataset.app;
      const bot = (await (await fetch('/api/bots')).json()).bots.find((each) => each.id === ${JSON.stringify(info.botId)});
      const doc = await (await fetch('/api/threads/' + bot.threadId + '/messages/' + row + '/app')).json();
      return doc.srcdoc.slice(doc.srcdoc.lastIndexOf('</script>'));
    })()`) as string;
    await expect.poll(stored, { timeout: 15_000 }).toContain("data:image/");
    const html = await stored();
    expect(html).not.toContain("insertAdjacentHTML");
    expect(html).not.toContain("data-mausbot-");
    expect(html.match(/data-artboard="/g)).toHaveLength(2);
    expect(html).toContain("data:image/");
    await expect.poll(() => evaluate(`document.querySelector('[data-page-canvas]')?.textContent ?? ''`), { timeout: 10_000 }).toMatch(/%/);
  });
}, PAGE_UI_LAUNCH_TIMEOUT + 240_000);
