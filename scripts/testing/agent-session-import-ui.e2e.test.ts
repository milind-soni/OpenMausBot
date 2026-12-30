// The real renderer against the disposable fake-engine fixture: the bot menu opens the import dialog for a Claude bot
// and a Codex bot, a session written the way each CLI writes one is imported, and the Claude next message resumes it.
// No real CLI or session is used.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { chatgptAccountHome } from "../../server/drivers/codex-account-home.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { readRegistry } from "../../server/testing/registry.ts";
import { transcriptPath } from "../../server/drivers/claude-transcript-images.ts";
import { runControlOmb } from "../control-omb.ts";
import { UI_TOOLS_DIR } from "./control-omb-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SESSION = "11111111-1111-4111-8111-111111111111";
const CODEX_SESSION = "22222222-2222-4222-8222-222222222222";
const binary = resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env });
const forced = process.env.OMB_UI_E2E === "1";
const enabled = forced || Boolean(binary);
if (!enabled) console.log("skipping agent session import UI e2e: no agent-browser; set OMB_UI_E2E=1 to install the pinned release");
const LAUNCH_TIMEOUT_MS = forced && !binary ? 600_000 : 180_000;

interface FixtureInfo { ui: string; url: string; dataDir: string; botId: string; logPath: string }

describe("importing a terminal agent session", () => {
  let child: ChildProcess | undefined;
  let info: FixtureInfo;
  let scratch: string | undefined;
  afterAll(async () => {
    if (child?.connected) child.send("stop");
    await waitForExit(child, { graceMs: 30_000 });
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  (enabled ? it : it.skip)("opens the session from the bot menu, shows its chat, and resumes it", async () => {
    let stdout = "";
    let stderr = "";
    scratch = mkdtempSync(join(tmpdir(), "omb-claude-import-ui-"));
    const launches = join(scratch, "launches.jsonl");
    const launcher = new URL("./control-omb-ui.ts", import.meta.url).href;
    const bootstrap = `import { launchUi } from ${JSON.stringify(launcher)};
      process.on('message', message => { if (message === 'stop') process.emit('SIGINT'); });
      try { await launchUi([]); } finally { process.disconnect(); }`;
    child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", bootstrap], {
      cwd: ROOT, env: { ...process.env, FAKE_CLAUDE_LAUNCHES: launches }, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    child.on("error", (error) => { stderr += error.message; });
    await expect.poll(() => {
      if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(`UI launcher exited: ${stderr}`);
      try { info = JSON.parse(stdout); return Boolean(info.ui); } catch { return false; }
    }, { timeout: LAUNCH_TIMEOUT_MS + 120_000, interval: 250 }).toBe(true);

    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", info.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const snapshot = async () => (await ui("snapshot")).snapshot as string;
    const project = join(info.dataDir, "terminal-project");
    mkdirSync(project, { recursive: true });
    const transcript = transcriptPath(join(info.dataDir, ".claude"), project, SESSION);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, [
      { uuid: "u1", parentUuid: null, type: "user", cwd: project, timestamp: "2026-11-30T09:00:00.000Z", sessionId: SESSION, message: { role: "user", content: "Remember the word HERON." } },
      { uuid: "a1", parentUuid: "u1", type: "assistant", cwd: project, timestamp: "2026-11-30T09:00:01.000Z", sessionId: SESSION, message: { role: "assistant", content: [{ type: "text", text: "I will remember HERON. The passphrase is KINGFISHER." }] } },
      { type: "last-prompt", leafUuid: "a1", sessionId: SESSION },
    ].map((row) => JSON.stringify(row)).join("\n"));
    for (let index = 0; index < 505; index += 1) {
      const id = `20000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
      const file = join(dirname(transcript), `${id}.jsonl`);
      writeFileSync(file, [
        { uuid: `u-${index}`, parentUuid: null, type: "user", cwd: project, timestamp: "2026-11-29T09:00:00.000Z", sessionId: id, message: { role: "user", content: `Older session ${index + 1}` } },
        { uuid: `a-${index}`, parentUuid: `u-${index}`, type: "assistant", cwd: project, timestamp: "2026-11-29T09:00:01.000Z", sessionId: id, message: { role: "assistant", content: [{ type: "text", text: `Reply ${index + 1}` }] } },
        { type: "last-prompt", leafUuid: `a-${index}`, sessionId: id },
      ].map((row) => JSON.stringify(row)).join("\n"));
      const at = new Date(Date.UTC(2026, 10, 29, 9, 0, 0) - index * 1_000);
      utimesSync(file, at, at);
    }
    const codexProject = join(info.dataDir, "codex-project");
    mkdirSync(codexProject, { recursive: true });
    const codexFolder = join(info.dataDir, ".codex", "sessions", "2026", "11", "30");
    mkdirSync(codexFolder, { recursive: true });
    const rollout = `rollout-2026-11-30T09-00-00-${CODEX_SESSION}.jsonl`;
    writeFileSync(join(codexFolder, rollout), [
      { timestamp: "2026-11-30T09:00:00.000Z", type: "session_meta", payload: { id: CODEX_SESSION, cwd: codexProject, timestamp: "2026-11-30T09:00:00.000Z" } },
      { timestamp: "2026-11-30T09:00:00.000Z", type: "turn_context", payload: { model: "gpt-5.1-codex", cwd: codexProject } },
      { timestamp: "2026-11-30T09:00:01.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Codex remembers HERON." }] } } },
      { timestamp: "2026-11-30T09:00:02.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "a1", content: [{ type: "Text", text: "Codex will remember HERON. The watchword is OSPREY." }] } } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    writeFileSync(join(info.dataDir, ".codex", "session_index.jsonl"), `${JSON.stringify({ id: CODEX_SESSION, thread_name: "Codex terminal session", updated_at: "2026-11-30T09:00:02.000Z" })}\n`);

    await expect.poll(() => evaluate(`(() => { const row = document.querySelector('[data-sidebar-bot-row="${info.botId}"]');
      if (!row) return false;
      const box = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + 8 }));
      return true; })()`), { timeout: 20_000 }).toBe(true);
    await expect.poll(snapshot, { timeout: 15_000 }).toContain("Import a session…");
    await ui("click", "--name", "Import a session…");
    await expect.poll(snapshot, { timeout: 15_000 }).toContain("Remember the word HERON.");
    await expect.poll(() => evaluate(`(() => {
      const title = [...document.querySelectorAll('[role="dialog"] h2')].find((node) => node.textContent.includes('Import a session'));
      return Boolean(title); })()`), { timeout: 10_000 }).toBe(true);
    const opened = await snapshot();
    expect(opened).toContain("terminal-project");
    await expect.poll(snapshot, { timeout: 15_000 }).toContain("250 / 506 sessions");
    expect(await evaluate(`Boolean(document.querySelector('[role="dialog"] [data-select-trigger][aria-label="Sort sessions"]'))`)).toBe(true);
    await expect.poll(() => evaluate(`document.querySelector('[role="dialog"]')?.textContent.includes('History refreshed') ?? false`), { timeout: 10_000 }).toBe(true);
    const sortTrigger = `document.querySelector('[role="dialog"] [data-select-trigger][aria-label="Sort sessions"]')`;
    expect(await evaluate(`(() => { const button = ${sortTrigger}; button?.click(); return Boolean(button); })()`)).toBe(true);
    await expect.poll(() => evaluate(`Boolean(document.querySelector('[role="listbox"] [data-value="created"]'))`), { timeout: 5_000 }).toBe(true);
    expect(await evaluate(`(() => { const option = document.querySelector('[role="listbox"] [data-value="created"]'); option?.click(); return Boolean(option); })()`)).toBe(true);
    await expect.poll(() => evaluate(`${sortTrigger}?.textContent ?? ''`), { timeout: 10_000 }).toContain("Created");
    await expect.poll(snapshot, { timeout: 20_000 }).toContain("250 / 506 sessions");
    const shownCount = () => evaluate(`(() => {
      const line = [...document.querySelectorAll('[role="dialog"] p')].find((node) => /\\d+ \\/ \\d+ sessions/.test(node.textContent));
      return line?.textContent ?? null; })()`);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await shownCount()).toContain("250 / 506");
    expect(await evaluate(`(() => {
      const box = document.querySelector('[role="dialog"] .overflow-y-auto');
      if (!box) return false;
      box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight - 100);
      return true; })()`)).toBe(true);
    await expect.poll(shownCount, { timeout: 20_000 }).toContain("500 / 506");
    expect(await evaluate(`(() => {
      const box = document.querySelector('[role="dialog"] .overflow-y-auto');
      if (!box) return false;
      box.scrollTop = box.scrollHeight;
      return true; })()`)).toBe(true);
    await expect.poll(shownCount, { timeout: 20_000 }).toContain("506 / 506");
    expect(await snapshot()).not.toContain("Show more sessions");

    expect(await evaluate(`document.querySelectorAll('[role="dialog"] section').length`)).toBe(1);
    const filters = `document.querySelector('[role="dialog"] button[aria-label="Filters"]')`;
    expect(await evaluate(`(() => { const button = ${filters}; button?.click(); return Boolean(button); })()`)).toBe(true);
    await expect.poll(() => evaluate(`document.querySelector('[role="menu"]')?.textContent.includes('Claude Code') ?? false`), { timeout: 5_000 }).toBe(true);
    expect(await evaluate(`(() => {
      const items = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')];
      return items.length === 11
        && items.every((item) => item.children[1]?.querySelector('svg'))
        && items.some((item) => (item.textContent || '').includes('Claude Code') && item.getAttribute('aria-checked') === 'true')
        && items.some((item) => (item.textContent || '').includes('Codex') && item.getAttribute('aria-checked') === 'false')
        && items.some((item) => (item.textContent || '').includes('Hermes') && item.getAttribute('aria-checked') === 'false')
        && items.some((item) => (item.textContent || '').includes('OpenCode 2') && item.getAttribute('aria-checked') === 'false')
        && items.some((item) => (item.textContent || '').includes('OpenClaw') && item.getAttribute('aria-checked') === 'false'); })()`)).toBe(true);
    // Multi-select Codex alongside Claude Code (menu stays open and combines both agents).
    expect(await evaluate(`(() => {
      const item = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')].find((node) => (node.textContent || '').includes('Codex'));
      item?.click();
      return Boolean(item); })()`)).toBe(true);
    await expect.poll(() => evaluate(`(() => {
      const items = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')];
      const checked = items.filter((item) => item.getAttribute('aria-checked') === 'true');
      return items.length === 11 && checked.length === 2; })()`), { timeout: 5_000 }).toBe(true);
    await expect.poll(snapshot, { timeout: 20_000 }).toContain("250 / 507 sessions");
    await expect.poll(snapshot, { timeout: 20_000 }).toContain("Codex terminal session");
    await expect.poll(() => evaluate(`document.querySelector('[role="dialog"]')?.textContent.includes('This bot runs Claude Code') ?? false`), { timeout: 5_000 }).toBe(true);
    // One-click Clear empties selection while keeping the menu open.
    expect(await evaluate(`(() => {
      const clear = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((node) => (node.textContent || '').trim() === 'Clear');
      clear?.click();
      return Boolean(clear); })()`)).toBe(true);
    await expect.poll(() => evaluate(`(() => {
      const items = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')];
      return items.length === 11 && items.every((item) => item.getAttribute('aria-checked') === 'false'); })()`), { timeout: 5_000 }).toBe(true);
    await expect.poll(snapshot, { timeout: 10_000 }).toContain("No agents selected.");
    // Re-select Claude Code only and close the menu.
    expect(await evaluate(`(() => {
      const item = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')].find((node) => (node.textContent || '').includes('Claude Code'));
      item?.click();
      return Boolean(item); })()`)).toBe(true);
    expect(await evaluate(`(() => { const button = ${filters}; button?.click(); return Boolean(button); })()`)).toBe(true);
    await expect.poll(snapshot, { timeout: 20_000 }).toContain("250 / 506 sessions");

    const search = async (value: string) => evaluate(`(() => {
      const input = document.querySelector('[role="dialog"] input[type="search"]');
      if (!input) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true; })()`);
    expect(await search("no such session")).toBe(true);
    await expect.poll(snapshot, { timeout: 15_000 }).toContain("No session matches that search.");
    await search("KINGFISHER");
    await expect.poll(snapshot, { timeout: 30_000 }).toContain("Remember the word HERON.");
    expect(await snapshot()).toContain("KINGFISHER");
    await expect.poll(() => evaluate(`[...document.querySelectorAll('[role="dialog"] mark')].some((node) => (node.textContent || '').includes('KINGFISHER'))`), { timeout: 30_000 }).toBe(true);

    await evaluate(`(() => {
      const row = [...document.querySelectorAll('[role="dialog"] button')].find((node) => node.textContent.includes('Remember the word HERON.'));
      row?.click();
      return Boolean(row); })()`);
    await expect.poll(() => evaluate(`document.querySelector('[role="dialog"]') === null`), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => {
      const text = await snapshot();
      return text.includes("Remember the word HERON.") && text.includes("I will remember HERON.");
    }, { timeout: 20_000 }).toBe(true);
    expect(await snapshot()).not.toContain("Import a session");

    await ui("type", "--name", "Message Pepper", "--text", "Which word was it?");
    await ui("press", "--keys", "Enter");
    await ui("wait-settle", "--timeout", "60");
    const shown = await snapshot();
    expect(shown).toContain("Remember the word HERON.");
    expect(shown).toContain("hello from fake claude");
    const saved = readRegistry(info.dataDir).bots.find((bot) => bot.id === info.botId);
    const held = saved?.tasks?.find((task: any) => task.threadId === saved.threadId);
    expect(held?.resumeCursors?.claude).toBeTruthy();
    expect(held?.resumeCursors?.claude).not.toBe(SESSION);
    const launched = readFileSync(launches, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv: string[] });
    const resumed = launched.find((entry) => entry.argv.includes("--resume"));
    expect(resumed).toBeTruthy();
    expect(resumed!.argv[resumed!.argv.indexOf("--resume") + 1]).toBe(SESSION);
    expect(resumed!.argv).toContain("--fork-session");

    const codexBot = (await evaluate(`fetch('/api/bots', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Codex importer', modelSelection: { instanceId: 'chatgpt', model: 'gpt-5.1-codex' } }) })
      .then((response) => response.json()).then((body) => body.bot)`)) as { id: string } | undefined;
    expect(codexBot?.id).toBeTruthy();
    await expect.poll(() => evaluate(`(() => {
      const row = document.querySelector('[data-sidebar-bot-row="${codexBot!.id}"]');
      if (!row) return false;
      const box = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + 8 }));
      return true; })()`), { timeout: 20_000 }).toBe(true);
    await expect.poll(snapshot, { timeout: 15_000 }).toContain("Import a session…");
    await ui("click", "--name", "Import a session…");
    await expect.poll(snapshot, { timeout: 20_000 }).toContain("Codex terminal session");
    expect(await evaluate(`(() => { const button = ${filters}; button?.click(); return Boolean(button); })()`)).toBe(true);
    await expect.poll(() => evaluate(`(() => {
      const items = [...document.querySelectorAll('[role="menu"] [role="menuitemcheckbox"]')];
      return items.length === 11
        && items.some((item) => (item.textContent || '').includes('Claude Code') && item.getAttribute('aria-checked') === 'false')
        && items.some((item) => (item.textContent || '').includes('Codex') && item.getAttribute('aria-checked') === 'true'); })()`), { timeout: 5_000 }).toBe(true);
    expect(await evaluate(`(() => { const button = ${filters}; button?.click(); return Boolean(button); })()`)).toBe(true);
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('[role="dialog"] button')].find((node) => node.textContent.includes('Codex terminal session'));
      row?.click();
      return Boolean(row); })()`);
    await expect.poll(() => evaluate(`document.querySelector('[role="dialog"]') === null`), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => {
      const text = await snapshot();
      return text.includes("Codex remembers HERON.") && text.includes("The watchword is OSPREY.");
    }, { timeout: 20_000 }).toBe(true);
    const codexSaved = readRegistry(info.dataDir).bots.find((bot) => bot.id === codexBot!.id);
    const codexTask = codexSaved?.tasks?.find((task: any) => task.threadId === codexSaved.threadId);
    expect(codexTask?.resumeCursors).toEqual({ chatgpt: CODEX_SESSION });
    expect(existsSync(join(chatgptAccountHome("chatgpt", info.dataDir), "sessions", "2026", "11", "30", rollout))).toBe(true);

    const shot = join(info.dataDir, "agent-session-import.png");
    await ui("screenshot", "--out", shot);
    writeFileSync(`${info.logPath}.agent-session-import-ui.json`, JSON.stringify({ fixture: info, opened, shown, resumed: resumed!.argv, codexBotId: codexBot!.id, shot }, null, 2));
  }, LAUNCH_TIMEOUT_MS + 300_000);
});
