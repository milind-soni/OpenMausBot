const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_INDEX_THEME_BYTES = 256 * 1024;
const MAX_SVG_BYTES = 64 * 1024;
const MAX_DATA_URI_LENGTH = 96 * 1024;
const SVG_DATA_URI_RE = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/;
const UNSAFE_SVG_RE = /<script\b|<!entity\b|<foreignobject\b|javascript:|\son[a-z]+\s*=/i;

const ICON_FILE_NAMES = Object.freeze({
  minimize: "window-minimize-symbolic.svg",
  maximize: "window-maximize-symbolic.svg",
  restore: "window-restore-symbolic.svg",
  close: "window-close-symbolic.svg",
});

const PREFERRED_SYMBOLIC_SUBDIRS = Object.freeze([
  "symbolic/ui",
  "symbolic/actions",
  "ui/symbolic",
  "actions/symbolic",
  "scalable/ui",
  "scalable/actions",
  "16x16/ui",
  "16x16/actions",
  "actions/16",
  "ui/16",
]);

const FALLBACK_SVGS = Object.freeze({
  minimize: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="#2e3436" d="M4 10h8v2H4z"/></svg>',
  maximize: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="#2e3436" d="M4 4v8h8V4zm2 2h4v4H6z"/></svg>',
  restore: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="#2e3436" d="M5 3v2H3v8h8v-2h2V3zm2 2h4v4H7zm-2 2v4h4V7z"/></svg>',
  close: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="#2e3436" d="M4 4h1.031c.254.012.512.129.688.313L8 6.594l2.313-2.281c.265-.231.445-.305.687-.313h1v1c0 .285-.035.551-.25.75L9.469 8.031l2.25 2.25c.187.188.281.453.281.719v1h-1c-.266 0-.531-.094-.719-.281L8 9.438l-2.281 2.281C5.531 11.906 5.266 12 5 12H4v-1c0-.266.094-.531.281-.719l2.281-2.25L4.281 5.75C4.07 5.555 3.977 5.281 4 5z"/></svg>',
});

function validateSymbolicSvg(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_SVG_BYTES) return null;
  if (!/<svg[\s>]/i.test(trimmed) || !/<\/svg>/i.test(trimmed)) return null;
  if (UNSAFE_SVG_RE.test(trimmed)) return null;
  return trimmed;
}

function svgToDataUri(raw) {
  const valid = validateSymbolicSvg(raw);
  if (!valid) return null;
  const uri = `data:image/svg+xml;base64,${Buffer.from(valid, "utf8").toString("base64")}`;
  return uri.length <= MAX_DATA_URI_LENGTH ? uri : null;
}

function isSafeSvgDataUri(uri) {
  return typeof uri === "string" && uri.length <= MAX_DATA_URI_LENGTH && SVG_DATA_URI_RE.test(uri);
}

const FALLBACK_WINDOW_ICONS = Object.freeze({
  minimize: svgToDataUri(FALLBACK_SVGS.minimize),
  maximize: svgToDataUri(FALLBACK_SVGS.maximize),
  restore: svgToDataUri(FALLBACK_SVGS.restore),
  close: svgToDataUri(FALLBACK_SVGS.close),
});

function normalizeWindowControlsIcons(icons) {
  return Object.freeze({
    minimize: isSafeSvgDataUri(icons?.minimize) ? icons.minimize : FALLBACK_WINDOW_ICONS.minimize,
    maximize: isSafeSvgDataUri(icons?.maximize) ? icons.maximize : FALLBACK_WINDOW_ICONS.maximize,
    restore: isSafeSvgDataUri(icons?.restore) ? icons.restore : FALLBACK_WINDOW_ICONS.restore,
    close: isSafeSvgDataUri(icons?.close) ? icons.close : FALLBACK_WINDOW_ICONS.close,
  });
}

function isSafeThemeName(name) {
  return typeof name === "string" && name.length > 0 && !name.includes("/") && !name.includes("\\") && name !== "." && name !== "..";
}

function isSafeRelativeSubdir(subdir) {
  if (typeof subdir !== "string" || !subdir || subdir.startsWith("/") || subdir.includes("\\")) return false;
  return !subdir.split("/").some((part) => part === "" || part === "." || part === "..");
}

function iconSearchDirs({ env = process.env, homeDir = os.homedir() } = {}) {
  const dirs = [];
  const add = (dir) => {
    if (!dir) return;
    const normalized = path.resolve(dir);
    if (!dirs.includes(normalized)) dirs.push(normalized);
  };
  const xdgDataHome = String(env?.XDG_DATA_HOME ?? "").trim();
  if (xdgDataHome && path.isAbsolute(xdgDataHome)) {
    add(path.join(xdgDataHome, "icons"));
  } else if (homeDir) {
    add(path.join(homeDir, ".local", "share", "icons"));
  }
  if (homeDir) {
    add(path.join(homeDir, ".icons"));
  }
  const xdgDirs = String(env?.XDG_DATA_DIRS ?? "").trim() || "/usr/local/share:/usr/share";
  for (const entry of xdgDirs.split(":")) {
    const trimmed = entry.trim();
    if (trimmed) add(path.join(trimmed, "icons"));
  }
  add("/usr/share/icons");
  return dirs;
}

function parseIndexTheme(content) {
  const inherits = [];
  const directories = [];
  if (typeof content !== "string") return { inherits, directories };
  let inIconTheme = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inIconTheme = line === "[Icon Theme]";
      continue;
    }
    if (!inIconTheme) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "Inherits") {
      for (const item of value.split(",")) {
        const name = item.trim();
        if (isSafeThemeName(name) && !inherits.includes(name)) inherits.push(name);
      }
    } else if (key === "Directories") {
      for (const item of value.split(",")) {
        const dir = item.trim().replace(/^\/+|\/+$/g, "");
        if (isSafeRelativeSubdir(dir) && !directories.includes(dir)) directories.push(dir);
      }
    }
  }
  return { inherits, directories };
}

function isPathWithinAnyRoot(targetPath, roots) {
  const normalizedTarget = path.resolve(targetPath);
  for (const root of roots) {
    if (!root) continue;
    const normalizedRoot = path.resolve(root);
    if (normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

function resolveAllowedRootsSync(searchDirs, themeRoot, fsModule) {
  const roots = new Set();
  for (const dir of [...searchDirs, themeRoot]) {
    if (!dir) continue;
    roots.add(path.resolve(dir));
    try {
      if (typeof fsModule.realpathSync === "function") roots.add(fsModule.realpathSync(dir));
    } catch {}
  }
  return [...roots];
}

async function resolveAllowedRootsAsync(searchDirs, themeRoot, fsPromises) {
  const roots = new Set();
  for (const dir of [...searchDirs, themeRoot]) {
    if (!dir) continue;
    roots.add(path.resolve(dir));
    try {
      if (typeof fsPromises.realpath === "function") roots.add(await fsPromises.realpath(dir));
    } catch {}
  }
  return [...roots];
}

/** Validates file type (regular file), byte size cap, and symlink target confinement before reading. */
function readSafeTextFileSync(filePath, maxBytes, allowedRoots, fsModule = fs) {
  try {
    const lstat = fsModule.lstatSync(filePath);
    let readPath = filePath;
    if (lstat.isSymbolicLink()) {
      readPath = fsModule.realpathSync(filePath);
      if (!isPathWithinAnyRoot(readPath, allowedRoots)) return null;
      const targetStat = fsModule.statSync(readPath);
      if (!targetStat.isFile() || targetStat.size < 0 || targetStat.size > maxBytes) return null;
    } else if (!lstat.isFile() || lstat.size < 0 || lstat.size > maxBytes) {
      return null;
    }
    const raw = fsModule.readFileSync(readPath, "utf8");
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > maxBytes) return null;
    return raw;
  } catch {
    return null;
  }
}

async function readSafeTextFileAsync(filePath, maxBytes, allowedRoots, fsPromises = fs.promises) {
  try {
    const lstat = await fsPromises.lstat(filePath);
    let readPath = filePath;
    if (lstat.isSymbolicLink()) {
      readPath = await fsPromises.realpath(filePath);
      if (!isPathWithinAnyRoot(readPath, allowedRoots)) return null;
      const targetStat = await fsPromises.stat(readPath);
      if (!targetStat.isFile() || targetStat.size < 0 || targetStat.size > maxBytes) return null;
    } else if (!lstat.isFile() || lstat.size < 0 || lstat.size > maxBytes) {
      return null;
    }
    const raw = await fsPromises.readFile(readPath, "utf8");
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > maxBytes) return null;
    return raw;
  } catch {
    return null;
  }
}

function resolveThemeChain(iconTheme, searchDirs, fsModule = fs) {
  const chain = [];
  const visited = new Set();
  const directoriesByTheme = new Map();

  // Freedesktop Icon Theme Specification: depth-first traversal of Inherits, with cycle protection.
  const visit = (theme) => {
    if (!isSafeThemeName(theme) || visited.has(theme)) return;
    visited.add(theme);
    chain.push(theme);
    const themeDirs = [];
    const parents = [];
    for (const baseDir of searchDirs) {
      const themeRoot = path.join(baseDir, theme);
      const indexFile = path.join(themeRoot, "index.theme");
      const allowedRoots = resolveAllowedRootsSync(searchDirs, themeRoot, fsModule);
      const raw = readSafeTextFileSync(indexFile, MAX_INDEX_THEME_BYTES, allowedRoots, fsModule);
      if (raw == null) continue;
      const parsed = parseIndexTheme(raw);
      for (const parent of parsed.inherits) {
        if (!parents.includes(parent)) parents.push(parent);
      }
      for (const dir of parsed.directories) {
        if (!themeDirs.includes(dir)) themeDirs.push(dir);
      }
    }
    directoriesByTheme.set(theme, themeDirs);
    for (const parent of parents) visit(parent);
  };

  if (iconTheme) visit(iconTheme);
  visit("Adwaita");
  visit("hicolor");

  return { chain, directoriesByTheme };
}

async function resolveThemeChainAsync(iconTheme, searchDirs, fsPromises = fs.promises) {
  const chain = [];
  const visited = new Set();
  const directoriesByTheme = new Map();

  const visit = async (theme) => {
    if (!isSafeThemeName(theme) || visited.has(theme)) return;
    visited.add(theme);
    chain.push(theme);
    const themeDirs = [];
    const parents = [];
    for (const baseDir of searchDirs) {
      const themeRoot = path.join(baseDir, theme);
      const indexFile = path.join(themeRoot, "index.theme");
      const allowedRoots = await resolveAllowedRootsAsync(searchDirs, themeRoot, fsPromises);
      const raw = await readSafeTextFileAsync(indexFile, MAX_INDEX_THEME_BYTES, allowedRoots, fsPromises);
      if (raw == null) continue;
      const parsed = parseIndexTheme(raw);
      for (const parent of parsed.inherits) {
        if (!parents.includes(parent)) parents.push(parent);
      }
      for (const dir of parsed.directories) {
        if (!themeDirs.includes(dir)) themeDirs.push(dir);
      }
    }
    directoriesByTheme.set(theme, themeDirs);
    for (const parent of parents) await visit(parent);
  };

  if (iconTheme) await visit(iconTheme);
  await visit("Adwaita");
  await visit("hicolor");

  return { chain, directoriesByTheme };
}

function candidateSubdirs(themeDirs) {
  const ordered = [];
  const add = (dir) => {
    if (dir && !ordered.includes(dir)) ordered.push(dir);
  };
  for (const dir of PREFERRED_SYMBOLIC_SUBDIRS) add(dir);
  for (const dir of themeDirs) {
    if (/symbolic/i.test(dir)) add(dir);
  }
  for (const dir of themeDirs) {
    if (/scalable/i.test(dir) && /(?:^|\/)(?:ui|actions)(?:\/|$)/i.test(dir)) add(dir);
  }
  for (const dir of themeDirs) {
    if (/(?:^|\/)16(?:x16)?(?:\/|$)/.test(dir) && /(?:^|\/)(?:ui|actions)(?:\/|$)/i.test(dir)) add(dir);
  }
  return ordered;
}

function findIconDataUri(fileName, chain, directoriesByTheme, searchDirs, fsModule) {
  for (const theme of chain) {
    const subdirs = candidateSubdirs(directoriesByTheme.get(theme) ?? []);
    for (const baseDir of searchDirs) {
      const themeRoot = path.join(baseDir, theme);
      const allowedRoots = resolveAllowedRootsSync(searchDirs, themeRoot, fsModule);
      for (const subdir of subdirs) {
        const candidate = path.join(themeRoot, subdir, fileName);
        const raw = readSafeTextFileSync(candidate, MAX_SVG_BYTES, allowedRoots, fsModule);
        if (raw == null) continue;
        const dataUri = svgToDataUri(raw);
        if (dataUri) return { dataUri, theme, filePath: candidate };
      }
    }
  }
  return null;
}

async function findIconDataUriAsync(fileName, chain, directoriesByTheme, searchDirs, fsPromises) {
  for (const theme of chain) {
    const subdirs = candidateSubdirs(directoriesByTheme.get(theme) ?? []);
    for (const baseDir of searchDirs) {
      const themeRoot = path.join(baseDir, theme);
      const allowedRoots = await resolveAllowedRootsAsync(searchDirs, themeRoot, fsPromises);
      for (const subdir of subdirs) {
        const candidate = path.join(themeRoot, subdir, fileName);
        const raw = await readSafeTextFileAsync(candidate, MAX_SVG_BYTES, allowedRoots, fsPromises);
        if (raw == null) continue;
        const dataUri = svgToDataUri(raw);
        if (dataUri) return { dataUri, theme, filePath: candidate };
      }
    }
  }
  return null;
}

/** Loads real system symbolic SVG window-control icons from the active GNOME icon theme (following `index.theme` Inherits), falling back to built-in Adwaita SVGs. */
function loadGnomeWindowIcons({ iconTheme = null, env = process.env, homeDir = os.homedir(), fsModule = fs } = {}) {
  const searchDirs = iconSearchDirs({ env, homeDir });
  const { chain, directoriesByTheme } = resolveThemeChain(iconTheme, searchDirs, fsModule);
  const icons = {};
  const resolvedThemes = {};
  const resolvedPaths = {};
  for (const [key, fileName] of Object.entries(ICON_FILE_NAMES)) {
    const hit = findIconDataUri(fileName, chain, directoriesByTheme, searchDirs, fsModule);
    icons[key] = hit ? hit.dataUri : FALLBACK_WINDOW_ICONS[key];
    resolvedThemes[key] = hit ? hit.theme : "fallback";
    resolvedPaths[key] = hit ? hit.filePath : null;
  }
  return {
    icons: Object.freeze(icons),
    theme: iconTheme || "Adwaita",
    chain: Object.freeze(chain),
    resolvedThemes: Object.freeze(resolvedThemes),
    resolvedPaths: Object.freeze(resolvedPaths),
  };
}

/** Async version of `loadGnomeWindowIcons` using `fs.promises`. */
async function loadGnomeWindowIconsAsync({ iconTheme = null, env = process.env, homeDir = os.homedir(), fsPromises = fs.promises } = {}) {
  const searchDirs = iconSearchDirs({ env, homeDir });
  const { chain, directoriesByTheme } = await resolveThemeChainAsync(iconTheme, searchDirs, fsPromises);
  const icons = {};
  const resolvedThemes = {};
  const resolvedPaths = {};
  await Promise.all(
    Object.entries(ICON_FILE_NAMES).map(async ([key, fileName]) => {
      const hit = await findIconDataUriAsync(fileName, chain, directoriesByTheme, searchDirs, fsPromises);
      icons[key] = hit ? hit.dataUri : FALLBACK_WINDOW_ICONS[key];
      resolvedThemes[key] = hit ? hit.theme : "fallback";
      resolvedPaths[key] = hit ? hit.filePath : null;
    }),
  );
  return {
    icons: Object.freeze(icons),
    theme: iconTheme || "Adwaita",
    chain: Object.freeze(chain),
    resolvedThemes: Object.freeze(resolvedThemes),
    resolvedPaths: Object.freeze(resolvedPaths),
  };
}

module.exports = {
  FALLBACK_WINDOW_ICONS,
  ICON_FILE_NAMES,
  MAX_INDEX_THEME_BYTES,
  MAX_SVG_BYTES,
  candidateSubdirs,
  iconSearchDirs,
  isSafeSvgDataUri,
  loadGnomeWindowIcons,
  loadGnomeWindowIconsAsync,
  normalizeWindowControlsIcons,
  parseIndexTheme,
  readSafeTextFileAsync,
  readSafeTextFileSync,
  resolveThemeChain,
  resolveThemeChainAsync,
  svgToDataUri,
  validateSymbolicSvg,
};
