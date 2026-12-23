// A bot's remote in the real renderer: a page whose buttons name saved workflows opens in the panel beside the chat, and a
// real mouse click in it works an app on the computer the person lends. The lending desktop is a pretend calculator that
// checks every action as a lent screen does; with OMB_REMOTE_DRIVER=<cua-driver> it is this Mac's own Calculator instead,
// through the desktop app's real client. Needs the pinned agent-browser binary, as in room-pages-ui.e2e.test.ts.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { lentScreenArguments } from "../../electron/lent-screen-tools.mjs";
import { createSharedCua } from "../../electron/shared-computer-access.mjs";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { runControlOmb } from "../control-omb.ts";
import { agentBrowser, ENABLE_ADVANCED_UI, sessionEnv, UI_TOOLS_DIR, type UiHandle } from "./control-omb-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const enabled = process.env.OMB_UI_E2E === "1" || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
if (!enabled) console.log("skipping remote ui e2e: no agent-browser binary resolves; set OMB_UI_E2E=1 to install the pinned release");
const DRIVER = process.env.OMB_REMOTE_DRIVER;
const evidence = process.env.OMB_UI_EVIDENCE_DIR ? resolve(ROOT, process.env.OMB_UI_EVIDENCE_DIR) : mkdtempSync(join(tmpdir(), "omb-ui-evidence-"));
mkdirSync(evidence, { recursive: true });

const PAGE = `<!DOCTYPE html><html><head><style>
body{margin:0;padding:16px}main{position:relative;height:300px}
#room{position:absolute;left:0;top:0;display:grid;place-items:center;border:2px solid var(--color-text-primary);border-radius:8px;width:160px;height:120px;font-weight:600}
input{position:absolute;top:140px;width:70px;height:30px;box-sizing:border-box}#w{left:0}#h{left:80px}
button{position:absolute;left:0;height:40px;width:220px;font:inherit}#go{top:190px}#bad{top:240px}
</style></head><body><main><div id="room">Room</div><input id="w" type="number" value="4"><input id="h" type="number" value="5">
<button id="go" data-run="draw-room" data-with="w h" data-into="#room" data-done="{area} m²">Work out the area</button>
<button id="bad" data-run="paint-room" data-into="#room">Paint it</button></main></body></html>`;

const taught = /````markdown\ncomputer: Studio Mac\n([\s\S]*?)````/.exec(readFileSync(join(ROOT, "skills/app-remotes/SKILL.md"), "utf8"))![1]!;
const PAINT = '```js\nawait computer.open("Calculator");\nawait computer.click({ app: "Calculator", role: "button", name: "Paint" });\n```\n';

/** A calculator with a display, answering as a desktop's driver does, with the arguments a lent screen allows. */
function pretendCalculator() {
  const names = ["Multiply", "Equals", ..."0123456789"];
  let open = false, snapshot = 0, typed = "", left: number | null = null;
  const answer = (tool: string, args: Record<string, unknown>) => {
    if (tool === "launch_app") { open = true; return { pid: 7 }; }
    if (tool === "list_apps") return { apps: open ? [{ pid: 7, name: "Calculator", running: true }] : [] };
    if (tool === "list_windows") return { windows: [{ window_id: 70, pid: 7, title: "Calculator", layer: 0, z_index: 1, is_on_screen: true }] };
    if (tool === "press_key") { typed = ""; left = null; return {}; }
    if (tool === "get_window_state") {
      return { snapshot_id: `s${++snapshot}`, elements_complete: true, tree_markdown: ['- [0] AXWindow "Calculator" [actions=[raise]]',
        ...names.map((name, index) => `  - [${index + 1}] AXButton (${name}) [actions=[press]]`), `  - AXStaticText = "${typed}"`].join("\n") };
    }
    if (tool !== "click") return null;
    const name = names[Number(String(args.element_token).split(":")[1]) - 1]!;
    if (name === "Multiply") { left = Number(typed); typed = ""; } else if (name === "Equals") typed = String((left ?? 0) * Number(typed)); else typed += name;
    return {};
  };
  return {
    async call(operation: { tool_name?: string; arguments?: Record<string, unknown> }) {
      const tool = String(operation.tool_name), checked = lentScreenArguments(tool, operation.arguments) as { arguments: Record<string, unknown>; error?: string };
      const structured = checked.error ? null : answer(tool, checked.arguments);
      return structured ? { content: [], structuredContent: structured } : { content: [{ type: "text", text: checked.error ?? `no ${tool} here` }], isError: true };
    },
    close() {},
  };
}

async function until<T>(probe: () => Promise<T> | T, what: string, timeoutMs = 30_000): Promise<NonNullable<T>> {
  for (const deadline = Date.now() + timeoutMs; ;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs}ms`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

(enabled ? it : it.skip)("opens a bot's remote beside the chat, and a click in it works the app on the lent computer", async () => {
  let child: ChildProcess | undefined, lending = true, failed: (() => Promise<unknown>) | undefined;
  const desktop = DRIVER ? createSharedCua({ mcpCommand: DRIVER, mcpArgs: ["mcp"], mcpEnv: { HOME: userInfo().homedir } }) : pretendCalculator();
  try {
    let stdout = "", stderr = "";
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/control-omb.ts"), "ui", "launch", "--mode", "slow"], {
      cwd: ROOT, env: { ...process.env, FAKE_CLAUDE_VERSION: "2.1.270" }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    const info = await until(() => {
      if (child!.exitCode !== null) throw new Error(`ui launch exited: ${stderr}`);
      try { return JSON.parse(stdout.slice(stdout.indexOf("{"))) as { ui: string; url: string; botId: string; dataDir: string }; } catch { return null; }
    }, "the launch", process.env.OMB_UI_E2E === "1" ? 600_000 : 180_000);
    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", info.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const handle = JSON.parse(readFileSync(info.ui, "utf8")) as UiHandle;
    const browser = (...args: string[]) => agentBrowser(handle.binary, sessionEnv(handle), args);
    const shot = (name: string) => browser("screenshot", join(evidence, `${name}.png`));
    failed = async () => { await shot("failed"); writeFileSync(join(evidence, "failed.json"), JSON.stringify(await ui("snapshot"), null, 2)); };
    /** The accessibility tree reaches into the frames: what the page shows is readable here. */
    const shows = async (text: string) => JSON.stringify(await ui("snapshot")).includes(text);
    const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(info.url + path, { method, headers: { "content-type": "application/json", origin: info.url, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const answer = await response.json().catch(() => null) as any;
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(answer)}`);
      return answer;
    };

    // The person's desktop lends this computer; the renderer is signed in as the same person.
    const code = async () => (await api("POST", "/api/auth/pairing", { label: "Studio", scopes: ["admin", "client"] })).code as string;
    const asDesktop = { authorization: `Bearer ${(await api("POST", "/api/auth/pair", { code: await code() })).token}`, "x-omb-computer-secret": randomBytes(32).toString("hex") };
    const id = randomUUID();
    const { environmentId } = await api("GET", "/.well-known/openmausbot/environment");
    await api("POST", "/api/shared-computers/connect", { id, name: "Studio Mac", environmentId, folders: [], terminal: false, computer: true }, asDesktop);
    void (async () => {
      while (lending) {
        const job = (await api("POST", `/api/shared-computers/${id}/poll`, {}, asDesktop).catch(() => null))?.job;
        if (!job) { await new Promise((done) => setTimeout(done, 20)); continue; }
        const result = await desktop.call(job.operation, AbortSignal.timeout(20_000)).catch((error: Error) => ({ content: [{ type: "text", text: error.message }], isError: true }));
        await api("POST", `/api/shared-computers/${id}/result`, { jobId: job.id, result }, asDesktop).catch(() => {});
      }
    })();
    expect(await evaluate(`fetch("/api/auth/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: ${JSON.stringify(await code())}, label: "Laptop", cookie: true }) }).then((r) => r.status)`)).toBe(200);

    // The two workflows, as skills the person has approved.
    for (const [name, program] of [["draw-room", taught], ["paint-room", PAINT]] as const) {
      const files = [{ path: "SKILL.md", text: `---\nname: ${name}\ndescription: "Works the room's app."\n---\n\nSee references/computer.md.\n` }, { path: "references/computer.md", text: program }];
      await api("POST", `/api/bots/${info.botId}/skills?from=folder`, { files: files.map(({ path, text }) => ({ path, base64: Buffer.from(text).toString("base64"), executable: false })) });
      await api("PATCH", `/api/bots/${info.botId}/skills/${name}`, { enabled: true });
    }

    // The bot shows the page in its own turn, saying nothing of what it runs: the markup does.
    await browser("set", "viewport", "1360", "900");
    const { threadId } = (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === info.botId);
    await api("POST", `/api/bots/${info.botId}/messages`, { threadId, text: "Make me a simple room calculator", sendId: "remote-ui-send-00000001" });
    const token = await until(() => { try { return JSON.parse(readFileSync(join(info.dataDir, "fake-claude-dump.json"), "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN as string; } catch { return null; } }, "the bot's turn");
    const shown = await api("POST", "/api/internal/options-card", { tool: "show_html", html: PAGE, title: "Room maker", height: 330 }, { authorization: `Bearer ${token}` });
    expect(shown.messageId).toBeTruthy();
    await api("POST", "/api/internal/options-card", { tool: "show_html", html: '<button data-run="paint-room">Paint</button>', title: "Paint box" }, { authorization: `Bearer ${token}` });
    const card = `[data-app="${shown.messageId}"] [data-page-remote]`;

    await until(() => evaluate(`Boolean(document.querySelector('${card}'))`), "the card's button");
    await evaluate(`document.querySelector('${card}').click(); true`);
    await until(() => evaluate("Boolean(document.querySelector('[data-computer-panel] [data-remote-bar]'))"), "the Remote tab");
    // The panel slides in: the page is where it will stay once two looks agree.
    let last = "";
    const frame = await until(async () => {
      const box = await evaluate(`(() => { const f = document.querySelector('[data-computer-panel] iframe'); if (!f) return null; const b = f.getBoundingClientRect(); return b.height > 200 ? { x: b.x, y: b.y, w: b.width, h: b.height } : null; })()`) as { x: number; y: number; w: number; h: number } | null;
      const same = box !== null && JSON.stringify(box) === last;
      last = JSON.stringify(box);
      return same ? box : null;
    }, "the page to settle in the panel");
    await until(() => shows("Paint it"), "the page's controls");
    await shot("remote-open");

    // The body's 16px, then the button's own place. A real mouse, from the chat at a quick hand's pace: the app counts a
    // click as the person's only when it saw the pointer come to the page.
    const click = async (top: number) => {
      const x = Math.round(frame.x + 16 + 60), y = Math.round(frame.y + 16 + top + 20);
      for (let from = Math.round(frame.x) - 230; from < x; from += 45) await browser("mouse", "move", String(from), String(y));
      await browser("mouse", "move", String(x), String(y));
      await browser("mouse", "down");
      await browser("mouse", "up");
    };
    const started = Date.now();
    await click(190);
    await until(() => shows("20 m²"), "the area from the app", DRIVER ? 60_000 : 20_000);
    console.info(JSON.stringify({ desktop: DRIVER ? "real" : "pretend", clickToAnswerMs: Date.now() - started, evidence }));
    await shot("remote-done");

    await click(240);
    await until(() => shows("Paint"), "the failure in the page", 20_000);
    await until(async () => (await shows("Calculator. (")) || (await shows("in Calculator")), "why it failed", 30_000);
    await shot("remote-failed");

    // Advanced has a tab row: Remote is on it, another tab leaves it, and the card brings the panel back to its page.
    await ui("eval", "--js", ENABLE_ADVANCED_UI);
    const tab = () => evaluate(`document.querySelector('[data-testid="computer-tabs"] [aria-selected="true"]')?.id ?? ""`) as Promise<string>;
    await until(() => evaluate(`Boolean(document.querySelector('[data-testid="computer-tabs"]'))`), "the tab row");
    // This bot's home is its browser, which Advanced opens the panel on unless something asked for another view.
    await evaluate("document.querySelector('[data-computer-panel-close]').click(); true");
    await until(() => evaluate("!document.querySelector('[data-computer-panel]')"), "the panel to close");
    await until(() => evaluate(`Boolean(document.querySelector('${card}'))`), "the card in Advanced");
    await evaluate(`document.querySelector('${card}').click(); true`);
    const remoteTab = await until(async () => { const id = await tab(); return id.includes("remote") ? id : null; }, "the Remote tab to be selected");
    await until(() => evaluate("(document.querySelector('[data-computer-panel] iframe')?.getBoundingClientRect().height ?? 0) > 200"), "the page in Advanced");
    await shot("remote-advanced");
    await evaluate(`[...document.querySelectorAll('[data-testid="computer-tabs"] [role="tab"]')].find((one) => one.id.includes("data")).click(); true`);
    await until(async () => (await tab()).includes("data"), "the Data tab");
    await evaluate(`document.querySelector('${card}').click(); true`);
    await until(async () => (await tab()) === remoteTab, "the card to bring back the Remote tab");
    expect(await evaluate(`document.querySelector('[data-remote-bar]').textContent`)).toContain("Room maker");
    writeFileSync(join(evidence, "remote.json"), JSON.stringify({ frame, snapshot: await ui("snapshot") }, null, 2));
  } catch (error) {
    await failed?.().catch(() => {});
    throw error;
  } finally {
    lending = false;
    desktop.close();
    await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
  }
}, process.env.OMB_UI_E2E === "1" ? 720_000 : 300_000);
