import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { runControlOmb } from "../control-omb.ts";
import { agentBrowser, sessionEnv, UI_TOOLS_DIR, type UiHandle } from "./control-omb-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const forced = process.env.OMB_UI_E2E === "1";
const enabled = forced || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
if (!enabled) console.log("skipping chat reading-layout UI e2e: set OMB_UI_E2E=1 to install the pinned browser");

const reply = [
  "# Reading fixture",
  "A concise opening paragraph gives the reply a clear starting point.",
  "- First item with enough text to read naturally",
  "- Second item keeps the list rhythm intact",
  "## Details",
  "This paragraph introduces the example below.",
  "```ts\nconst answer = 42;\nconsole.log(answer);\n```",
  "The paragraph after the code keeps the same separation as the others.",
  "| Name | State |\n| --- | --- |\n| Fixture | Ready |",
  "هذه فقرة عربية للتحقق من اتجاه القراءة وعدم تغييره.",
].join("\n\n");

const measureExpression = `(() => {
  const root = [...document.querySelectorAll('.chat-md')].find(element => element.textContent.includes('Reading fixture'));
  if (!root) return null;
  const blocks = [...root.children];
  const code = root.querySelector('.chat-code-block');
  const items = root.querySelectorAll('ul > li');
  const margin = element => element ? getComputedStyle(element).marginTop : null;
  return {
    firstHeading: margin(blocks[0]),
    regular: [blocks[1], blocks[2], blocks[4], blocks[6]].map(margin),
    heading: margin(blocks[3]),
    listItem: items[0] ? getComputedStyle(items[0]).marginBlockEnd : null,
    code: margin(code),
    codeBottom: code ? getComputedStyle(code).marginBottom : null,
    hasTable: Boolean(document.querySelector('.chat-md table, [data-table-card]')),
    hasRtl: Boolean(document.querySelector('.chat-md [dir="rtl"]')),
    fontSize: getComputedStyle(root).fontSize,
    lineHeight: getComputedStyle(root).lineHeight,
    viewport: innerWidth,
    pageWidth: document.documentElement.scrollWidth,
  };
})()`;

(enabled ? it : it.skip)("keeps a structured reply's reading rhythm across modes, skins and widths", async () => {
  let child: ChildProcess | undefined;
  let evidence: string | undefined;
  let info: { ui: string; url: string; botId: string; dataDir: string; logPath: string } | undefined;
  const receipts: Record<string, unknown> = { measurements: [], textSizes: [] };
  try {
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/control-omb.ts"), "ui", "launch"], {
      cwd: ROOT,
      env: { ...process.env, FAKE_CLAUDE_REPLIES: JSON.stringify([reply]) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    await expect.poll(() => {
      if (child!.exitCode !== null) throw new Error(`ui launch exited: ${stderr}`);
      try { info = JSON.parse(stdout.slice(stdout.indexOf("{"))); return Boolean(info?.ui); } catch { return false; }
    }, { timeout: forced ? 600_000 : 180_000, interval: 250 }).toBe(true);

    evidence = process.env.OMB_CHAT_LAYOUT_EVIDENCE_DIR
      ? resolve(ROOT, process.env.OMB_CHAT_LAYOUT_EVIDENCE_DIR)
      : process.env.OMB_UI_EVIDENCE_DIR
        ? resolve(ROOT, process.env.OMB_UI_EVIDENCE_DIR, "chat-reading-layout")
        : join(dirname(info!.logPath), "chat-reading-layout");
    mkdirSync(evidence, { recursive: true });
    const save = () => writeFileSync(join(evidence!, "receipt.json"), JSON.stringify(receipts, null, 2));
    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", info!.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const browser = JSON.parse(readFileSync(info!.ui, "utf8")) as UiHandle;

    await runControlOmb(["send", "--bot", info!.botId, "--text", "Show the reading fixture.", "--url", info!.url]);
    expect((await runControlOmb(["wait", "--bot", info!.botId, "--timeout", "60", "--url", info!.url]) as { status: string }).status).toBe("settled");
    await expect.poll(() => evaluate(`Boolean(${measureExpression})`), { timeout: 30_000 }).toBe(true);

    for (const skin of ["midnight", "daylight"]) {
      for (const advanced of [false, true]) {
        await evaluate(`localStorage.setItem('omb-skin', '${skin}'); localStorage.setItem('omb-advanced-mode', '${advanced ? "1" : "0"}'); location.reload(); true`);
        await expect.poll(() => evaluate(`Boolean(${measureExpression})`), { timeout: 30_000 }).toBe(true);
        for (const width of [1440, 800]) {
          await agentBrowser(browser.binary, sessionEnv(browser), ["set", "viewport", String(width), "900"]);
          await expect.poll(() => evaluate(measureExpression), { timeout: 10_000 }).toMatchObject({ viewport: width });
          await evaluate(`document.querySelector('.chat-md')?.scrollIntoView({ behavior: 'instant', block: 'start' }); true`);
          const measurement = await evaluate(measureExpression);
          (receipts.measurements as unknown[]).push({ skin, advanced, width, ...measurement });
          await ui("screenshot", "--out", join(evidence!, `${skin}-${advanced ? "advanced" : "simple"}-${width}.png`));
          save();
        }
      }
    }

    for (const [size, fontSize, lineHeight] of [["small", "13px", "20px"], ["medium", "15px", "22px"], ["large", "17px", "24px"]]) {
      await evaluate(`${size === "medium" ? "delete document.documentElement.dataset.chatTextSize" : `document.documentElement.dataset.chatTextSize = '${size}'`}; true`);
      const measurement = await evaluate(measureExpression);
      (receipts.textSizes as unknown[]).push({ size, fontSize: measurement.fontSize, lineHeight: measurement.lineHeight });
      expect(measurement).toMatchObject({ fontSize, lineHeight });
    }

    for (const measurement of receipts.measurements as Array<Record<string, unknown>>) {
      expect(measurement).toMatchObject({
        firstHeading: "0px",
        regular: ["8px", "8px", "8px", "8px"],
        heading: "16px",
        listItem: "4px",
        code: "8px",
        codeBottom: "8px",
        hasTable: true,
        hasRtl: true,
      });
      expect(measurement.pageWidth).toBeLessThanOrEqual(measurement.viewport as number);
    }
    const consoleOutput = await ui("console");
    expect((consoleOutput.messages as Array<{ type: string }>).filter((message) => message.type === "error")).toEqual([]);
    receipts.completed = true;
    save();
    console.log(`Chat reading-layout evidence: ${evidence}`);
  } finally {
    if (child) await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
    if (evidence) {
      receipts.cleanup = { fixtureRemoved: !existsSync(info!.dataDir) };
      try {
        writeFileSync(join(evidence, "receipt.json"), JSON.stringify(receipts, null, 2));
      } catch (error) {
        console.warn("Couldn't write chat reading-layout evidence receipt.", error);
      }
      expect.soft(receipts.cleanup).toEqual({ fixtureRemoved: true });
    }
  }
}, forced ? 900_000 : 360_000);
