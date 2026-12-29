// Omarchy (Arch + Hyprland) support for "This computer". Every other Wayland desktop stays blocked: only Hyprland with
// Cua's own compositor plugin gives the agent seats of its own, so the person's pointer and keyboard are never shared.
// https://cua.ai/docs/cua-sdk/guides/omarchy
const { spawn } = require("node:child_process");
const fs = require("node:fs");

const OMARCHY_GUIDE_URL = "https://cua.ai/docs/cua-sdk/guides/omarchy";
const HYPRCTL = "/usr/bin/hyprctl";
const PACMAN = "/usr/bin/pacman";
const SYSTEM_DRIVER = "/usr/bin/cua-driver";
const SYSTEM_DRIVER_PACKAGE = "cua-driver-bin";
const PROBE_TIMEOUT_MS = 2_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

const PLUGIN_REQUIRED_MESSAGE =
  "To use This computer on Omarchy, install and enable cua-hyprland-plugin, reload Hyprland, then try again " +
  `(Cua's Omarchy guide: ${OMARCHY_GUIDE_URL}).`;

// Hyprland 0.57.2's plugin API is "0.2" and no longer exports CWindow::getPID()
// (hyprwm/Hyprland v0.57.2 PluginAPI.hpp). dlopen resolves that symbol before the API check, and an unresolved one exits the compositor.
const PLUGIN_MODULE = "/usr/lib/cua/hyprland/cua-hyprland-plugin.so";
const MAX_PLUGIN_BYTES = 32 * 1024 * 1024;
const WINDOW_GET_PID_SYMBOLS = ["_ZN7CWindow6getPIDEv", "_ZNK7CWindow6getPIDEv"];
const PLUGIN_ABI_MESSAGE =
  "The installed cua-hyprland-plugin still calls CWindow::getPID() and was built for plugin API 0.1, so loading it crashes Hyprland 0.57. " +
  "Update the Omarchy package so the plugin matches this Hyprland before turning it on. This computer cannot run without that plugin " +
  `(Cua's Omarchy guide: ${OMARCHY_GUIDE_URL}).`;

function desktopNames(env) {
  return [env.XDG_CURRENT_DESKTOP, env.XDG_SESSION_DESKTOP]
    .flatMap((value) => String(value ?? "").toLowerCase().split(":"))
    .filter(Boolean);
}

/** A Hyprland session: Hyprland's own instance signature, and the desktop names it as Hyprland. */
function isHyprlandSession(env = process.env) {
  const signature = String(env.HYPRLAND_INSTANCE_SIGNATURE ?? "");
  return /^[A-Za-z0-9_.-]{1,200}$/.test(signature) && desktopNames(env).includes("hyprland");
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Read `hyprctl -j cua:status`. Active only when the input build of the plugin is loaded into this compositor (ABI
 * match), configured on, and its input transport is up. A loaded discovery-only module, a disabled plugin, a stale
 * module after a Hyprland update, or anything unreadable is not active.
 */
function parseCuaPluginStatus(stdout) {
  let status;
  try {
    status = JSON.parse(String(stdout ?? ""));
  } catch {
    return "inactive";
  }
  if (!isObject(status) || status.name !== "cua-hyprland-plugin") return "inactive";
  const input = status.input;
  const active =
    status.state === "input_v3_candidate" &&
    status.configured === true &&
    isObject(status.abi) && status.abi.match === true &&
    isObject(status.transport) && status.transport.ready === true &&
    isObject(input) && input.transport_ready === true && input.test_only !== true &&
    Number.isSafeInteger(input.protocol) && input.protocol >= 3;
  return active ? "active" : "inactive";
}

/** Run a fixed system binary with no shell, a short deadline and bounded output. */
function runBounded(command, args, { env, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { env, shell: false, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolve({ exitCode: null, stdout: "" });
      return;
    }
    let stdout = "";
    let settled = false;
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        stdout = "";
        finish(null);
      }
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, timeoutMs);
    timer.unref?.();
  });
}

/** Itanium C++ name of `CWindow::getPID()`, the symbol Hyprland 0.57 dropped. */
function pluginReferencesWindowGetPid(bytes) {
  const text = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes == null ? "" : String(bytes));
  return WINDOW_GET_PID_SYMBOLS.some((symbol) => text.includes(symbol));
}

/** `hyprctl -j version` reports `{ "version": "0.57.2" }`. Older hyprctl prints `Hyprland 0.56.2 built from ...`. */
function parseHyprlandVersion(stdout) {
  const text = String(stdout ?? "").trim();
  let version = "";
  try {
    const parsed = JSON.parse(text);
    if (isObject(parsed) && typeof parsed.version === "string") version = parsed.version.trim();
  } catch {
    version = /^Hyprland v?(\d+\.\d+(?:\.\d+)?)\b/m.exec(text)?.[1] ?? "";
  }
  version = version.replace(/^v/, "");
  return /^(\d+)\.(\d+)(?:\.(\d+))?$/.test(version) ? version : "";
}

/** Hyprland 0.57.0 removed `CWindow::getPID()` (trycua/cua#6232). Later majors keep that removal. */
function hyprlandDropsWindowGetPid(version) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(version ?? ""));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 0 || minor >= 57;
}

function pluginLoadCrashesHyprland(hyprlandVersion, pluginBytes) {
  return hyprlandDropsWindowGetPid(hyprlandVersion) && pluginReferencesWindowGetPid(pluginBytes);
}

function readBoundedFile(file, { readFileSync = fs.readFileSync, lstatSync = fs.lstatSync } = {}) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PLUGIN_BYTES) return null;
    return readFileSync(file);
  } catch {
    return null;
  }
}

function commandLocale(env) {
  return { ...env, LANG: "C", LC_ALL: "C" };
}

/**
 * Whether Cua's Hyprland plugin is active in this session. Uses the system hyprctl only, never one from PATH.
 * "abi-mismatch" means the installed module still names CWindow::getPID() on Hyprland 0.57 or newer, so it must not be loaded.
 */
async function probeCuaHyprlandPlugin({
  env = process.env,
  run = runBounded,
  exists = fs.existsSync,
  readPlugin = () => readBoundedFile(PLUGIN_MODULE),
} = {}) {
  if (!isHyprlandSession(env) || !exists(HYPRCTL)) return "inactive";
  const locale = commandLocale(env);
  const result = await run(HYPRCTL, ["-j", "cua:status"], { env: locale });
  if (result.exitCode === 0 && parseCuaPluginStatus(result.stdout) === "active") return "active";
  let bytes = null;
  try {
    bytes = await readPlugin();
  } catch {
    bytes = null;
  }
  if (!pluginReferencesWindowGetPid(bytes)) return "inactive";
  const version = await run(HYPRCTL, ["-j", "version"], { env: locale });
  if (version.exitCode !== 0) return "inactive";
  return pluginLoadCrashesHyprland(parseHyprlandVersion(version.stdout), bytes) ? "abi-mismatch" : "inactive";
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether pacman's database says the cua-driver-bin package owns `file`. Returns that package version, or null.
 * pacman prints `/usr/bin/cua-driver is owned by cua-driver-bin 0.41.3-1`.
 */
async function systemDriverPackageVersion(file = SYSTEM_DRIVER, { run = runBounded, exists = fs.existsSync } = {}) {
  if (typeof file !== "string" || !file.startsWith("/") || !exists(PACMAN) || !exists(file)) return null;
  const result = await run(PACMAN, ["-Qo", file], {
    env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
  });
  if (result.exitCode !== 0) return null;
  const owned = new RegExp(`^${escapeRegExp(file)} is owned by ${SYSTEM_DRIVER_PACKAGE} (\\S+)$`);
  return owned.exec(String(result.stdout).trim())?.[1] ?? null;
}

module.exports = {
  HYPRCTL,
  OMARCHY_GUIDE_URL,
  PACMAN,
  PLUGIN_ABI_MESSAGE,
  PLUGIN_MODULE,
  PLUGIN_REQUIRED_MESSAGE,
  SYSTEM_DRIVER,
  SYSTEM_DRIVER_PACKAGE,
  desktopNames,
  hyprlandDropsWindowGetPid,
  isHyprlandSession,
  parseCuaPluginStatus,
  parseHyprlandVersion,
  pluginLoadCrashesHyprland,
  pluginReferencesWindowGetPid,
  probeCuaHyprlandPlugin,
  readBoundedFile,
  runBounded,
  systemDriverPackageVersion,
};
