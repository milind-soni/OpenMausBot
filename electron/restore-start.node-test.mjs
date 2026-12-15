import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import nativeText from "./native-text.cjs";
import { profileDir } from "./clean-workspace.mjs";
import { createRestoreStarts, pendingRestoreId, restorePlace, restoreTry, restoreWords } from "./restore-start.mjs";

const ID = "11111111-1111-4111-8111-111111111111";
const t = nativeText.englishText.t;

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "omb-restore-start-"));
  mkdirSync(join(dir, ".backups"));
  return dir;
}
const request = (dir, text = JSON.stringify({ id: ID })) => writeFileSync(join(dir, ".backups", "pending-restore.json"), text);
const note = (dir, value) => writeFileSync(join(dir, ".backups", "restore-set-aside.json"), JSON.stringify(value));
/** What the server does at a start that sets the request aside. */
function setAside(dir, value) {
  renameSync(join(dir, ".backups", "pending-restore.json"), join(dir, ".backups", `pending-restore.set-aside-${ID}-1.json`));
  note(dir, value);
}

function harness(dir, { now = () => 1_000 } = {}) {
  const told = [], logged = [], lines = [], ends = [];
  let changes = 0;
  const shownFile = join(dir, "notes-shown.json");
  const starts = createRestoreStarts({ t, app: () => "OpenMausBot", place: () => ({ tile: "local", name: "This computer" }), tell: (text) => told.push(text),
    installing: (line) => lines.push(line), ended: (ready) => ends.push([ready, starts.failureText(dir) !== null]), shownFile: () => shownFile, changed: () => { changes++; }, log: (line) => logged.push(line), now });
  return { starts, told, logged, lines, ends, changes: () => changes, dir };
}

test("a restore waiting in a folder is read from its request, never written", () => {
  const dir = folder();
  try {
    assert.equal(pendingRestoreId(dir), undefined);
    request(dir);
    assert.equal(pendingRestoreId(dir), ID);
    request(dir, "{\"id\":");
    assert.equal(pendingRestoreId(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("which try a start is comes from the server's own count of the starts before it", () => {
  const dir = folder();
  try {
    assert.equal(restoreTry(dir, ID), null);
    writeFileSync(join(dir, ".backups", "restore-attempts.json"), JSON.stringify({ id: ID, starts: 1, limit: 2, startedAt: "x" }));
    assert.deepEqual(restoreTry(dir, ID), { try: 2, limit: 2 });
    assert.equal(restoreTry(dir, "22222222-2222-4222-8222-222222222222"), null, "another restore's count");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a start with no restore waiting installs nothing and shows nothing", () => {
  const dir = folder();
  try {
    const { starts, changes, lines } = harness(dir);
    const start = starts.begin(dir);
    assert.equal(start.installing, false);
    assert.equal(starts.running(), null);
    assert.equal(starts.line(), null);
    assert.equal(starts.join(dir), null);
    starts.end(start, "ready");
    assert.equal(starts.failureText(dir), null);
    assert.equal(changes(), 0);
    assert.deepEqual(lines, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("while a restore installs, the rail and the window say so; a second click is told once and waits for the same start", async () => {
  const dir = folder();
  try {
    request(dir);
    const { starts, told, changes, lines, ends } = harness(dir);
    const start = starts.begin(dir);
    assert.equal(starts.running(), "local");
    assert.deepEqual(lines, ["This can take up to 30 minutes. Keep OpenMausBot open."]);
    assert.equal(starts.line(), lines[0]);
    assert.equal(changes(), 1);
    const first = starts.join(dir), second = starts.join(dir);
    assert.deepEqual(told, ["This computer is restoring a backup. This can take up to 30 minutes. Keep OpenMausBot open."]);
    assert.equal(starts.join(join(dir, "elsewhere")), null);
    starts.end(start, "ready");
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.deepEqual(ends, [[true, false]]);
    assert.equal(starts.running(), null);
    assert.equal(starts.line(), null);
    assert.equal(told.length, 1, "a restore installed says nothing more");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a click for another of this computer's places while one restores is told so once, and does not wait on that start", () => {
  const dir = folder();
  try {
    request(dir);
    const { starts, told } = harness(dir);
    starts.begin(dir);
    assert.equal(starts.join(join(dir, "other")), null);
    assert.equal(starts.join(join(dir, "another")), null);
    assert.deepEqual(told, ["This computer is restoring a backup. This can take up to 30 minutes. Keep OpenMausBot open."]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a start whose recovery the server says needs attention never promises the place opens as it was", async () => {
  const dir = folder();
  try {
    request(dir);
    let clock = 1_000;
    const { starts, logged } = harness(dir, { now: () => clock });
    // An earlier launch's note is not this start's: it says nothing about why this one ended.
    note(dir, { id: ID, at: new Date(500).toISOString(), reason: "attention", starts: 0, error: "Invalid restore recovery journal." });
    const first = starts.begin(dir);
    clock = 2_000;
    starts.end(first, "exited");
    assert.match(starts.failureText(dir), /^This computer didn't open because/);
    const second = starts.begin(dir);
    note(dir, { id: ID, at: new Date(2_500).toISOString(), reason: "attention", starts: 0, error: "Invalid restore recovery journal." });
    starts.end(second, "exited");
    const text = starts.failureText(dir);
    assert.equal(text, "This computer needs attention before it can open. Its original files are kept, and nothing was deleted. Contact support and we'll help you open it.");
    assert.doesNotMatch(text, /opens as it was/);
    assert.match(logged.at(-1), /its recovery stops every start and needs attention; its original files are kept in \.backups/);
    // Nor is it ever said as a restore set aside, once someone has helped and the place opens.
    const { starts: later, told } = harness(dir);
    later.end(later.begin(dir), "ready");
    assert.deepEqual(told, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a start after one that did not finish says so, and how many tries there are before the restore is set aside", () => {
  const dir = folder();
  try {
    request(dir);
    writeFileSync(join(dir, ".backups", "restore-attempts.json"), JSON.stringify({ id: ID, starts: 1, limit: 2, startedAt: "x" }));
    const { starts, lines, logged } = harness(dir);
    starts.begin(dir);
    assert.deepEqual(lines, ["The last try didn't finish, so this is try 2 of 2. This can take up to 30 minutes. Keep OpenMausBot open. After 2 tries that don't finish, This computer opens as it was, and nothing is lost."]);
    assert.match(logged[0], /installs restore .* again, try 2 of 2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a start that ends before it answers says why the place did not open, in one log line, until a start there answers", async () => {
  const dir = folder();
  try {
    request(dir);
    let clock = 1_000;
    const { starts, logged, ends } = harness(dir, { now: () => clock });
    const start = starts.begin(dir);
    const joined = starts.join(dir);
    clock += 1_800_000;
    starts.end(start, "timeout");
    assert.equal(await joined, false);
    assert.deepEqual(ends, [[false, true]], "the window's error page, made as it ends, already has the restore's words");
    assert.equal(starts.failureText(dir), "This computer didn't open because it couldn't finish restoring a backup. Open This computer again and keep OpenMausBot open while it restores. If the restore still can't finish, This computer opens as it was, and nothing is lost.");
    assert.equal(logged.length, 1);
    assert.match(logged[0], new RegExp(`did not open while installing restore ${ID} \\(timeout after 1800s\\)`));
    starts.end(starts.begin(dir), "ready");
    assert.equal(starts.failureText(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a restore the server set aside is said once, with what to do, even when it is the next launch that finds the note", () => {
  const dir = folder();
  try {
    request(dir);
    const first = harness(dir);
    const start = first.starts.begin(dir);
    setAside(dir, { id: ID, at: new Date(5_000).toISOString(), reason: "unfinished", starts: 2 });
    // The app quit before this start answered: the next launch's start finds the note.
    first.starts.end(start, "exited");
    assert.deepEqual(first.told, []);
    const next = harness(dir);
    next.starts.end(next.starts.begin(dir), "ready");
    assert.deepEqual(next.told, ["The backup couldn't be restored on This computer, so This computer opened as it was. Nothing was lost. You can import the backup file again from Settings → Import & export."]);
    assert.match(next.logged.at(-1), /opened as it was; restore .* was not installed \(2 starts did not finish it\)/);
    const later = harness(dir);
    later.starts.end(later.starts.begin(dir), "ready");
    assert.deepEqual(later.told, [], "said once");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a definite failure says the restore's own words, then the same two sentences", () => {
  const dir = folder();
  try {
    request(dir);
    const { starts, told } = harness(dir);
    const start = starts.begin(dir);
    setAside(dir, { id: ID, at: new Date(5_000).toISOString(), reason: "failed", starts: 1, error: "A workspace backup file failed its checksum." });
    starts.end(start, "ready");
    assert.deepEqual(told, ["A workspace backup file failed its checksum. Nothing was lost. You can import the backup file again from Settings → Import & export."]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a start that rolled the restore back and stopped is explained by the next start there that answers", () => {
  const dir = folder();
  try {
    request(dir);
    const { starts, told } = harness(dir);
    const start = starts.begin(dir);
    rmSync(join(dir, ".backups", "pending-restore.json"));
    note(dir, { id: ID, at: new Date(5_000).toISOString(), reason: "failed", starts: 1, error: "The workspace restore failed and the previous workspace was recovered." });
    starts.end(start, "exited");
    const next = starts.begin(dir);
    assert.equal(starts.running(), null, "nothing installs at that start");
    starts.end(next, "ready");
    assert.deepEqual(told, ["The workspace restore failed and the previous workspace was recovered. Nothing was lost. You can import the backup file again from Settings → Import & export."]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a folder names its circle and place by the app's own names", () => {
  const dataDir = "/Users/me/.openmausbot";
  const base = { dataDir, t, saved: [{ id: "env-1", kind: "local", name: "Work", dataDir: "/Users/me/.openmausbot-work" }], profileName: (id) => (id === "studio" ? "Studio" : null) };
  assert.deepEqual(restorePlace({ ...base, dir: dataDir }), { tile: "local", name: "This computer" });
  assert.deepEqual(restorePlace({ ...base, dir: profileDir(dataDir, "studio") }), { tile: "profile:studio", name: "Studio" });
  assert.deepEqual(restorePlace({ ...base, dir: profileDir(dataDir, "default") }), { tile: "profile:default", name: "This computer" });
  assert.deepEqual(restorePlace({ ...base, stayed: "default", dir: profileDir(dataDir, "default") }), { tile: "local", name: "This computer" }, "This computer's own copy in a workspace is This computer's circle");
  assert.deepEqual(restorePlace({ ...base, dir: "/Users/me/.openmausbot-work" }), { tile: "env-1", name: "Work" });
  assert.deepEqual(restorePlace({ ...base, dir: "/elsewhere" }), { tile: null, name: "This computer" });
});

test("Windows folders compare as the same place however they are spelled", { skip: process.platform !== "win32" }, () => {
  const dataDir = "C:\\Users\\me\\.openmausbot";
  assert.equal(restorePlace({ dataDir, t, dir: "C:\\Users\\me\\.openmausbot\\" }).tile, "local");
  assert.equal(restorePlace({ dataDir, t, dir: "c:\\users\\me\\.openmausbot" }).tile, "local");
  assert.equal(restorePlace({ dataDir, t, dir: "c:/Users/me/.openmausbot-profiles/studio" }).tile, "profile:studio");
});

test("every word fills its place and app", () => {
  for (const said of ["restoring", "unfinished", "attention", "waiting", { reason: "unfinished" }, { reason: "failed", error: "No room." }]) {
    const text = restoreWords(t, said, { place: "Studio", app: "OpenMausBot", again: said === "waiting" ? { try: 2, limit: 2 } : null });
    assert.doesNotMatch(text, /\{\w+\}/, JSON.stringify(said));
  }
});

test("main.mjs watches every server start, and says the restore's words where a place does not open", () => {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("async function startServerOn(port, dataDir");
  const body = source.slice(start, source.indexOf("async function startServerPackaged(", start));
  assert.match(body, /const restore = restoreStarts\.begin\(dataDir\);/);
  assert.match(body, /\}\); restoreStarts\.end\(restore, identity\.outcome\);/);
  assert.match(source, /restoreStarts\.failureText\(targetDir\) \?\? nativeT\("native\.dialog\.switchEnv\.body"\)/);
  assert.match(source, /if \(localSwitchInFlight\) \{ const joined = restoreStarts\.join\(targetDir\), asked = placeSwitch\.turn\(\); if \(!joined\) return \{ ok: false, error: "busy" \};/, "a second switch to a folder installing a restore waits for that start");
  assert.match(source, /const openPlace = \(id, stale\) => workspaceMenuAction\(async \(\) => \{ const joined = id === LOCAL_ID \? restoreStarts\.join\(restoreStarts\.computerDir\(\)\) : null;/);
  assert.match(source, /openProfile: \(id, stale = \(\) => false\) => workspaceMenuAction\(async \(\) => \{ const dir = profileDir\(desktopDataDir\(\), id\), joined = restoreStarts\.join\(dir\);/);
  assert.match(source, /restoreStarts\.failureText\(dir\) \?\? nativeT\("native\.places\.profileFailed"\)/);
  assert.match(source, /restoring: restoreStarts\.running\(\)/);
  assert.match(source, /restore: restoreStarts\.failureText\(runningDataDir \?\? desktopDataDir\(\)\)/);
  assert.doesNotMatch(source, /pending-restore/, "the desktop never names the restore's files itself");
  assert.match(source, /computer: \(\) => \(oneHome\.stayed\(\) \? profileDir\(desktopDataDir\(\), oneHome\.stayed\(\)\) : desktopDataDir\(\)\)/);
  // Never running out of sight: kept open mid-restore only where a tray shows the app, a window back during startup where
  // none does, the tray's Open makes one before the app has finished starting, and the quit is checked again once it ends.
  assert.match(source, /stayOpen: \(\) => hiddenStart \|\| alwaysOnHome\.on\(\) \|\| \(restoreStarts\.line\(\) !== null && Boolean\(desktopTray \|\| linuxTray\)\), reopen: \(\) => restoreStarts\.line\(\) !== null && !desktopTray && !linuxTray && Boolean\(createWindow\(\{ deferNavigation: true \}\)\)/);
  assert.match(source, /getWindow: \(\) => startupScreen\?\.window \?\? mainWindow \?\? \(openWindowForLink \? \(openWindowForLink\(\), mainWindow\) : restoreStarts\.line\(\) !== null \? createWindow\(\{ deferNavigation: true \}\) : null\)/);
  assert.match(source, /if \(!ready && page && restorePage\.shows\(page\)\) void page\.loadURL\(bootErrorPage\(\)\)\.catch\(\(\) => \{\}\); allWindowsClosedQuit\.check\(\); \}/);
});
