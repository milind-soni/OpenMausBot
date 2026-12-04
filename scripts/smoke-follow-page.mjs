// Test-only: loads a follow page in a transparent window and reports what a live check needs. Run with
// env -u ELECTRON_RUN_AS_NODE node_modules/electron/dist/Electron.app/Contents/MacOS/Electron scripts/smoke-follow-page.mjs --url <url> --out <png>
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

const { app, BrowserWindow } = electron;

const SIZE = 120;
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(`--${name}`) + 1];
const url = flag("url");
const out = flag("out");
if (!url || !out) {
  console.error("usage: smoke-follow-page.mjs --url <url> --out <png>");
  app.exit(2);
}

const preload = join(dirname(fileURLToPath(import.meta.url)), "..", "electron", "follow-preload.cjs");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A top-level await on ready never resolves in an ES module main script, so the work starts from the ready callback.
async function main() {
  const win = new BrowserWindow({
    width: SIZE, height: SIZE, show: true, frame: false, transparent: true, hasShadow: false, backgroundColor: "#00000000",
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const consoleWarnings = [];
  win.webContents.on("console-message", (event) => {
    const { level, message } = event;
    if ((level === "warning" || level === "error") && !message.includes("Electron Security Warning")) consoleWarnings.push(message);
  });

  await win.loadURL(url);
  const paint = async () => win.webContents.capturePage();
  const painted = (image) => {
    const { width, height } = image.getSize();
    const px = image.toBitmap();
    const alpha = (x, y) => px[(y * width + x) * 4 + 3];
    const corners = [alpha(0, 0), alpha(width - 1, 0), alpha(0, height - 1), alpha(width - 1, height - 1)];
    let opaqueCenter = 0;
    for (let y = height / 4; y < (height * 3) / 4; y++) for (let x = width / 4; x < (width * 3) / 4; x++) if (alpha(Math.floor(x), Math.floor(y)) > 0) opaqueCenter++;
    return { corners, avatarPainted: opaqueCenter > 0 };
  };

  let image = await paint();
  let result = painted(image);
  for (let i = 0; i < 20 && !result.avatarPainted; i++) {
    await wait(250);
    image = await paint();
    result = painted(image);
  }
  await wait(300);
  image = await paint();
  result = painted(image);

  writeFileSync(out, image.toPNG());
  const probe = await win.webContents.executeJavaScript(
    "({ followKeys: window.follow ? Object.keys(window.follow).sort() : null, ogbType: typeof window.ogb })",
  );
  console.log(JSON.stringify({ ...probe, cornerAlpha: result.corners, avatarPainted: result.avatarPainted, consoleWarnings }));
  app.exit(0);
}

let failed = false;
const fail = (error) => {
  if (failed) return;
  failed = true;
  console.log(JSON.stringify({ error }));
  app.exit(1);
};

setTimeout(() => fail("timeout"), 20_000);
app.whenReady().then(main).catch((err) => fail(err instanceof Error ? err.message : String(err)));
