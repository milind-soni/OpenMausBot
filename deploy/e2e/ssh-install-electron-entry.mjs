// The Electron entry deploy/e2e/ssh-install-electron.mjs stages beside a copy of electron/: it refuses to start unless
// every folder the app derives is inside the run's own root and the keychain is a mock one, refuses link and login-item
// registration and global shortcuts, opens a loopback control port for the harness, then loads the app's real main
// module in packaged mode.
import { app, BrowserWindow, globalShortcut, session } from "electron";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";

const config = JSON.parse(process.env.OMB_SSH_E2E ?? "null");
if (!config) { console.error("ssh-install-electron-entry runs only under deploy/e2e/ssh-install-electron.mjs"); app.exit(64); await new Promise(() => {}); }
createRequire(import.meta.url)(config.blocker);

const real = (target) => {
  let known = path.resolve(target);
  const rest = [];
  while (!fs.existsSync(known) && path.dirname(known) !== known) { rest.unshift(path.basename(known)); known = path.dirname(known); }
  return path.join(fs.realpathSync(known), ...rest);
};
const inside = (target) => { const full = real(target); return full === config.root || full.startsWith(config.root + path.sep); };
const derived = {
  home: app.getPath("home"), appData: app.getPath("appData"), userData: app.getPath("userData"), logs: app.getPath("logs"),
  downloads: app.getPath("downloads"), dataDir: process.env.OMB_DATA_DIR ?? "", envHome: process.env.HOME ?? "", tmp: process.env.TMPDIR ?? "",
};
const outside = Object.entries(derived).filter(([, value]) => !value || !inside(value));
if (outside.length || !app.commandLine.hasSwitch("use-mock-keychain") || !app.commandLine.hasSwitch("host-resolver-rules")) {
  console.error(`ssh-install-electron-entry: refusing to start: ${JSON.stringify({ outside, derived })}`);
  app.exit(65);
  await new Promise(() => {});
}

Object.defineProperty(app, "isPackaged", { value: true, configurable: true });
Object.defineProperty(process, "resourcesPath", { value: config.resources, configurable: true, enumerable: true });
for (const [target, name, result] of [[app, "setAsDefaultProtocolClient", true], [app, "setLoginItemSettings", undefined], [globalShortcut, "register", false], [globalShortcut, "registerAll", undefined]]) {
  target[name] = () => result;
}

// The harness's way into main: run a function body with Electron's modules, answer with its JSON result. Loopback only,
// and only with the run's own random secret.
const AsyncFunction = (async () => {}).constructor;
const control = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", async () => {
    if (request.headers["x-e2e-secret"] !== config.secret) { response.writeHead(403).end(); return; }
    try {
      const value = await new AsyncFunction("electron", body)({ app, BrowserWindow, session });
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ value: value ?? null }));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: String(error?.stack ?? error) }));
    }
  });
});
control.listen(0, "127.0.0.1", () => fs.writeFileSync(path.join(config.root, "control-port"), String(control.address().port)));
app.on("will-quit", () => control.close());

await import(new URL("./electron/boot.mjs", import.meta.url).href);
