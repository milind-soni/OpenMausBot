// Run with
// env -u ELECTRON_RUN_AS_NODE pnpm exec electron scripts/smoke-follow-page.mjs --url <url> --out <png>
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

const { app, BrowserWindow } = electron;

const SIZE = 120;
const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(`--${name}`);
  const value = at === -1 ? undefined : args[at + 1];
  return value?.startsWith("--") ? undefined : value;
};
const url = flag("url");
const out = flag("out");

app.setPath("userData", join(tmpdir(), "smoke-follow-page"));

const preload = join(dirname(fileURLToPath(import.meta.url)), "..", "electron", "follow-preload.cjs");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Electron 43: a top-level await on app.whenReady() in an ES module main script never resolves.
async function main() {
  if (!url || !out) return fail("usage: smoke-follow-page.mjs --url <url> --out <png>");
  const win = new BrowserWindow({
    width: SIZE, height: SIZE, show: false, frame: false, transparent: true, hasShadow: false, backgroundColor: "#00000000",
    webPreferences: { preload, partition: `smoke-${process.pid}`, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.showInactive();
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
    "({ followPage: [...document.scripts].some((script) => /\\/(src\\/)?follow[.-]/.test(script.src)), followKeys: window.follow ? Object.keys(window.follow).sort() : null, ogbType: typeof window.ogb })",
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
