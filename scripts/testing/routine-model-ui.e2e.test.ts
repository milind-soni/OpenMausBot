// Real renderer and routes in a disposable fake-engine workspace only.
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import type { Routine } from "../../src/lib/routines.ts";
import { runControlOmb } from "../control-omb.ts";
import { ENABLE_ADVANCED_UI, UI_TOOLS_DIR } from "./control-omb-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const enabled = process.env.OMB_UI_E2E === "1" || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
let child: ChildProcess | undefined;
afterAll(() => waitForExit(child, { signal: "SIGINT", graceMs: 30_000 }));

(enabled ? it : it.skip)("lets a person choose a routine model, reopen it and restore the bot default without editing the bot", async () => {
  let output = "";
  let stderr = "";
  child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/control-omb.ts"), "ui", "launch"], { cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", chunk => { output += String(chunk); });
  child.stderr!.on("data", chunk => { stderr += String(chunk); });
  let fixture: { ui: string; url: string; botId: string; logPath: string };
  await expect.poll(() => {
    if (child!.exitCode !== null) throw new Error(stderr);
    try { fixture = JSON.parse(output); return Boolean(fixture.ui); } catch { return false; }
  }, { timeout: 600_000 }).toBe(true);
  const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", fixture.ui, ...args]) as Promise<Record<string, any>>;
  await ui("eval", "--js", ENABLE_ADVANCED_UI);
  const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
  const click = async (name: string) => {
    await evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent === ${JSON.stringify(name)})?.scrollIntoView({ block: 'center' })`);
    return ui("click", "--name", name);
  };
  // The shared harness lacks select/fill verbs. Drive native controls through
  // DOM input/change events; all saves and reads still use the real renderer.
  const fill = (selector: string, value: string) => evaluate(`(() => { const field = document.querySelector(${JSON.stringify(selector)}); const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, ${JSON.stringify(value)}); field.dispatchEvent(new Event('input', { bubbles: true })); return field.value; })()`);
  const select = (label: string, value: string) => evaluate(`(() => { const field = document.querySelector('select[aria-label=${JSON.stringify(label)}]') ?? [...document.querySelectorAll('label')].find(label => label.firstElementChild?.textContent === ${JSON.stringify(label)})?.control; field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('change', { bubbles: true })); return field.value; })()`);
  const routines = async (): Promise<Routine[]> => (await fetch(`${fixture.url}/api/routines`).then(response => response.json())).routines;
  const title = 'input[placeholder="What should happen?"]';
  const newButton = "[...document.querySelectorAll('button')].find(button => button.textContent === 'New')";
  await click("Automations");
  await expect.poll(() => evaluate(`Boolean(${newButton})`)).toBe(true);
  await evaluate(`${newButton}.click()`);
  await click("Set it up yourself"); await click("On a schedule"); await click("Continue");
  await fill(title, "Monthly close");
  await fill('textarea[placeholder="Tell the bot what to do each time"]', "Summarize this fixture only.");
  const profileBefore = (await fetch(`${fixture!.url}/api/bots`).then(response => response.json())).bots.find((bot: any) => bot.id === fixture!.botId);
  const instances = (await fetch(`${fixture!.url}/api/instances`).then(response => response.json())).instances;
  const engine = instances.find((instance: any) => instance.instanceId === profileBefore.modelSelection.instanceId);
  const alternative = engine.models.options.find((option: any) => option.id !== profileBefore.modelSelection.model && !option.needsCliUpdate && !option.orgBlocked);
  expect(alternative).toBeDefined();
  const modelControl = `document.querySelector('select[aria-label="Routine model"]')`;
  const moreOptions = `[...document.querySelectorAll('button')].find(button => button.textContent === "More options")`;
  expect(await evaluate(`${modelControl} === null`)).toBe(true);
  await evaluate(`${moreOptions}.click()`);
  await expect.poll(() => evaluate(`${modelControl}?.value`)).toBe("default");
  await select("Routine model", "specific");
  await evaluate(`document.querySelector('[data-routine-model] button[data-tour="model"]').click()`);
  await expect.poll(() => evaluate(`!!document.querySelector('[data-model-picker-content]')`)).toBe(true);
  await evaluate(`(() => { const option = [...document.querySelector('[data-model-picker-content]').querySelectorAll('button[data-menu-row]:not(:disabled)')].find(button => button.textContent.includes(${JSON.stringify(alternative.label)})); option.click(); return true; })()`);
  await evaluate(`document.querySelector('[data-routine-model]').scrollIntoView({ block: "center" })`);
  for (const skin of ["midnight", "daylight"]) {
    await evaluate(`import('/src/lib/skins.ts').then(({ applySkin }) => { applySkin(${JSON.stringify(skin)}); return true; })`);
    await ui("screenshot", "--out", `${fixture!.logPath}.routine-model-${skin}.png`);
  }
  await evaluate(`[...document.querySelectorAll('[role=dialog] button')].find(button => button.textContent === "Save").click()`);
  await expect.poll(routines).toHaveLength(1);
  const routine = (await routines())[0];
  expect(routine.modelSelection).toMatchObject({ instanceId: engine.instanceId, model: alternative.id });
  await expect.poll(() => evaluate(`${modelControl} === null`)).toBe(true);
  await expect.poll(() => evaluate(`!![...document.querySelectorAll('button')].find(button => button.textContent === "Monthly close")`)).toBe(true);
  await evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent === "Monthly close").click()`);
  await expect.poll(() => evaluate(`!![...document.querySelectorAll('button')].find(button => button.textContent === "Edit")`)).toBe(true);
  await evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent === "Edit").click()`);
  await expect.poll(() => evaluate(`${modelControl}?.value`)).toBe("specific");
  expect(await evaluate(`Boolean(${moreOptions})`)).toBe(false);
  await select("Repeat", "limit_reset");
  expect(await evaluate(`${modelControl} === null`)).toBe(true);
  // Do not save a reset schedule: restore the original schedule and choose default.
  await select("Repeat", "none");
  expect(await evaluate(`${modelControl}.value`)).toBe("specific");
  await select("Routine model", "default");
  await evaluate(`[...document.querySelectorAll('[role=dialog] button')].find(button => button.textContent === "Save").click()`);
  await expect.poll(async () => (await routines())[0]?.modelSelection).toBeUndefined();
  const profileAfter = (await fetch(`${fixture!.url}/api/bots`).then(response => response.json())).bots.find((bot: any) => bot.id === fixture!.botId);
  expect(profileAfter.modelSelection).toEqual(profileBefore.modelSelection);
  expect(profileAfter.approvalMode).toBe(profileBefore.approvalMode);
  console.log(`Routine model screenshots: ${fixture!.logPath}.routine-model-{midnight,daylight}.png`);
}, 720_000);
