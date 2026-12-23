import fs from "node:fs";
import nativeText from "./native-text.cjs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

/** How many times in a row, without a byte more between, a download that was cut is asked to go on, and how long after
 * each cut. */
export const DOWNLOAD_RESUME_TRIES = 20;
const DOWNLOAD_RESUME_WAIT_MS = 5_000;

/** `reveal`s a download once it is whole. One cut on the way (a full backup is many GB and takes hours on a slow line) goes
 * on from where it stopped, when its server can send the rest; left alone it would stay half a file for good. */
export function revealDownloadWhenDone(item, reveal, { waitMs = DOWNLOAD_RESUME_WAIT_MS, later = setTimeout, progress = () => {} } = {}) {
  let left = DOWNLOAD_RESUME_TRIES, at = -1, waiting = false;
  /** `progress`: how much of it has come (0 to 1) while it comes, and -1 once it has ended. */
  const said = (part) => { try { progress(part); } catch {} };
  item.on("updated", (_event, state) => {
    const received = item.getReceivedBytes?.() ?? 0, total = item.getTotalBytes?.() ?? 0;
    if (state === "progressing" && total > 0) said(Math.min(1, received / total));
    if (state !== "interrupted" || waiting || !item.canResume?.()) return;
    if (received > at) { at = received; left = DOWNLOAD_RESUME_TRIES; }
    if (left-- <= 0) return;
    waiting = true;
    later(() => {
      waiting = false;
      try { if (item.getState?.() === "interrupted" && item.canResume()) item.resume(); } catch {}
    }, waitMs);
  });
  item.once("done", (_event, state) => {
    said(-1);
    if (state === "completed") reveal(item.getSavePath());
  });
}

function normalizeSourcePath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("A file path is required");
  }

  if (/^file:\/\//i.test(rawPath)) {
    try {
      return fileURLToPath(rawPath);
    } catch {
      throw new Error("That file path is invalid");
    }
  }

  if (!path.isAbsolute(rawPath)) throw new Error("That file path is invalid");
  return rawPath;
}

async function canonicalPath(target, fsp, message) {
  try {
    return await fsp.realpath(target);
  } catch {
    throw new Error(message);
  }
}

function assertInside(root, target) {
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error("Only files created by your bots can be saved");
  }
}

function assertRegularFile(stats) {
  if (!stats.isFile()) throw new Error("That path is not a file");
}

function isSameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

// Paths come from model-rendered markdown, so they are untrusted.
async function resolveSource(rawPath, { home, fsp, platform }) {
  const target = normalizeSourcePath(rawPath);
  const root = await canonicalPath(
    path.join(home, ".openmausbot"),
    fsp,
    "Only files created by your bots can be saved",
  );
  const filePath = await canonicalPath(target, fsp, "That file no longer exists");
  assertInside(root, filePath);

  const stats = await fsp.stat(filePath, { bigint: true });
  assertRegularFile(stats);
  if (platform === "win32") {
    const pathAfterStat = await canonicalPath(filePath, fsp, "That file no longer exists");
    assertInside(root, pathAfterStat);
  }
  return { filePath, stats };
}

export async function resolveSavablePath(rawPath, { home, fsp = fs.promises, platform = process.platform } = {}) {
  return (await resolveSource(rawPath, { home, fsp, platform })).filePath;
}

async function openSavableFile(rawPath, { home, fsp, platform }) {
  const source = await resolveSource(rawPath, { home, fsp, platform });
  const noFollow = platform === "win32" ? 0 : fs.constants.O_NOFOLLOW ?? 0;
  const handle = await fsp.open(source.filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const openedStats = await handle.stat({ bigint: true });
    assertRegularFile(openedStats);
    if (platform === "win32" && !isSameFile(source.stats, openedStats)) {
      throw new Error("That file changed while it was being opened");
    }
    return { handle, filePath: source.filePath, stats: openedStats };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function withSavableFile(
  rawPath,
  { home, fsp = fs.promises, platform = process.platform } = {},
  operation,
) {
  const { handle, filePath, stats } = await openSavableFile(rawPath, { home, fsp, platform });
  try {
    return await operation({
      filePath,
      defaultName: path.basename(filePath),
      copyTo: async (destination) => {
        // Saving onto the source itself, or a hard link or link to it, would truncate it before it is read.
        // It is already saved there, so there is nothing to copy. Open the destination without truncating it
        // and judge the opened file, so a destination swapped for a link to the source after a path check
        // cannot slip past: only a different file is truncated, and only once it is open.
        let out;
        try {
          out = await fsp.open(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT);
        } catch (error) {
          // A read-only source saved onto itself cannot be opened for writing, but there is nothing to write.
          if (error?.code === "EACCES" || error?.code === "EPERM") {
            const destinationStats = await fsp.stat(destination, { bigint: true }).catch(() => null);
            if (destinationStats && isSameFile(stats, destinationStats)) return;
          }
          throw error;
        }
        // Once the write stream exists it owns the handle and closes it, even when the copy fails;
        // closing it again here would throw, and pipeline waits for that close to finish.
        let writing = false;
        try {
          if (isSameFile(stats, await out.stat({ bigint: true }))) return;
          await out.truncate(0);
          const destinationStream = out.createWriteStream({ start: 0 });
          writing = true;
          await pipeline(
            handle.createReadStream({ autoClose: false, start: 0 }),
            destinationStream,
          );
        } finally {
          if (!writing) await out.close();
        }
      },
    });
  } finally {
    await handle.close();
  }
}

// Untrusted path: nothing here opens, reads or runs it. Network shares are refused, since merely looking one up can hand
// this computer's sign-in to whoever runs that server.
function localTarget(rawPath, pathApi) {
  const local = (value) => !/^[\\/]{2}/.test(value) && pathApi.isAbsolute(value);
  if (typeof rawPath !== "string" || rawPath.includes("\0") || /^[a-z][a-z\d+.-]+:/i.test(rawPath) || !local(rawPath)) {
    return null;
  }
  const target = pathApi.normalize(rawPath);
  return local(target) ? target : null;
}

export async function revealInFolder(rawPath, { reveal, fsp = fs.promises, pathApi = path }) {
  const target = localTarget(rawPath, pathApi);
  if (!target) return "invalid";
  let stats;
  try {
    stats = await fsp.stat(target);
  } catch {
    return "missing";
  }
  if (!stats.isFile() && !stats.isDirectory()) return "invalid";
  reveal(target);
  return "shown";
}

/** The only kinds of file a chat link may open in their default app: documents, pictures and media. Never a program,
 * script, shortcut (.lnk, .url), installer, web page, SVG, Office file that can hold macros (.docm, and the older
 * .doc, .xls, .ppt) or a Windows file stream (a:b). */
export const OPENABLE_FILE = /^[^:]*\.(?:pdf|txt|md|csv|tsv|log|rtf|docx|xlsx|pptx|odt|ods|odp|pages|numbers|key|png|jpe?g|gif|webp|bmp|heic|avif|tiff?|mp3|m4a|aac|wav|ogg|flac|mp4|mov|m4v|webm)$/i;

// shell.openPath runs whatever it is given, so a file reaches it only when it is a plain local file of an openable kind,
// judged by its real path, so a link named report.pdf that points at a program opens nothing.
// As in openFolder, an open still pending after openMs counts as done: xdg-open can keep running after the app shows the file.
export async function openFileInApp(rawPath, { open, fsp = fs.promises, pathApi = path, checkMs = 3_000, openMs = 10_000 }) {
  const target = localTarget(rawPath, pathApi);
  if (!target) return "invalid";
  if (!OPENABLE_FILE.test(pathApi.basename(target))) return "blocked";
  const checked = await settleWithin(plainFile(target, fsp, pathApi), checkMs, { problem: "failed" });
  if (checked.problem) return checked.problem;
  let error = "";
  try { error = await settleWithin(Promise.resolve(open(checked.real)), openMs, ""); } catch (failure) { error = failure?.message ?? String(failure); }
  return error ? "failed" : "opened";
}

async function plainFile(target, fsp, pathApi) {
  let real;
  let stats;
  try {
    real = await fsp.realpath(target);
    if (/^[\\/]{2}/.test(real)) return { problem: "invalid" };
    stats = await fsp.stat(real);
  } catch {
    return { problem: "missing" };
  }
  if (!stats.isFile()) return { problem: "invalid" };
  return OPENABLE_FILE.test(pathApi.basename(real)) ? { real } : { problem: "blocked" };
}

// shell.openPath runs whatever it is given, so only a plain folder may reach it: never a file, a Mac app bundle
// (Name.app, or a folder with Contents/Info.plist), a network share, or a link to any of them.
// A dead network mount can leave these checks pending: past checkMs the link falls back, and a late answer opens nothing.
// xdg-open can stay running after the file manager shows the folder, so an open still pending after openMs counts as done.
export async function openFolder(rawPath, { open, fsp = fs.promises, pathApi = path, checkMs = 3_000, openMs = 10_000 }) {
  const target = localTarget(rawPath, pathApi);
  if (!target) return "invalid";
  const checked = await settleWithin(plainFolder(target, fsp, pathApi), checkMs, { problem: "not-folder" });
  if (checked.problem) return checked.problem;
  let error = "";
  try { error = await settleWithin(Promise.resolve(open(checked.real)), openMs, ""); } catch (failure) { error = failure?.message ?? String(failure); }
  return error ? "failed" : "opened";
}

async function settleWithin(promise, ms, fallback) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); })]).finally(() => clearTimeout(timer));
}

const absent = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";

async function plainFolder(target, fsp, pathApi) {
  let real;
  let stats;
  try {
    real = await fsp.realpath(target);
    if (/^[\\/]{2}/.test(real)) return { problem: "not-folder" };
    stats = await fsp.stat(real);
  } catch {
    return { problem: "missing" };
  }
  if (!stats.isDirectory() || /.\.[^.]+$/.test(pathApi.basename(real))) return { problem: "not-folder" };
  const bundle = await fsp.stat(pathApi.join(real, "Contents", "Info.plist")).then(() => true, (error) => !absent(error));
  return bundle ? { problem: "not-folder" } : { real };
}

/** This app's own logs folder in Explorer or Finder, made first if nothing has been logged yet. The folder is main's
 * own (app.getPath("logs")), never one a page names; `open` is shell.openPath, which answers "" or why it failed. */
export async function openLogsFolder(folder, { open, fsp = fs.promises }) {
  try { await fsp.mkdir(folder, { recursive: true }); } catch {}
  let error = "";
  try { error = await open(folder); } catch (failure) { error = failure?.message ?? String(failure); }
  return { folder, opened: !error, ...(error ? { error: String(error).slice(0, 300) } : {}) };
}

export const OPEN_HTML_MAX_BYTES = 2 * 1024 * 1024;

/** A file name safe to write in our own folder: no folders, control or reserved characters, no Windows device name
 * (CON, NUL, COM1…, which would open the device, not a file), and a .html/.htm end. */
export function htmlCopyName(name) {
  const kept = [...String(name ?? "").split(/[\\/]/).pop()].filter((ch) => ch > "\u001f" && ch !== "\u007f" && !'<>:"|?*'.includes(ch));
  const base = kept.join("").replace(/^[.\s]+|[.\s]+$/g, "");
  const stem = (base.replace(/\.html?$/i, "") || "page").slice(0, 80);
  return `${/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem) ? "_" : ""}${stem}${/\.htm$/i.test(base) ? ".htm" : ".html"}`;
}

/** Opens HTML the page already showed in the default browser: a fresh copy in our own temp folder, never a path a page
 * names. `open` is shell.openPath, which answers "" or why it failed. Copies older than a day are cleared first. */
export async function openHtmlCopy(source, name, { dir, open, fsp = fs.promises, now = Date.now(), t = nativeText.englishText.t }) {
  if (typeof source !== "string") throw new Error(t("native.html.nothingToOpen"));
  if (Buffer.byteLength(source, "utf8") > OPEN_HTML_MAX_BYTES) throw new Error(t("native.html.tooLarge"));
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !entry.name.startsWith("p-")) continue;
    const old = path.join(dir, entry.name);
    const stat = await fsp.stat(old).catch(() => null);
    if (stat && now - stat.mtimeMs > 24 * 60 * 60 * 1000) await fsp.rm(old, { recursive: true, force: true }).catch(() => undefined);
  }
  const file = path.join(await fsp.mkdtemp(path.join(dir, "p-")), htmlCopyName(name));
  // The byte order mark tells every browser (Safari reads a bare file: page as Latin-1) that the copy is UTF-8.
  await fsp.writeFile(file, `\ufeff${source}`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  const error = await open(file);
  if (error) throw new Error(String(error).slice(0, 300));
  return true;
}

export async function defaultSaveName(dir, sourcePath, { fsp = fs.promises } = {}) {
  const ext = path.extname(sourcePath);
  const stem = path.basename(sourcePath, ext);
  for (let n = 1; n < 1000; n += 1) {
    const candidate = path.join(dir, n === 1 ? `${stem}${ext}` : `${stem} (${n})${ext}`);
    try {
      await fsp.access(candidate);
    } catch {
      return candidate;
    }
  }
  return path.join(dir, `${stem}${ext}`);
}

export function collisionFreeDownloadPath(dir, sourcePath, { existsSync = fs.existsSync } = {}) {
  const fileName = path.basename(sourcePath);
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);
  for (let n = 0; ; n += 1) {
    const candidate = path.join(dir, n === 0 ? fileName : `${stem} (${n})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
}
