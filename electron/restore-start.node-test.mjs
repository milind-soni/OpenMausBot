import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import nativeText from "./native-text.cjs";
import { profileDir } from "./clean-workspace.mjs";
import { createRestoreStarts, pendingRestoreId, restorePlace, restoreWords, setAsideNote } from "./restore-start.mjs";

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
  const told = [], logged = [];
  let changes = 0;
  const starts = createRestoreStarts({ t, app: () => "OpenMausBot", place: () => ({ tile: "local", name: "This computer" }), tell: (text) => told.push(text),
    changed: () => { changes++; }, log: (line) => logged.push(line), now });
  return { starts, told, logged, changes: () => changes, dir };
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

test("the server's note counts only for the restore this start began with, and only from this start", () => {
  const dir = folder();
  try {
    note(dir, { id: ID, at: new Date(2_000).toISOString(), reason: "unfinished", starts: 2 });
    assert.equal(setAsideNote(dir, { id: ID, startedAt: 1_000 })?.reason, "unfinished");
    assert.equal(setAsideNote(dir, { id: ID, startedAt: 3_000 }), null, "a note from an earlier start is never said again");
    assert.equal(setAsideNote(dir, { id: "22222222-2222-4222-8222-222222222222", startedAt: 1_000 }), null);
    note(dir, { id: null, at: new Date(2_000).toISOString(), reason: "failed", starts: 1 });
    assert.equal(setAsideNote(dir, { id: null, startedAt: 1_000 })?.reason, "failed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a start with no restore waiting is not watched", () => {
  const dir = folder();
  try {
    const { starts, changes } = harness(dir);
    assert.equal(starts.begin(dir), null);
    assert.equal(starts.running(), null);
    assert.equal(starts.join(dir), null);
    assert.equal(starts.failureText(dir), null);
    assert.equal(changes(), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("while a restore installs, the rail shows it; a second click is told once and waits for the same start", async () => {
  const dir = folder();
  try {
    request(dir);
    const { starts, told, changes } = harness(dir);
    const start = starts.begin(dir);
    assert.equal(starts.running(), "local");
    assert.equal(changes(), 1);
    const first = starts.join(dir), second = starts.join(dir);
    assert.deepEqual(told, ["This computer is restoring a backup. This can take up to 30 minutes. Keep OpenMausBot open."]);
    assert.equal(starts.join(join(dir, "elsewhere")), null);
    starts.end(start, "ready");
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(starts.running(), null);
    assert.equal(changes(), 2);
    assert.equal(told.length, 1, "a restore installed says nothing more");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a start that ends before it answers says why the place did not open, in one log line, until a start there answers", async () => {
  const dir = folder();
  try {
    request(dir);
    let clock = 1_000;
    const { starts, logged } = harness(dir, { now: () => clock });
    const start = starts.begin(dir);
    const joined = starts.join(dir);
    clock += 1_800_000;
    starts.end(start, "timeout");
    assert.equal(await joined, false);
    assert.equal(starts.failureText(dir), "This computer didn't open because it couldn't finish restoring a backup. Open This computer again and keep OpenMausBot open while it restores. If the restore still can't finish, This computer opens as it was, and nothing is lost.");
    assert.equal(logged.length, 1);
    assert.match(logged[0], new RegExp(`did not open while installing restore ${ID} \\(timeout after 1800s\\)`));
    const next = starts.begin(dir);
    starts.end(next, "ready");
    assert.equal(starts.failureText(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a restore the server set aside is said once, with what to do", () => {
  const dir = folder();
  try {
    request(dir);
    const { starts, told, logged } = harness(dir);
    const start = starts.begin(dir);
    setAside(dir, { id: ID, at: new Date(5_000).toISOString(), reason: "unfinished", starts: 2 });
    starts.end(start, "ready");
    assert.deepEqual(told, ["The backup couldn't be restored on This computer, so This computer opened as it was. Nothing was lost. You can import the backup file again from Settings → Import & export."]);
    assert.match(logged.at(-1), /opened as it was; restore .* was not installed \(2 starts did not finish it\)/);
    assert.equal(starts.begin(dir), null, "the next start has nothing to say");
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
    assert.ok(next);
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
  for (const said of ["restoring", "unfinished", { reason: "unfinished" }, { reason: "failed", error: "No room." }]) {
    const text = restoreWords(t, said, { place: "Studio", app: "OpenMausBot" });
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
  assert.match(source, /const openPlace = \(id, stale\) => workspaceMenuAction\(async \(\) => \{ const joined = id === LOCAL_ID \? restoreStarts\.join\(desktopDataDir\(\)\) : null;/);
  assert.match(source, /openProfile: \(id, stale = \(\) => false\) => workspaceMenuAction\(async \(\) => \{ const dir = profileDir\(desktopDataDir\(\), id\), joined = restoreStarts\.join\(dir\);/);
  assert.match(source, /restoreStarts\.failureText\(dir\) \?\? nativeT\("native\.places\.profileFailed"\)/);
  assert.match(source, /restoring: restoreStarts\.running\(\)/);
  assert.match(source, /restore: restoreStarts\.failureText\(runningDataDir \?\? desktopDataDir\(\)\)/);
  assert.doesNotMatch(source, /pending-restore/, "the desktop never names the restore's files itself");
});
