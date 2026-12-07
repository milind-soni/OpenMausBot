#!/usr/bin/env node
// "Add your own server" end to end in the real desktop app: this checkout's Electron main module in packaged mode (its
// built pages and server), a throwaway profile, HOME, data folder and mock keychain, driven through its own window
// against a throwaway Ubuntu machine with systemd and sshd in Docker (deploy/e2e/ssh-box.mjs).
// Pick the host → install → paired → open it → quit and launch again → still signed in through a reopened tunnel →
// Update from its row → Uninstall, confirmed.
//   pnpm build && pnpm build:server
//   OMB_SSH_INSTALL_ELECTRON_E2E=1 node deploy/e2e/ssh-install-electron.mjs [--keep] [--shots DIR]
// Needs Docker and the internet inside the container (nodejs.org, npmjs.com). The app's own sockets may reach only
// this computer. Its windows show on screen while it runs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startBox } from "./ssh-box.mjs";

if (process.env.OMB_SSH_INSTALL_ELECTRON_E2E !== "1") {
  console.log("Set OMB_SSH_INSTALL_ELECTRON_E2E=1 to run the desktop app against a throwaway Docker container.");
  process.exit(0);
}
const { values: args } = parseArgs({ options: { keep: { type: "boolean", default: false }, shots: { type: "string" } } });
const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
for (const needed of ["dist/index.html", "dist-server/desktop-entry.mjs"]) {
  if (!existsSync(join(ROOT_DIR, needed))) throw new Error(`no ${needed}: run pnpm build && pnpm build:server first`);
}
const OLD = "0.1.192";
const NEW = JSON.parse(readFileSync(join(ROOT_DIR, "package.json"), "utf8")).version;
const PORTS = [38811, 48811, 58811];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const log = (line) => console.log(`[ssh-electron] ${line}`);

const root = realpathSync(mkdtempSync(join(tmpdir(), "omb-ssh-electron-")));
const paths = { home: join(root, "home"), tmp: join(root, "tmp"), data: join(root, "data"), userData: join(root, "user-data"), stage: join(root, "stage"), evidence: join(root, "evidence") };
for (const dir of [paths.home, paths.tmp, paths.data, paths.userData, paths.evidence]) mkdirSync(dir, { recursive: true });
const secret = randomBytes(24).toString("hex");

/** A copy of electron/ beside the entry, on its own ports, with the built pages, server and skills as resources. */
function stage(version) {
  const app = join(paths.stage, "app"), resources = join(paths.stage, "resources");
  rmSync(paths.stage, { recursive: true, force: true });
  cpSync(join(ROOT_DIR, "electron"), join(app, "electron"), { recursive: true, filter: (source) => !/\.test\.|node-test\.|[\\/]node_modules([\\/]|$)/.test(source) });
  mkdirSync(join(app, "src", "locales"), { recursive: true });
  for (const file of readdirSync(join(ROOT_DIR, "src", "locales"))) if (file.endsWith(".json") && file !== "source-hashes.json") cpSync(join(ROOT_DIR, "src", "locales", file), join(app, "src", "locales", file));
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "openmausbot-ssh-e2e", productName: "OpenMausBot SSH e2e", version, type: "module", main: "entry.mjs" }));
  cpSync(join(ROOT_DIR, "deploy", "e2e", "ssh-install-electron-entry.mjs"), join(app, "entry.mjs"));
  const portsFile = join(app, "electron", "desktop-ports.mjs");
  const ports = readFileSync(portsFile, "utf8");
  if (!ports.includes("[8799, 18799, 28799]")) throw new Error("electron/desktop-ports.mjs no longer lists the ports this run replaces");
  writeFileSync(portsFile, ports.replace("[8799, 18799, 28799]", JSON.stringify(PORTS)));
  mkdirSync(resources, { recursive: true });
  for (const [name, from] of [["ui", "dist"], ["server", "dist-server"], ["skills", "skills"]]) symlinkSync(join(ROOT_DIR, from), join(resources, name));
  const blocker = join(paths.stage, "block.cjs");
  cpSync(join(ROOT_DIR, "scripts", "testing", "bench-launch-block.cjs"), blocker);
  return { app, resources, blocker };
}

let child = null;
async function launch(version) {
  const staged = stage(version);
  rmSync(join(root, "control-port"), { force: true });
  rmSync(join(paths.userData, "DevToolsActivePort"), { force: true });
  const env = {
    PATH: ["/usr/bin", "/bin", "/usr/sbin", "/sbin", dirname(process.execPath)].join(":"), HOME: paths.home, CFFIXED_USER_HOME: paths.home, TMPDIR: paths.tmp,
    LANG: "en_US.UTF-8", OMB_DATA_DIR: paths.data, OMB_TEST_SEALED_PATH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1", OMB_BENCH_EGRESS_LOG: join(root, "egress.log"),
    NODE_OPTIONS: `--require ${staged.blocker}`, OMB_SSH_E2E: JSON.stringify({ root, resources: staged.resources, blocker: staged.blocker, secret }),
    // Linux: the X server to draw on and its cookie (xvfb-run sets both; HOME is replaced, so ~/.Xauthority isn't found).
    ...Object.fromEntries(["DISPLAY", "XAUTHORITY"].filter((name) => process.env[name]).map((name) => [name, process.env[name]])),
  };
  const electron = createRequire(import.meta.url)("electron");
  child = spawn(electron, [staged.app, "--use-mock-keychain", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost",
    `--user-data-dir=${paths.userData}`, "--remote-debugging-port=0"], { env, cwd: paths.tmp, stdio: ["ignore", "pipe", "pipe"] });
  const out = join(paths.evidence, "electron.log");
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => writeFileSync(out, chunk, { flag: "a" }));
  child.once("exit", (code, signal) => log(`app exited ${code ?? signal}`));
  for (let i = 0; i < 600 && !(existsSync(join(root, "control-port")) && existsSync(join(paths.userData, "DevToolsActivePort"))); i++) {
    if (child.exitCode !== null) throw new Error(`the app stopped at launch; see ${out}`);
    await sleep(100);
  }
}

async function main(body) {
  const port = readFileSync(join(root, "control-port"), "utf8").trim();
  const response = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", headers: { "x-e2e-secret": secret }, body });
  const answer = await response.json();
  if (answer.error) throw new Error(answer.error);
  return answer.value;
}

/** The DevTools connection to the app's main window, whatever page it shows. */
async function page() {
  const port = readFileSync(join(paths.userData, "DevToolsActivePort"), "utf8").split("\n")[0].trim();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((one) => one.type === "page" && /^http:\/\/127\.0\.0\.1:\d+/.test(one.url) && !one.url.includes("/rail"));
  if (!target) return null;
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  let next = 0;
  const waiting = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  const send = (method, params = {}) => new Promise((done) => { const id = ++next; waiting.set(id, done); socket.send(JSON.stringify({ id, method, params })); });
  return {
    url: target.url,
    close: () => socket.close(),
    async evaluate(expression) {
      const answer = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (answer.result?.exceptionDetails) throw new Error(answer.result.exceptionDetails.exception?.description ?? "evaluation failed");
      return answer.result?.result?.value;
    },
    async shot(name) {
      const answer = await send("Page.captureScreenshot", { format: "png" });
      if (answer.result?.data) writeFileSync(join(paths.evidence, `${name}.png`), Buffer.from(answer.result.data, "base64"));
    },
  };
}

/** Evaluates `expression` in the window again and again until it is truthy; the page may change under it. */
async function until(expression, { ms = 60_000, what = expression } = {}) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    const view = await page().catch(() => null);
    if (view) {
      try {
        const value = await view.evaluate(expression);
        if (value) { view.close(); return value; }
      } catch (error) { last = error; }
      view.close();
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (${last.message})` : ""}`);
}
const inPage = async (expression) => { const view = await page(); try { return await view.evaluate(expression); } finally { view.close(); } };
const shot = async (name) => { const view = await page(); try { await view.shot(name); } finally { view.close(); } };
const click = (selector) => inPage(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error("no ${selector.replace(/"/g, "'")}"); el.click(); return true; })()`);
const openDevices = () => main(`for (const win of electron.BrowserWindow.getAllWindows()) win.webContents.send("app:open-settings", "devices"); return true;`);
const environments = () => JSON.parse(readFileSync(join(paths.userData, "environments.json"), "utf8"));
const quit = async () => {
  await main("setTimeout(() => electron.app.quit(), 50); return true;").catch(() => null);
  for (let i = 0; i < 300 && child.exitCode === null && child.signalCode === null; i++) await sleep(100);
  if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); throw new Error("the app did not quit"); }
};

let box = null;
let passed = false;
try {
  box = await startBox(paths.home);
  log(`machine ${box.name} up; launching the app as ${OLD}`);
  await launch(OLD);
  await until(`document.readyState === "complete" && Boolean(document.querySelector("#root > *"))`, { what: "the app's first page", ms: 120_000 });
  await inPage(`localStorage.setItem("omb-analytics-opt-out", "1"); localStorage.setItem("omb-email-gate", "skipped"); localStorage.setItem("omb-simple-mode-prompt", "1"); true`);

  log("1. Settings → Devices → Add a device → Your own server → e2e-box → Set up");
  await openDevices();
  await until(`Boolean(document.querySelector("[data-add-device]"))`, { what: "Devices' Add a device" });
  await click("[data-add-device]");
  await until(`Boolean(document.querySelector('[data-add-kind="server"]'))`);
  await click('[data-add-kind="server"]');
  await until(`Boolean(document.querySelector('[data-setup-host="e2e-box"]'))`, { what: "e2e-box in the host list" });
  const listed = await inPage(`[...document.querySelectorAll("[data-setup-host]")].map((row) => row.dataset.setupHost)`);
  assert.deepEqual(listed, ["e2e-box", "other"], "the git host is left out");
  await click('[data-setup-host="e2e-box"]');
  await shot("01-pick");
  await click("[data-setup-start]");
  const started = Date.now();
  const outcome = await until(`document.querySelector("[data-setup-ready]") ? "ready" : document.querySelector("[data-setup-failure]")?.textContent ?? ""`, { ms: 600_000, what: "the setup to finish" });
  await shot("02-ready");
  assert.equal(outcome, "ready", `setup stopped: ${outcome}`);
  log(`   ready in ${Math.round((Date.now() - started) / 1000)} s`);
  const saved = environments().environments.find((entry) => entry.ssh?.target === "e2e-box");
  assert.ok(saved, "saved with its ssh details");
  const origin = saved.origin;
  const cookies = await main(`return (await electron.session.defaultSession.cookies.get({ url: ${JSON.stringify(origin)} })).map((cookie) => cookie.name);`);
  assert.ok(cookies.some((name) => name.startsWith("omb_session_")), `paired with a session cookie (${cookies})`);

  log("2. Open it: the window lands on the server, signed in");
  await click("[data-setup-open]");
  await until(`location.origin === ${JSON.stringify(origin)} && Boolean(document.querySelector("#root > *"))`, { ms: 60_000, what: "the server's own page" });
  const session = await until(`fetch("/api/auth/session", { credentials: "include" }).then((r) => r.json()).then((body) => body.kind)`, { what: "the session" });
  assert.equal(session, "session");
  await shot("03-on-server");

  log("3. Quit and launch again: the tunnel opens again and the window is still signed in there");
  await quit();
  await launch(NEW);
  await until(`location.origin === ${JSON.stringify(origin)} && Boolean(document.querySelector("#root > *"))`, { ms: 120_000, what: "the server's page after a relaunch" });
  assert.equal(await until(`fetch("/api/auth/session", { credentials: "include" }).then((r) => r.json()).then((body) => body.kind)`, { what: "the session after a relaunch" }), "session");
  await shot("04-relaunched");

  log(`4. Back on this computer, Devices → the server's row → Update (${OLD} → ${NEW})`);
  await inPage(`window.ogb.workspaces.thisComputer().then(() => true)`);
  await until(`location.port === "${PORTS[0]}" && Boolean(document.querySelector("#root > *"))`, { ms: 60_000, what: "this computer's page" });
  await openDevices();
  const node = `place:${saved.id}`;
  await until(`Boolean(document.querySelector('[data-device-node="${node}"]'))`, { what: "the server's row" });
  await click(`[data-device-node="${node}"]`);
  // The row offers Update once Settings → Servers' check sees the server behind this app.
  await until(`Boolean(document.querySelector('[data-device-details="${node}"] [data-device-action="setup-again"]'))`, { ms: 180_000, what: "Update on the server's row" });
  await shot("05-row");
  await click(`[data-device-details="${node}"] [data-device-action="setup-again"]`);
  assert.equal(await until(`document.querySelector("[data-setup-ready]") ? "ready" : document.querySelector("[data-setup-failure]")?.textContent ?? ""`, { ms: 600_000, what: "the update to finish" }), "ready");
  await shot("06-updated");
  assert.equal(JSON.parse(box.asMaus("curl -fsS http://127.0.0.1:8799/api/health")).version, NEW);
  assert.equal(box.asMaus("readlink ~/.openmausbot-server/previous").trim(), `app/${OLD}`);
  await click("[data-setup-done]");
  await until(`Boolean(document.querySelector('[data-device-node="${node}"]'))`, { what: "the server's row after the update" });
  if (!(await inPage(`Boolean(document.querySelector('[data-device-details="${node}"]'))`))) await click(`[data-device-node="${node}"]`);
  await until(`!document.querySelector('[data-device-details="${node}"] [data-device-action="setup-again"]') && !document.querySelector('[data-device-node="${node}"]')?.closest("[data-device-row]")?.textContent?.includes("A new version is ready")`,
    { ms: 15_000, what: "the row to drop Update, well before the next minute's check" });
  await shot("06b-row-updated");

  log("5. Uninstall from its row: the service goes, the data stays, the row goes");
  // Done goes back to the list with the server's row open.
  await until(`Boolean(document.querySelector('[data-device-node="${node}"]'))`, { what: "the server's row again" });
  if (!(await inPage(`Boolean(document.querySelector('[data-device-action="uninstall"]'))`))) await click(`[data-device-node="${node}"]`);
  await until(`Boolean(document.querySelector('[data-device-action="uninstall"]'))`, { what: "Uninstall on the row" });
  await click('[data-device-action="uninstall"]');
  await until(`Boolean(document.querySelector("[role=alertdialog]"))`, { what: "Uninstall's question" });
  await shot("07a-uninstall-ask");
  await inPage(`(() => { const buttons = [...document.querySelectorAll("[role=alertdialog] button")]; buttons.find((button) => button.textContent === "Uninstall").click(); return true; })()`);
  await until(`!document.querySelector('[data-device-node="${node}"]')`, { ms: 120_000, what: "the row to go" });
  await shot("07-uninstalled");
  assert.ok(!environments().environments.some((entry) => entry.id === saved.id), "forgotten here");
  const left = box.asMaus("ls -A ~/.openmausbot-server; ls ~/.config/systemd/user/ 2>/dev/null || true").trim().split("\n");
  assert.deepEqual(left.filter((line) => line && line !== "default.target.wants"), ["data", "logs"]);
  const egress = existsSync(join(root, "egress.log")) ? readFileSync(join(root, "egress.log"), "utf8").split("\n").filter((line) => line.includes("blocked")) : [];
  log(`   the app's own blocked attempts to reach beyond this computer: ${egress.length}`);
  await quit();
  passed = true;
  log("passed");
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  box?.stop();
  if (args.shots) { mkdirSync(args.shots, { recursive: true }); for (const file of readdirSync(paths.evidence)) cpSync(join(paths.evidence, file), join(args.shots, `live-${file}`)); }
  if (passed && !args.keep) rmSync(root, { recursive: true, force: true });
  else log(`kept ${root}`);
}
