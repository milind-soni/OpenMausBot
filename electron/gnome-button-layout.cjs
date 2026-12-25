const { execFile, execFileSync } = require("node:child_process");
const fs = require("node:fs");

const SUPPORTED_BUTTONS = new Set(["minimize", "maximize", "close"]);
const DEFAULT_BUTTON_LAYOUT = Object.freeze({
  left: Object.freeze([]),
  right: Object.freeze(["minimize", "maximize", "close"]),
});
const COMMAND_TIMEOUT_MS = 1_000;
const SYSTEM_GSETTINGS_BIN = "/usr/bin/gsettings";
const PORTAL_DEST = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const PORTAL_READ_ALL = "org.freedesktop.portal.Settings.ReadAll";
const WM_PREFERENCES_NS = "org.gnome.desktop.wm.preferences";
const INTERFACE_NS = "org.gnome.desktop.interface";

/** Detects a supported Linux CSD desktop (`"gnome"` today; `null` for unsupported desktops). */
function detectLinuxDesktop(env = process.env) {
  const values = [env?.XDG_CURRENT_DESKTOP, env?.XDG_SESSION_DESKTOP, env?.DESKTOP_SESSION];
  if (values.some((value) => String(value ?? "").toLowerCase().includes("gnome"))) return "gnome";
  return null;
}

function isGnomeDesktop(env = process.env) {
  return detectLinuxDesktop(env) === "gnome";
}

function unquoteGVariantString(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && ((trimmed[0] === "'" && trimmed.endsWith("'")) || (trimmed[0] === '"' && trimmed.endsWith('"')))) {
    const quote = trimmed[0];
    return trimmed
      .slice(1, -1)
      .replace(new RegExp(`\\\\${quote}`, "g"), quote)
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function parseSide(segment, seen) {
  const buttons = [];
  for (const token of segment.split(",")) {
    const name = token.trim().toLowerCase();
    if (!SUPPORTED_BUTTONS.has(name) || seen.has(name)) continue;
    seen.add(name);
    buttons.push(name);
  }
  return buttons;
}

/** Parses GNOME `org.gnome.desktop.wm.preferences button-layout` (e.g. `'appmenu:close'`, `':minimize,maximize,close'`, `'close,minimize,maximize:'`). */
function parseGnomeButtonLayout(raw) {
  if (typeof raw !== "string") return DEFAULT_BUTTON_LAYOUT;
  const value = unquoteGVariantString(raw).trim();
  const colon = value.indexOf(":");
  if (colon < 0) return DEFAULT_BUTTON_LAYOUT;
  const seen = new Set();
  const left = parseSide(value.slice(0, colon), seen);
  const right = parseSide(value.slice(colon + 1), seen);
  if (left.length === 0 && right.length === 0) return DEFAULT_BUTTON_LAYOUT;
  return Object.freeze({ left: Object.freeze(left), right: Object.freeze(right) });
}

function normalizeButtonLayout(layout) {
  if (typeof layout === "string") return parseGnomeButtonLayout(layout);
  if (!layout || typeof layout !== "object") return DEFAULT_BUTTON_LAYOUT;
  const seen = new Set();
  const pick = (list) => (Array.isArray(list) ? list.filter((item) => typeof item === "string").flatMap((item) => {
    const name = item.trim().toLowerCase();
    if (!SUPPORTED_BUTTONS.has(name) || seen.has(name)) return [];
    seen.add(name);
    return [name];
  }) : []);
  const left = pick(layout.left);
  const right = pick(layout.right);
  if (left.length === 0 && right.length === 0) return DEFAULT_BUTTON_LAYOUT;
  return Object.freeze({ left: Object.freeze(left), right: Object.freeze(right) });
}

function extractBraceBlock(text, openIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  return null;
}

function findNamespaceBlock(raw, namespace) {
  const escapedNs = namespace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`['"]${escapedNs}['"]\\s*:\\s*\\{`).exec(raw);
  if (!match) return null;
  const braceIndex = match.index + match[0].length - 1;
  return extractBraceBlock(raw, braceIndex);
}

function extractVariantString(block, key) {
  if (!block) return null;
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`['"]${escapedKey}['"]\\s*:\\s*<((?:'(?:\\\\.|[^'\\\\])*'|"(?:\\\\.|[^"\\\\])*"))>`).exec(block);
  if (!match) return null;
  return unquoteGVariantString(match[1]);
}

/** Parses `gdbus call ... org.freedesktop.portal.Settings.ReadAll` GVariant text output. */
function parsePortalSettings(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { buttonLayout: null, iconTheme: null };
  }
  const wmBlock = findNamespaceBlock(raw, WM_PREFERENCES_NS);
  const ifaceBlock = findNamespaceBlock(raw, INTERFACE_NS);
  const buttonLayout = extractVariantString(wmBlock, "button-layout");
  const iconThemeRaw = extractVariantString(ifaceBlock, "icon-theme");
  const iconTheme = iconThemeRaw && iconThemeRaw.trim() ? iconThemeRaw.trim() : null;
  return { buttonLayout, iconTheme };
}

function resolveGsettingsBin(fsModule = fs) {
  // Prefer the system binary so PATH-shadowed builds (e.g. Homebrew without dconf) do not return stale schema defaults.
  try {
    if (fsModule.existsSync(SYSTEM_GSETTINGS_BIN)) return SYSTEM_GSETTINGS_BIN;
  } catch {}
  return "gsettings";
}

async function resolveGsettingsBinAsync(fsPromises = fs.promises) {
  try {
    await fsPromises.access(SYSTEM_GSETTINGS_BIN);
    return SYSTEM_GSETTINGS_BIN;
  } catch {}
  return "gsettings";
}

function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function portalReadAllArgs() {
  return [
    "call",
    "--session",
    "--dest",
    PORTAL_DEST,
    "--object-path",
    PORTAL_PATH,
    "--method",
    PORTAL_READ_ALL,
    `['${WM_PREFERENCES_NS}','${INTERFACE_NS}']`,
  ];
}

function execPortalReadAll(env) {
  return execFileSync("gdbus", portalReadAllArgs(), {
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
    env,
  });
}

function execPortalReadAllAsync(env) {
  return execFileAsync("gdbus", portalReadAllArgs(), {
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    env,
  });
}

function execGsettingsKey(schema, key, env, fsModule = fs) {
  return execFileSync(resolveGsettingsBin(fsModule), ["get", schema, key], {
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
    env,
  });
}

async function execGsettingsKeyAsync(schema, key, env, fsPromises = fs.promises) {
  const bin = await resolveGsettingsBinAsync(fsPromises);
  return execFileAsync(bin, ["get", schema, key], {
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    env,
  });
}

/** Reads GNOME button-layout and icon-theme via XDG Desktop Portal first, falling back to `/usr/bin/gsettings`. */
function readGnomeDesktopSettings({
  platform = process.platform,
  env = process.env,
  execPortal = execPortalReadAll,
  execGsettings = execGsettingsKey,
  fsModule = fs,
} = {}) {
  if (platform !== "linux" || !isGnomeDesktop(env)) {
    return { buttonLayout: DEFAULT_BUTTON_LAYOUT, iconTheme: null };
  }
  let rawLayout = null;
  let iconTheme = null;
  try {
    const parsed = parsePortalSettings(execPortal(env));
    if (parsed.buttonLayout != null) rawLayout = parsed.buttonLayout;
    if (parsed.iconTheme) iconTheme = parsed.iconTheme;
  } catch {}

  if (rawLayout == null) {
    try {
      rawLayout = execGsettings(WM_PREFERENCES_NS, "button-layout", env, fsModule);
    } catch {}
  }
  if (!iconTheme) {
    try {
      const value = unquoteGVariantString(execGsettings(INTERFACE_NS, "icon-theme", env, fsModule)).trim();
      if (value) iconTheme = value;
    } catch {}
  }

  return {
    buttonLayout: rawLayout != null ? parseGnomeButtonLayout(rawLayout) : DEFAULT_BUTTON_LAYOUT,
    iconTheme,
  };
}

/** Async version of `readGnomeDesktopSettings` using `execFile` and `fs.promises` so main-process focus never blocks. */
async function readGnomeDesktopSettingsAsync({
  platform = process.platform,
  env = process.env,
  execPortal = execPortalReadAllAsync,
  execGsettings = execGsettingsKeyAsync,
  fsPromises = fs.promises,
} = {}) {
  if (platform !== "linux" || !isGnomeDesktop(env)) {
    return { buttonLayout: DEFAULT_BUTTON_LAYOUT, iconTheme: null };
  }
  let rawLayout = null;
  let iconTheme = null;
  try {
    const parsed = parsePortalSettings(await execPortal(env));
    if (parsed.buttonLayout != null) rawLayout = parsed.buttonLayout;
    if (parsed.iconTheme) iconTheme = parsed.iconTheme;
  } catch {}

  if (rawLayout == null) {
    try {
      rawLayout = await execGsettings(WM_PREFERENCES_NS, "button-layout", env, fsPromises);
    } catch {}
  }
  if (!iconTheme) {
    try {
      const value = unquoteGVariantString(await execGsettings(INTERFACE_NS, "icon-theme", env, fsPromises)).trim();
      if (value) iconTheme = value;
    } catch {}
  }

  return {
    buttonLayout: rawLayout != null ? parseGnomeButtonLayout(rawLayout) : DEFAULT_BUTTON_LAYOUT,
    iconTheme,
  };
}

/** Reads GNOME's window button layout on Linux; falls back to right-aligned minimize/maximize/close on non-GNOME or errors. */
function readGnomeButtonLayout({ platform = process.platform, env = process.env, exec, execPortal, execGsettings, fsModule = fs } = {}) {
  if (platform !== "linux" || !isGnomeDesktop(env)) return DEFAULT_BUTTON_LAYOUT;
  if (typeof exec === "function") {
    try {
      return parseGnomeButtonLayout(exec(env));
    } catch {
      return DEFAULT_BUTTON_LAYOUT;
    }
  }
  return readGnomeDesktopSettings({ platform, env, execPortal, execGsettings, fsModule }).buttonLayout;
}

module.exports = {
  DEFAULT_BUTTON_LAYOUT,
  INTERFACE_NS,
  PORTAL_DEST,
  PORTAL_PATH,
  PORTAL_READ_ALL,
  SYSTEM_GSETTINGS_BIN,
  WM_PREFERENCES_NS,
  detectLinuxDesktop,
  isGnomeDesktop,
  normalizeButtonLayout,
  parseGnomeButtonLayout,
  parsePortalSettings,
  readGnomeButtonLayout,
  readGnomeDesktopSettings,
  readGnomeDesktopSettingsAsync,
  resolveGsettingsBin,
  resolveGsettingsBinAsync,
  unquoteGVariantString,
};
