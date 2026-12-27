// A page's artboards on the canvas, in the real renderer and a sandboxed page.
import { expect, it } from "vitest";

import { PAGE_UI_LAUNCH_TIMEOUT, pageUiEnabled, withPageUi } from "./page-ui.ts";

const plan = (name: string, fill: string, ink: string, round: number) => `<section data-artboard="${name}" style="width:390px;background:${fill};color:${ink};border-radius:${round}px">
<h1>Choose a plan</h1><p>Change or cancel at any time.</p>
<div class="plan" style="border-radius:${round}px"><b>Starter</b><span>$0 a month</span></div>
<div class="plan" style="border-radius:${round}px"><b>Pro</b><span>$12 a month</span></div>
<button style="background:${ink};color:${fill};border-radius:${round}px" onclick="window.presses=(window.presses||0)+1">Continue</button></section>`;
const PAGE = `<!DOCTYPE html><html><head><style>
section { box-sizing: border-box; padding: 32px 24px; min-height: 560px; overflow: hidden; }
h1 { margin: 0 0 8px; font-size: 28px; line-height: 34px; } p { margin: 0 0 24px; opacity: .75; }
.plan { display: flex; justify-content: space-between; padding: 20px; margin-bottom: 12px; border: 1px solid currentColor; }
button { width: 100%; height: 52px; margin-top: 24px; border: 0; font: 600 16px system-ui; }
</style></head><body><main>${plan("Calm", "#f7f5f0", "#26352d", 16)}${plan("Bold", "#1b2cc1", "#ffffff", 0)}${plan("Playful", "#ffd9e8", "#5b1238", 28)}</main>
<script>setInterval(function () {
  var rect = function (element) { var r = element.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
  parent.postMessage({ fixture: 'canvas', boards: Array.from(document.querySelectorAll('[data-artboard]'), rect), button: rect(document.querySelector('button')),
    names: Array.from(document.querySelectorAll('[data-mausbot-artboard-name]'), function (name) { return Object.assign({ text: name.textContent }, rect(name)); }),
    outline: (function (box) { return box && box.style.display === 'block' ? rect(box) : null; })(document.querySelector('[data-mausbot-point=""]')),
    presses: window.presses || 0, width: innerWidth, height: innerHeight }, '*');
}, 100);</script></body></html>`;

type Rect = { left: number; top: number; width: number; height: number };
type Report = { boards: Rect[]; button: Rect; names: Array<Rect & { text: string }>; outline: Rect | null; presses: number; width: number; height: number };

(pageUiEnabled ? it : it.skip)("lays a page's artboards out on a canvas to pan, zoom, use and point at", async () => {
  await withPageUi({ title: "Plan picker, three ways", html: PAGE, fixture: "canvas" }, async ({ ui, evaluate, mouse, viewport, over, percent, evidence, shot, skin, within, report: read }) => {
    const report = () => read<Report>();
    const inView = ({ boards, width, height }: Report) => boards.length === 3 && boards.every((box) => box.left >= 0 && box.top >= 0 && box.left + box.width <= width && box.top + box.height <= height);
    await expect.poll(async () => inView(await report()), { timeout: 10_000 }).toBe(true);
    const fitted = await report();
    expect(new Set(fitted.boards.map((box) => Math.round(box.top))).size).toBe(1);
    expect(fitted.boards[1]!.left).toBeGreaterThan(fitted.boards[0]!.left + fitted.boards[0]!.width);
    expect(fitted.names.map((name) => name.text)).toEqual(["Calm", "Bold", "Playful"]);
    fitted.names.forEach((name, index) => expect(name.top + name.height).toBeLessThanOrEqual(fitted.boards[index]!.top));
    const fittedPercent = await percent();
    if (evidence) for (const name of ["daylight", "midnight"] as const) {
      await skin(name);
      await shot(`canvas-${name}`);
    }

    const press = async () => { await mouse("down"); await mouse("up"); };

    await ui("click", "--name", "Zoom in");
    await expect.poll(percent).toBeGreaterThan(fittedPercent);
    await expect.poll(async () => (await report()).boards[0]!.width).toBeGreaterThan(fitted.boards[0]!.width * 1.2);

    await ui("click", "--name", "Hand");
    const before = await report();
    await over(before.width / 2, 8);
    await mouse("down");
    await over(before.width / 2 + 120, 68);
    await mouse("up");
    await expect.poll(async () => Math.round((await report()).boards[0]!.left - before.boards[0]!.left), { timeout: 10_000 }).toBe(120);
    const panned = await report();
    expect(Math.round(panned.boards[0]!.top - before.boards[0]!.top)).toBe(60);

    await over(panned.width / 2, panned.height / 2);
    await mouse("wheel", "50");
    await expect.poll(async () => Math.round((await report()).boards[0]!.top - panned.boards[0]!.top), { timeout: 10_000 }).toBe(-50);

    await ui("click", "--name", `Zoom ${await percent()}%: back to fit`);
    await expect.poll(percent).toBe(fittedPercent);
    await expect.poll(async () => inView(await report())).toBe(true);

    const overButton = async () => {
      const { button } = await report();
      await over(button.left + button.width / 2, button.top + button.height / 2);
      return button.width;
    };
    // On the canvas a press is for editing; in the player it is the page's own.
    await ui("click", "--name", "Play");
    await within("player");
    await expect.poll(async () => Boolean((await report())?.button.width), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => { await overButton(); await press(); return (await report()).presses; }, { timeout: 10_000 }).toBeGreaterThan(0);
    await ui("click", "--name", "Stop playing");
    await within("canvas");
    await expect.poll(async () => (await report())?.presses, { timeout: 10_000 }).toBe(0);

    await ui("click", "--name", "Comment");
    await expect.poll(async () => Math.round((await report()).outline?.width ?? 0) - Math.round(await overButton()), { timeout: 10_000 }).toBe(0);
    const still = await report();
    await mouse("wheel", "40");
    await expect.poll(async () => {
      const { outline, button } = await report();
      return [Math.round(button.top - still.button.top), Math.round((outline?.top ?? 0) - (still.outline?.top ?? 0))];
    }, { timeout: 10_000 }).toEqual([-40, -40]);
    await overButton();
    await press();
    await expect.poll(() => evaluate(`document.querySelector('[data-design-askbox]')?.textContent`), { timeout: 10_000 }).toContain("Continue");
    await shot("canvas-comment");
    await ui("click", "--name", "Add to message");
    await expect.poll(() => evaluate(`document.querySelector('[data-pointed-chip]')?.textContent`), { timeout: 10_000 }).toContain("Continue");
    expect((await report()).presses).toBe(0);

    await ui("click", "--name", `Zoom ${await percent()}%: back to fit`);
    await viewport(900, 700);
    await expect.poll(async () => { const now = await report(); return now.width < fitted.width && inView(now); }, { timeout: 10_000 }).toBe(true);
    await shot("canvas-narrow");
  }, async ({ evaluate, shot }) => {
    await shot("card");
    expect(await evaluate(`Boolean(document.querySelector('[data-page-canvas]'))`)).toBe(false);
  });
}, PAGE_UI_LAUNCH_TIMEOUT + 240_000);
