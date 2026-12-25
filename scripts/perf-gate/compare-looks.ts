#!/usr/bin/env -S node --experimental-strip-types
// Do two builds of the page look the same? Each build is served on its own copy of the same seeded data, both pages are led
// through the same states, and in each state the computed style of every element outside SVG drawings and every pixel are
// compared. Drawings that are no icons are hidden. Exit 1 when something differs. A look takes about 25 seconds.
//   node --experimental-strip-types scripts/perf-gate/compare-looks.ts --a DIST --b DIST [--look NAME] [--ignore CSS_PROPERTY]
//     [--chrome PATH] [--out FILE]
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, cpSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { verificationServerArgs, verificationServerEnvironment } from "../control-omb.ts";
import { launchChrome, switchExpression, type Chrome, type Page } from "../testing/bench-desktop-page.ts";
import { installedChrome } from "../testing/control-omb-ui.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const { values } = parseArgs({
  options: { a: { type: "string" }, b: { type: "string" }, look: { type: "string" }, ignore: { type: "string", default: "" }, chrome: { type: "string" }, out: { type: "string" } },
});
if (!values.a || !values.b) throw new Error("compare-looks needs two built pages: --a DIST --b DIST");

/** How two draws of the same picture vary: every pixel by one or two steps of 255, and a few single ones by some more. */
const PIXEL_NOISE = { steps: 2, singles: 10, singleSteps: 8 };
const STORAGE = {
  "omb-skin": "system", "omb-analytics-opt-out": "1", "omb-email-gate": "skipped", "omb-simple-mode-prompt": "1", "grok-move-2026-11": "1", "teams-2026-11b": "1", "modelgo-offer-2026-11": "1",
  "whats-new-2026-11b": "1", "whats-new-2026-11c": "1", "whats-new-2026-12": "1", "modelgo-offer-2026-12": "1", "adplug-offer-2026-12": "1", "omb-advanced-mode": "0",
};
/** `still` is for a person who asked the system for less motion: the app then leaves most of it out. */
interface Look { name: string; width: number; height: number; storage?: Record<string, string>; dark?: boolean; rtl?: boolean; still?: boolean }
const LOOKS: Look[] = [
  { name: "desktop light", width: 1440, height: 900 },
  { name: "desktop dark", width: 1440, height: 900, dark: true, still: true },
  { name: "advanced", width: 1440, height: 900, dark: true, storage: { "omb-advanced-mode": "1" } },
  { name: "phone width", width: 390, height: 844 },
  { name: "right to left", width: 1440, height: 900, storage: { "omb-language": "ar" }, rtl: true },
].filter((look) => !values.look || look.name === values.look);
if (!LOOKS.length) throw new Error(`unknown look ${values.look}`);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const inPage = <T>(page: Page, call: (...args: never[]) => T, ...args: unknown[]) =>
  page.evaluate<Awaited<T>>(`(${call.toString()})(${args.map((arg) => JSON.stringify(arg)).join(", ")})`);

/** Puts a page at one repeatable moment: looped motion at its first frame, finite motion at its end, every picture loaded.
 * The mascots blink on clocks of their own, so they keep their place and are not drawn. */
async function settle(): Promise<void> {
  const frames = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  if (!document.getElementById("perf-gate-mask")) {
    const mask = document.createElement("style");
    mask.id = "perf-gate-mask";
    mask.textContent = `svg:has([data-glyph]), svg[data-carved-body], svg:not([viewBox="0 0 24 24"]):not([viewBox="0 0 16 16"]) { visibility: hidden !important }
      * { caret-color: transparent !important }`;
    document.head.append(mask);
  }
  await new Promise((done) => setTimeout(done, 700));
  for (let turn = 0; turn < 40; turn += 1) {
    for (const image of document.images) image.loading = "eager";
    if (turn > 1 && [...document.images].every((image) => image.complete)) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  await frames();
  for (const animation of document.getAnimations()) {
    const end = Number(animation.effect?.getComputedTiming().endTime);
    if (Number.isFinite(end)) animation.finish();
    else {
      animation.pause();
      animation.currentTime = 0;
    }
  }
  await frames();
}

/** What each element is, with a number for all its computed styles, its ::before's and its ::after's. For the element numbered
 * `only`, every one of those styles with its value instead. Chrome 159 gives an auto margin as 0px or as its used width,
 * whichever layout it has kept, so an element's margins are read as they were specified. */
function readStyles(ignored: string, only?: number): Array<[string, string | number]> {
  const clean = (text: string) => text.replaceAll(location.origin, "");
  const hash = (text: string) => {
    let value = 0;
    for (let at = 0; at < text.length; at += 1) value = (value * 31 + text.charCodeAt(at)) | 0;
    return value;
  };
  const read = (element: Element) => {
    const specified = element.computedStyleMap();
    return ["", "::before", "::after"].flatMap((pseudo) => {
      const style = getComputedStyle(element, pseudo || null);
      if (pseudo && style.content === "none") return [];
      // A variable that has an effect shows in the property that reads it.
      return [...style].filter((name) => name !== ignored && !name.startsWith("--")).map((name): [string, string] => {
        const margin = !pseudo && name.startsWith("margin-") ? specified.get(name) : undefined;
        return [`${pseudo}${name}`, `${margin ?? style.getPropertyValue(name)}`];
      });
    });
  };
  const elements = [...document.querySelectorAll("body, body *:not(svg *)")];
  if (only !== undefined) return elements[only] ? read(elements[only]).map(([name, value]) => [name, clean(value)]) : [];
  return elements.map((element) => {
    const classes = typeof element.className === "string" ? element.className.split(" ").slice(0, 3).join(".") : "";
    return [`${element.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`, hash(clean(read(element).map((style) => style.join(":")).sort().join(";")))];
  });
}

async function countPixels(one: string, two: string, noise: number): Promise<{ differ: number; largest: number; box: number[] | null }> {
  const load = async (data: string) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
    canvas.drawImage(image, 0, 0);
    return canvas.getImageData(0, 0, image.width, image.height);
  };
  const [a, b] = await Promise.all([load(one), load(two)]);
  const box = [Infinity, Infinity, -1, -1];
  let differ = 0, largest = 0;
  for (let at = 0; at < a.data.length; at += 4) {
    const steps = Math.max(...[0, 1, 2].map((channel) => Math.abs(a.data[at + channel]! - b.data[at + channel]!)));
    if (steps <= noise) continue;
    largest = Math.max(largest, steps);
    const x = (at / 4) % a.width, y = Math.floor(at / 4 / a.width);
    differ += 1;
    box[0] = Math.min(box[0]!, x); box[1] = Math.min(box[1]!, y); box[2] = Math.max(box[2]!, x); box[3] = Math.max(box[3]!, y);
  }
  return { differ, largest, box: differ ? box : null };
}

const data = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "openmausbot-bench-looks-"));
const servers: ChildProcess[] = [];
let endChrome = async () => {}, ending: Promise<void> | undefined;
function end(code: number): Promise<void> {
  return ending ??= (async () => {
    await endChrome();
    await Promise.all(servers.map((child) => waitForExit(child, { signal: "SIGTERM" })));
    await removeTempDir(data);
    process.exit(code);
  })();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void end(130));

const folders = { a: join(data, "openmausbot-bench-a"), b: join(data, "openmausbot-bench-b") };
mkdirSync(join(folders.a, "tmp"), { recursive: true });
writeFileSync(join(folders.a, "config.json"), JSON.stringify({
  features: { smartSetupChoices: false }, language: "en",
  instances: { claude: { driver: "claudeAgent", displayName: "Bench", config: { cli: join(ROOT, "server", "testing", "fake-claude-cli.ts") } } },
}));
const path = dirname(process.execPath);
const seeded = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(ROOT, "scripts", "testing", "bench-desktop-seed.ts"), "24", "48", "400"], {
  cwd: ROOT, encoding: "utf8", maxBuffer: 2 ** 26, env: { PATH: path, HOME: folders.a, OMB_DATA_DIR: folders.a, TMPDIR: join(folders.a, "tmp") },
}).trim().split("\n").at(-1)!) as { bigBotId: string; bigLastMessageId: string; otherBotId: string };
cpSync(folders.a, folders.b, { recursive: true });

async function serve(folder: string, dist: string): Promise<string> {
  const port = await freePortBlock([0, 1]);
  const env = verificationServerEnvironment({ PATH: path, LANG: "en_US.UTF-8" } as unknown as NodeJS.ProcessEnv, folder, port);
  env.OMB_STATIC_DIR = resolve(dist);
  if (ending) throw new Error("stopped by a signal");
  const log = openSync(join(folder, "server.log"), "a");
  const child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
  servers.push(child);
  closeSync(log);
  const url = `http://127.0.0.1:${port}`;
  for (const deadline = Date.now() + 60_000; ;) {
    if (await fetch(`${url}/api/health`).then((answer) => answer.ok, () => false)) return url;
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`the fixture server for ${dist} did not start`);
    await sleep(25);
  }
}

type Point = { x: number; y: number };
const wheel = async (page: Page, at: Point, by: number, times: number) => {
  for (let turn = 0; turn < times; turn += 1) {
    await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...at, deltaX: 0, deltaY: by });
    await sleep(20);
  }
};
const move = (page: Page, at: Point) => page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
async function open(page: Page, bot: string, ready: string): Promise<void> {
  const { ms } = await page.evaluate<{ ms?: number }>(switchExpression(bot, `document.querySelector('${ready}')`));
  if (ms === undefined) throw new Error(`the chat of ${bot} did not open`);
}
const newest = `[data-mid="${seeded.bigLastMessageId}"]`;
const STATES: Array<[string, (page: Page, middle: Point) => Promise<unknown>]> = [
  ["at the latest message", async () => {}],
  ["reading back up", (page, middle) => wheel(page, middle, -240, 6)],
  ["pointer on the header", (page, middle) => move(page, { x: middle.x, y: 30 })],
  ["scrolled again", async (page, middle) => { await move(page, middle); await wheel(page, middle, -120, 2); }],
  ["back at the latest", (page, middle) => wheel(page, middle, 400, 20)],
  ["another chat", (page) => open(page, seeded.otherBotId, "[data-mid]")],
  ["first chat again", (page) => open(page, seeded.bigBotId, newest)],
];

async function openPage(chrome: Chrome, url: string, look: Look): Promise<Page> {
  const page = await chrome.newPage({ storage: { ...STORAGE, ...look.storage } }, look.width, look.height);
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: look.still ? "reduce" : "no-preference" }, { name: "prefers-color-scheme", value: look.dark ? "dark" : "light" }] });
  // Chrome's window has a least width, which is wider than a phone.
  await page.send("Emulation.setDeviceMetricsOverride", { width: look.width, height: look.height, deviceScaleFactor: 1, mobile: false });
  await page.send("Page.navigate", { url });
  if (!await page.waitFor(`document.querySelector('[data-sidebar-bot-row="${seeded.bigBotId}"]')`, 30_000)) throw new Error("the list of chats did not show");
  await open(page, seeded.bigBotId, newest);
  await sleep(1_500);
  return page;
}

const report: unknown[] = [];
let failures = 0;
try {
  const urls = await Promise.all([serve(folders.a, values.a), serve(folders.b, values.b)]);
  const chrome = await launchChrome(values.chrome ?? installedChrome() ?? "", (close) => { endChrome = close; });
  const blank = await chrome.newPage({ storage: {} });
  for (const look of LOOKS) {
    const pages = await Promise.all(urls.map((url) => openPage(chrome, url, look)));
    const middle = await pages[0]!.evaluate<Point>(`(() => {
      const { x, y, width, height } = (document.querySelector('.glass-scroller, [role="log"]') ?? document.body).getBoundingClientRect();
      return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
    })()`);
    for (const [state, reach] of STATES) {
      const [a, b] = await Promise.all(pages.map(async (page) => {
        await reach(page, middle);
        await inPage(page, settle);
        const drawn = await page.evaluate<string>("`${document.documentElement.dataset.skin} ${getComputedStyle(document.body).direction} ${innerWidth}`");
        if (drawn !== `${look.dark ? "midnight" : "daylight"} ${look.rtl ? "rtl" : "ltr"} ${look.width}`) throw new Error(`the page of "${look.name}" is drawn as ${drawn}`);
        const styles = await inPage(page, readStyles, values.ignore);
        return { styles, picture: (await page.send("Page.captureScreenshot", { format: "png" }) as { data: string }).data };
      }));
      const differ = Array.from({ length: Math.max(a!.styles.length, b!.styles.length) }, (_, index) => index)
        .filter((index) => a!.styles[index]?.[1] !== b!.styles[index]?.[1]);
      const properties = new Map<string, string>();
      for (const index of differ.slice(0, 12)) {
        const [one, two] = await Promise.all(pages.map((page) => inPage(page, readStyles, values.ignore, index).then((styles) => new Map(styles))));
        for (const name of new Set([...one!.keys(), ...two!.keys()])) {
          if (one!.get(name) !== two!.get(name) && !properties.has(name)) properties.set(name, `${a!.styles[index]?.[0]}: ${one!.get(name)} -> ${two!.get(name)}`.slice(0, 200));
        }
      }
      const pixels = await inPage(blank, countPixels, a!.picture, b!.picture, PIXEL_NOISE.steps);
      const same = !differ.length && pixels.differ <= PIXEL_NOISE.singles && pixels.largest <= PIXEL_NOISE.singleSteps;
      if (!same) failures += 1;
      report.push({ look: look.name, state, elements: [a!.styles.length, b!.styles.length], differ: differ.length, properties: Object.fromEntries(properties), pixels });
      process.stdout.write(`${same ? "same   " : "DIFFERS"} ${look.name.padEnd(14)} ${state.padEnd(22)} ${a!.styles.length}/${b!.styles.length} elements, ${differ.length} styles, ${pixels.differ} pixels ${pixels.box ? `by up to ${pixels.largest} of 255 in ${pixels.box}` : ""} ${[...properties.keys()].slice(0, 6).join(", ")}\n`);
      if (!same && pixels.differ && values.out) {
        for (const [side, picture] of [["a", a!.picture], ["b", b!.picture]] as const) {
          writeFileSync(values.out.replace(/\.json$/, `-${state.replaceAll(" ", "-")}-${side}.png`), Buffer.from(picture, "base64"));
        }
      }
    }
    for (const page of pages) await page.close();
  }
} catch (error) {
  failures += 1;
  process.stderr.write(`compare-looks failed: ${error instanceof Error ? error.stack : String(error)}\n`);
}
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 1)}\n`);
await end(failures ? 1 : 0);
