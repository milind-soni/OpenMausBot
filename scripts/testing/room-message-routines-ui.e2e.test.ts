import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { runControlOmb } from "../control-omb.ts";
import { agentBrowser, sessionEnv, UI_TOOLS_DIR, type UiHandle } from "./control-omb-ui.ts";
import { fixtureApi } from "./preview-fixture.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const enabled = process.env.OMB_UI_E2E === "1" || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
let child: ChildProcess | undefined;
afterAll(() => waitForExit(child, { signal: "SIGINT", graceMs: 30_000 }));

(enabled ? it : it.skip)("schedules a room message from the real composer, preserves cancellation and displays both reference skins", async () => {
  let output = "", stderr = "";
  child = spawn(process.execPath, ["--experimental-strip-types", resolve(root, "scripts/control-omb.ts"), "ui", "launch"], { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (chunk) => { output += String(chunk); });
  child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
  let fixture: { ui: string; url: string; botId: string; logPath: string };
  await expect.poll(() => {
    if (child!.exitCode !== null) return true;
    try { fixture = JSON.parse(output); return Boolean(fixture.ui); } catch { return false; }
  }, { timeout: 180_000 }).toBe(true);
  if (child!.exitCode !== null) throw new Error(stderr);
  const api = fixtureApi(fixture!.url, { headers: { origin: fixture!.url } });
  const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", fixture.ui, ...args]) as Promise<Record<string, any>>;
  const evaluate = async (script: string) => (await ui("eval", "--js", script)).result;
  const browser = JSON.parse(readFileSync(fixture!.ui, "utf8")) as UiHandle;
  const { group } = await api("POST", "/api/groups", { name: "Schedule fixture", memberIds: [fixture!.botId], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-sidebar-group-row="${group.id}"]'))`)).toBe(true);
  await evaluate(`document.querySelector('[data-sidebar-group-row="${group.id}"]').click(); true`);
  const composer = "[data-room-feed-composer] textarea, [data-composer-row] textarea";
  await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(composer)}))`)).toBe(true);
  const draft = "/schedule @everyone Share the fixture plan";
  const fill = (selector: string, value: string) => evaluate(`(() => { const field = document.querySelector(${JSON.stringify(selector)}); const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, ${JSON.stringify(value)}); field.dispatchEvent(new Event('input', { bubbles: true })); field.focus(); return field.value; })()`);
  await fill(composer, draft);
  await ui("press", "--keys", "Enter");
  await expect.poll(() => evaluate("Boolean(document.querySelector('[role=dialog]'))")).toBe(true);
  await ui("click", "--name", "Cancel");
  await expect.poll(() => evaluate("document.querySelector('[role=dialog]') === null")).toBe(true);
  expect(await evaluate(`document.querySelector(${JSON.stringify(composer)}).value`)).toBe(draft);
  expect((await api("GET", "/api/routines")).routines).toHaveLength(0);
  await evaluate(`document.querySelector(${JSON.stringify(composer)}).focus(); true`);
  await ui("press", "--keys", "Enter");
  await expect.poll(() => evaluate("Boolean(document.querySelector('[role=dialog] input[aria-label=Title]'))")).toBe(true);
  await fill('[role=dialog] input[aria-label="Title"]', "Fixture standup");
  for (const [skin, width] of [["midnight", 1440], ["midnight", 390], ["daylight", 1440], ["daylight", 390]] as const) {
    await ui("click", "--name", "Cancel");
    await expect.poll(() => evaluate("document.querySelector('[role=dialog]') === null")).toBe(true);
    await agentBrowser(browser.binary, sessionEnv(browser), ["set", "viewport", String(width), "900"]);
    await evaluate(`import('/src/lib/skins.ts').then(({ applySkin }) => { applySkin(${JSON.stringify(skin)}); return true; })`);
    await expect.poll(() => evaluate(`innerWidth === ${width} && Boolean(document.querySelector(${JSON.stringify(composer)}))`)).toBe(true);
    await fill(composer, draft);
    await ui("press", "--keys", "Enter");
    await expect.poll(() => evaluate("Boolean(document.querySelector('[role=dialog] input[aria-label=Title]'))")).toBe(true);
    await fill('[role=dialog] input[aria-label="Title"]', "Fixture standup");
    const dialog = await evaluate("(() => { const bounds = document.querySelector('[role=dialog]').getBoundingClientRect(); return { width: bounds.width, left: bounds.left, right: bounds.right, viewport: innerWidth }; })()");
    expect(dialog.left).toBeGreaterThanOrEqual(0);
    expect(dialog.right).toBeLessThanOrEqual(dialog.viewport);
    await ui("screenshot", "--out", `${fixture!.logPath}.room-message-${skin}-${width}.png`);
  }
  await ui("click", "--name", "Schedule message");
  await expect.poll(async () => (await api("GET", "/api/routines")).routines.length).toBe(1);
  const [routine] = (await api("GET", "/api/routines")).routines;
  expect(routine).toMatchObject({ name: "Fixture standup", target: "room-message", groupId: group.id, prompt: "@everyone Share the fixture plan", runOn: "maus" });
  await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(composer)}).value`)).toBe("");
  expect((await api("GET", "/api/routines")).runs).toHaveLength(0);
  console.log(`Scheduled room message screenshots: ${fixture!.logPath}.room-message-{midnight,daylight}-{1440,390}.png`);
}, 300_000);
