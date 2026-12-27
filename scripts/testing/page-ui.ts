// A bot's page open in the real renderer, driven by Chromium against a disposable fake-engine fixture.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { runControlOmb } from "../control-omb.ts";
import { agentBrowser, sessionEnv, UI_TOOLS_DIR, type UiHandle } from "./control-omb-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const forced = process.env.OMB_UI_E2E === "1";
export const pageUiEnabled = forced || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
if (!pageUiEnabled) console.log("skipping page UI e2e: set OMB_UI_E2E=1 to install the pinned browser");
export const PAGE_UI_LAUNCH_TIMEOUT = forced ? 600_000 : 180_000;

export interface PageUi {
  info: { ui: string; url: string; botId: string; dataDir: string };
  ui(verb: string, ...args: string[]): Promise<Record<string, any>>;
  evaluate(js: string): Promise<any>;
  /** What the page last posted of itself, as `{ fixture, … }`. */
  report<T>(): Promise<T>;
  /** The same once nothing in it has moved for a while: the canvas fits itself again after its room changes. */
  settled<T>(): Promise<T>;
  mouse(...args: string[]): Promise<unknown>;
  key(keys: string): Promise<unknown>;
  viewport(width: number, height: number): Promise<unknown>;
  /** Which open frame the pointer and the reports are about: the canvas, or the player over it. */
  within(frame: "canvas" | "player"): Promise<void>;
  /** Moves the pointer to a point of the page. */
  over(x: number, y: number): Promise<void>;
  drag(from: [number, number], to: [number, number]): Promise<void>;
  percent(): Promise<number>;
  /** What the bot calls from its next message on. */
  calls(next: unknown[]): void;
  evidence: string | null;
  shot(name: string): Promise<void>;
  skin(name: "daylight" | "midnight"): Promise<void>;
}

/** Shows `html` with show_html, opens it large, and hands over once its canvas is up. */
export async function withPageUi(page: { title: string; html: string; fixture: string }, run: (ui: PageUi) => Promise<void>, onCard?: (ui: PageUi) => Promise<void>): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "omb-page-ui-"));
  let child: ChildProcess | undefined;
  try {
    const calls = join(scratch, "tool-calls.json");
    const first = [{ name: "show_html", server: "agents", input: { title: page.title, html: page.html } }];
    writeFileSync(calls, JSON.stringify(first));
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/control-omb.ts"), "ui", "launch"], {
      cwd: ROOT, env: { ...process.env, FAKE_CLAUDE_TOOL_CALLS_FILE: calls }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    let info: PageUi["info"] | undefined;
    await expect.poll(() => {
      try { info = JSON.parse(stdout.slice(stdout.indexOf("{"))); } catch { /* still starting */ }
      return Boolean(info?.ui) || child!.exitCode !== null;
    }, { timeout: PAGE_UI_LAUNCH_TIMEOUT, interval: 250 }).toBe(true);
    if (!info?.ui) throw new Error(`ui launch exited: ${stderr}`);

    const ui: PageUi["ui"] = (verb, ...args) => runControlOmb(["ui", verb, "--ui", info!.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const browser = JSON.parse(readFileSync(info!.ui, "utf8")) as UiHandle;
    const agent = (...args: string[]) => agentBrowser(browser.binary, sessionEnv(browser), args);
    const evidence = process.env.OMB_CANVAS_EVIDENCE_DIR ? resolve(ROOT, process.env.OMB_CANVAS_EVIDENCE_DIR) : null;
    const over: PageUi["over"] = async (x, y) => {
      const box = await evaluate(`(() => { const r = document.querySelector(window.__frame).getBoundingClientRect(); return { left: r.left, top: r.top }; })()`);
      await agent("mouse", "move", String(Math.round(box.left + x)), String(Math.round(box.top + y)));
    };
    const kit: PageUi = {
      info: info!, ui, evaluate, evidence, over,
      calls: (next) => writeFileSync(calls, JSON.stringify(next)),
      within: async (frame) => { await evaluate(`window.__page = undefined; window.__frame = ${JSON.stringify(frame === "player" ? "[data-design-player] iframe" : "[data-page-fullscreen] iframe")}; true`); },
      report: () => evaluate("window.__page"),
      settled: async () => {
        let last = "", same = 0;
        await expect.poll(async () => {
          const next = JSON.stringify(await evaluate("window.__page"));
          same = next === last ? same + 1 : 0;
          last = next;
          return same;
        }, { timeout: 15_000, interval: 250 }).toBeGreaterThanOrEqual(3);
        return JSON.parse(last);
      },
      mouse: (...args) => agent("mouse", ...args),
      key: (keys) => agent("press", keys),
      viewport: (width, height) => agent("set", "viewport", String(width), String(height)),
      drag: async (from, to) => {
        await over(...from);
        await agent("mouse", "down");
        await over((from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
        await over(...to);
        await agent("mouse", "up");
      },
      percent: () => evaluate(`parseInt(document.querySelector('[data-page-canvas]')?.textContent ?? '0', 10)`),
      shot: async (name) => { if (evidence) await ui("screenshot", "--out", join(evidence, `${name}.png`)); },
      skin: async (name) => {
        await evaluate(`import('/src/lib/skins.ts').then(({ applySkin }) => { applySkin(${JSON.stringify(name)}); return true; })`);
        await evaluate("new Promise(resolve => setTimeout(() => resolve(true), 400))");
      },
    };
    await kit.viewport(1440, 900);
    await kit.within("canvas");
    await evaluate(`(() => {
      window.addEventListener('message', function (event) {
        var frame = document.querySelector(window.__frame);
        if (frame && event.source === frame.contentWindow && event.data?.fixture === ${JSON.stringify(page.fixture)}) window.__page = event.data;
      });
      return true;
    })()`);
    await runControlOmb(["send", "--bot", info!.botId, "--text", "Three plan pickers, please.", "--url", info!.url]);
    expect((await runControlOmb(["wait", "--bot", info!.botId, "--timeout", "60", "--url", info!.url]) as { status: string }).status).toBe("settled");
    await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-app][data-app-state=live] [data-page-open]'))`), { timeout: 30_000 }).toBe(true);
    await onCard?.(kit);
    await evaluate(`document.querySelector('[data-app] [data-page-open]').click(); true`);
    await expect.poll(kit.percent, { timeout: 30_000 }).toBeGreaterThan(0);
    await run(kit);
  } finally {
    await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
    await removeTempDir(scratch);
  }
}
