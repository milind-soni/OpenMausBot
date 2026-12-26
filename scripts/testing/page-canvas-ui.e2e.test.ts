// Real renderer and sandboxed Page, driven by Chromium against a disposable fake-engine fixture.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { runControlOmb } from "../control-omb.ts";
import { agentBrowser, sessionEnv, UI_TOOLS_DIR, type UiHandle } from "./control-omb-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const forced = process.env.OMB_UI_E2E === "1";
const enabled = forced || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
if (!enabled) console.log("skipping Page canvas UI e2e: set OMB_UI_E2E=1 to install the pinned browser");
const LAUNCH_TIMEOUT = forced ? 600_000 : 180_000;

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

(enabled ? it : it.skip)("lays a page's artboards out on a canvas to pan, zoom, use and point at", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-page-canvas-"));
  let child: ChildProcess | undefined;
  try {
    const calls = join(scratch, "tool-calls.json");
    writeFileSync(calls, JSON.stringify([{ name: "show_html", server: "agents", input: { title: "Plan picker, three ways", html: PAGE } }]));
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/control-omb.ts"), "ui", "launch"], {
      cwd: ROOT, env: { ...process.env, FAKE_CLAUDE_TOOL_CALLS_FILE: calls }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    let info: { ui: string; url: string; botId: string } | undefined;
    await expect.poll(() => {
      if (child!.exitCode !== null) throw new Error(`ui launch exited: ${stderr}`);
      try { info = JSON.parse(stdout.slice(stdout.indexOf("{"))); return Boolean(info?.ui); } catch { return false; }
    }, { timeout: LAUNCH_TIMEOUT, interval: 250 }).toBe(true);

    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", info!.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const browser = JSON.parse(readFileSync(info!.ui, "utf8")) as UiHandle;
    const mouse = (...args: string[]) => agentBrowser(browser.binary, sessionEnv(browser), ["mouse", ...args]);
    const viewport = (width: number, height: number) => agentBrowser(browser.binary, sessionEnv(browser), ["set", "viewport", String(width), String(height)]);
    const evidence = process.env.OMB_CANVAS_EVIDENCE_DIR ? resolve(ROOT, process.env.OMB_CANVAS_EVIDENCE_DIR) : null;
    const shot = async (name: string) => { if (evidence) await ui("screenshot", "--out", join(evidence, `${name}.png`)); };
    await viewport(1440, 900);
    await evaluate(`(() => {
      window.addEventListener('message', function (event) {
        var frame = document.querySelector('[data-page-fullscreen] iframe');
        if (frame && event.source === frame.contentWindow && event.data?.fixture === 'canvas') window.__canvas = event.data;
      });
      return true;
    })()`);
    await runControlOmb(["send", "--bot", info!.botId, "--text", "Three plan pickers, please.", "--url", info!.url]);
    expect((await runControlOmb(["wait", "--bot", info!.botId, "--timeout", "60", "--url", info!.url]) as { status: string }).status).toBe("settled");
    await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-app][data-app-state=live] [data-page-open]'))`), { timeout: 30_000 }).toBe(true);
    await shot("card");
    expect(await evaluate(`Boolean(document.querySelector('[data-page-canvas]'))`)).toBe(false);
    await evaluate(`document.querySelector('[data-app] [data-page-open]').click(); true`);
    const report = () => evaluate("window.__canvas") as Promise<Report>;
    const percent = () => evaluate(`parseInt(document.querySelector('[data-page-canvas]')?.textContent ?? '0', 10)`) as Promise<number>;
    await expect.poll(percent, { timeout: 30_000 }).toBeGreaterThan(0);

    const inView = ({ boards, width, height }: Report) => boards.length === 3 && boards.every((box) => box.left >= 0 && box.top >= 0 && box.left + box.width <= width && box.top + box.height <= height);
    await expect.poll(async () => inView(await report()), { timeout: 10_000 }).toBe(true);
    const fitted = await report();
    expect(new Set(fitted.boards.map((box) => Math.round(box.top))).size).toBe(1);
    expect(fitted.boards[1]!.left).toBeGreaterThan(fitted.boards[0]!.left + fitted.boards[0]!.width);
    expect(fitted.names.map((name) => name.text)).toEqual(["Calm", "Bold", "Playful"]);
    fitted.names.forEach((name, index) => expect(name.top + name.height).toBeLessThanOrEqual(fitted.boards[index]!.top));
    const fittedPercent = await percent();
    if (evidence) for (const skin of ["daylight", "midnight"]) {
      await evaluate(`import('/src/lib/skins.ts').then(({ applySkin }) => { applySkin(${JSON.stringify(skin)}); return true; })`);
      await evaluate("new Promise(resolve => setTimeout(() => resolve(true), 400))");
      await shot(`canvas-${skin}`);
    }

    const frame = () => evaluate(`(() => { const r = document.querySelector('[data-page-fullscreen] iframe').getBoundingClientRect(); return { left: r.left, top: r.top }; })()`) as Promise<Rect>;
    const over = async (x: number, y: number) => { const box = await frame(); await mouse("move", String(Math.round(box.left + x)), String(Math.round(box.top + y))); };
    const press = async () => { await mouse("down"); await mouse("up"); };

    await ui("click", "--name", "Zoom in");
    await expect.poll(percent).toBeGreaterThan(fittedPercent);
    await expect.poll(async () => (await report()).boards[0]!.width).toBeGreaterThan(fitted.boards[0]!.width * 1.2);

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
    await overButton();
    await press();
    await expect.poll(async () => (await report()).presses, { timeout: 10_000 }).toBe(1);

    await ui("click", "--name", "Point");
    // The hint under the toolbar makes the page shorter, so the canvas fits again and the button moves.
    await expect.poll(async () => Math.round((await report()).outline?.width ?? 0) - Math.round(await overButton()), { timeout: 10_000 }).toBe(0);
    const still = await report();
    await mouse("wheel", "40");
    await expect.poll(async () => {
      const { outline, button } = await report();
      return [Math.round(button.top - still.button.top), Math.round((outline?.top ?? 0) - (still.outline?.top ?? 0))];
    }, { timeout: 10_000 }).toEqual([-40, -40]);
    await overButton();
    await press();
    await expect.poll(() => evaluate(`document.querySelector('[data-pointed-chip]')?.textContent`), { timeout: 10_000 }).toContain("Continue");
    expect((await report()).presses).toBe(1);
    await shot("canvas-point");

    await ui("click", "--name", `Zoom ${await percent()}%: back to fit`);
    await viewport(900, 700);
    await expect.poll(async () => { const now = await report(); return now.width < fitted.width && inView(now); }, { timeout: 10_000 }).toBe(true);
    await shot("canvas-narrow");
  } finally {
    await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
    await removeTempDir(scratch);
  }
}, LAUNCH_TIMEOUT + 240_000);
