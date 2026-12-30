import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { caseInsensitive, changeInSkippedFolder, watchSettledFolder, scanPc, sha256File, watchFolder } from "./cloud-sync-scan.mjs";
import { QUIET_MS } from "./cloud-sync-rules.mjs";

const LATER = () => Date.now() + 60_000;
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "omb-sync-scan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("lists files as wire paths with hashes, keeping links and hard links as present, skipping litter and sync's own downloads", async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "a.txt"), "one");
  writeFileSync(join(dir, "Thumbs.db"), "x");
  writeFileSync(join(dir, ".a.txt.omb-sync-1a2b3c4d"), "half");
  symlinkSync(join(dir, "sub", "a.txt"), join(dir, "link.txt"));
  writeFileSync(join(dir, "hard.txt"), "two");
  linkSync(join(dir, "hard.txt"), join(dir, "sub", "hard-too.txt"));
  mkdirSync(join(dir, "elsewhere"));
  symlinkSync(join(dir, "elsewhere"), join(dir, "linked-dir"));
  const { entries, temps, keptDirs } = await scanPc(dir, new Map(), { now: LATER });
  assert.deepEqual([...entries].filter(([, entry]) => entry.kept).map(([path]) => path).sort(), ["hard.txt", "link.txt", "sub/hard-too.txt"]);
  assert.deepEqual(keptDirs, ["linked-dir"]);
  assert.deepEqual([...entries].filter(([, entry]) => !entry.kept).map(([path]) => path), ["sub/a.txt"]);
  assert.equal(entries.get("sub/a.txt").sha256, await sha256File(join(dir, "sub", "a.txt")));
  assert.deepEqual(temps.map((temp) => temp.file), [join(dir, ".a.txt.omb-sync-1a2b3c4d")]);
});

test("reuses the base's hash when size and modified time match, and hashes again when they do not", async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "a.txt"), "one");
  utimesSync(join(dir, "a.txt"), new Date(1_000), new Date(1_000));
  const base = new Map([["a.txt", { sha256: "cached", size: 3, mtimeMs: 1_000 }]]);
  assert.equal((await scanPc(dir, base, { now: LATER })).entries.get("a.txt").sha256, "cached");
  utimesSync(join(dir, "a.txt"), new Date(2_000), new Date(2_000));
  assert.notEqual((await scanPc(dir, base, { now: LATER })).entries.get("a.txt").sha256, "cached");
});

test("a file saved in the last two seconds, or open in Office, waits", async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, "fresh.txt"), "now");
  writeFileSync(join(dir, "Report.docx"), "doc");
  writeFileSync(join(dir, "~$port.docx"), "lock");
  utimesSync(join(dir, "Report.docx"), new Date(1_000), new Date(1_000));
  const { entries } = await scanPc(dir, new Map(), { now: () => Date.now() });
  assert.deepEqual(entries.get("fresh.txt"), { unsettled: true });
  assert.deepEqual(entries.get("Report.docx"), { unsettled: true });
});

test("an Office owner file holds back its own document in its own folder, and nothing else", async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, "sub"));
  for (const name of ["Report.docx", "Plan.docx", "~$port.docx", "~$", "sub/Report.docx"]) {
    writeFileSync(join(dir, name), name);
    utimesSync(join(dir, name), new Date(1_000), new Date(1_000));
  }
  const { entries } = await scanPc(dir, new Map(), { now: LATER });
  assert.deepEqual([...entries].filter(([, entry]) => entry.unsettled).map(([path]) => path), ["Report.docx"]);
  assert.ok(entries.get("Plan.docx").sha256 && entries.get("sub/Report.docx").sha256);
});

test("a scan that takes long lets other work run in between, also when no file changed", async (t) => {
  const dir = folder(t);
  const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
  for (const name of names) {
    writeFileSync(join(dir, name), "one");
    utimesSync(join(dir, name), new Date(1_000), new Date(1_000));
  }
  const base = new Map(names.map((name) => [name, { sha256: "cached", size: 3, mtimeMs: 1_000 }]));
  let clock = 0, scanning = true, turns = 0;
  t.mock.method(performance, "now", () => (clock += 1_000));
  const otherWork = () => { if (scanning) { turns++; setImmediate(otherWork); } };
  setImmediate(otherWork);
  const { entries } = await scanPc(dir, base, { now: LATER });
  scanning = false;
  assert.deepEqual([...entries.keys()], names);
  assert.ok(turns >= names.length - 1, `other work ran ${turns} times`);
});

test("Windows folders are always case-insensitive", () => {
  assert.equal(caseInsensitive("C:\\Users\\Ash\\PA", "win32"), true);
});

test("a burst of changes is reported once, after it goes quiet", async () => {
  let fire;
  const calls = [];
  const close = watchFolder("/x", () => calls.push(Date.now()), { debounceMs: 20, watchImpl: (_root, _options, listener) => { fire = listener; return { close() {}, on() {} }; } });
  fire(); fire(); fire();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls.length, 1);
  close();
});

/** watchFolder over a scripted watcher and clock: `change` is one event, answered with the passes it started. */
function watched(t, root, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clock = { now: 1_000_000 }, seen = { passes: 0 };
  let listener;
  const close = watchFolder(root, () => { seen.passes++; }, { ...options, now: () => clock.now, watchImpl: (_root, _options, onEvent) => { listener = onEvent; return { close() {}, on() {} }; } });
  t.after(close);
  const wait = (ms) => { clock.now += ms; t.mock.timers.tick(ms); };
  const passesFrom = (act) => { const before = seen.passes; act(); wait(1_000); return seen.passes - before; };
  const change = (filename, eventType = "change") => passesFrom(() => listener(eventType, filename));
  // The first pass a watcher asks for may have found files still being written.
  const settle = () => { wait(QUIET_MS); change("seen.txt"); wait(QUIET_MS); change("node_modules/x.js"); };
  return { listener: (...event) => listener(...event), change, passesFrom, wait, settle };
}

test("changes only inside folders the scan skips start no pass, at any depth and with either separator", (t) => {
  const w = watched(t, folder(t));
  w.settle();
  for (const name of [".git/index", ".git/refs/tags/v1", "node_modules/a/x.js", "packages/web/node_modules/b/x.js", "packages\\web\\node_modules\\b\\x.js", "node_modules/a/.git/HEAD", "py/__pycache__/m.pyc"]) {
    assert.equal(w.change(name), 0, name);
    assert.equal(w.change(name, "rename"), 0, name);
  }
});

test("a change the scan can see always starts a pass, whatever its name resembles", (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, ".git"), "gitdir: elsewhere");
  mkdirSync(join(dir, "notes.tmp"));
  const w = watched(t, dir);
  // A watcher may give no name; ".git" can be a file; ".GIT" and "notes.tmp/" are folders the scan reads.
  for (const name of [null, undefined, "", "src/a.txt", ".git", ".gitignore", ".GIT/config", "Node_Modules/a.js", "notes.tmp", "notes.tmp/a.txt", "my node_modules/a.js"]) {
    w.settle();
    assert.equal(w.change(name), 1, String(name));
  }
});

test("a skipped entry written in place starts no pass; one that comes, goes or is renamed does", (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, ".DS_Store"), "x");
  const w = watched(t, dir);
  for (const name of ["node_modules", ".DS_Store"]) {
    w.settle();
    assert.equal(w.change(name), 0, name);
    assert.equal(w.change(name, "rename"), 1, name);
  }
  w.settle();
  assert.equal(w.change("gone.tmp"), 1);
  w.settle();
  assert.equal(w.change("~$port.docx", "rename"), 1, "an Office lock that goes frees its document");
});

test("a file saved too recently for its pass is carried by the next change of any kind, then skipped ones rest again", (t) => {
  const w = watched(t, folder(t));
  w.settle();
  assert.equal(w.change("src/a.txt"), 1);
  w.wait(QUIET_MS);
  assert.equal(w.change(".git/index"), 1);
  assert.equal(w.change(".git/index"), 0);
});

test("a flood of skipped changes starts one pass: the system may have dropped the event of a file the scan reads", (t) => {
  const w = watched(t, folder(t));
  w.settle();
  assert.equal(w.passesFrom(() => { for (let i = 0; i < 16_384; i++) w.listener("rename", `node_modules/${i}.js`); }), 1);
  w.settle();
  for (const name of ["node_modules/a.js", ".git/index"]) {
    for (let burst = 0; burst < 5; burst++) assert.equal(w.passesFrom(() => { for (let i = 0; i < 400; i++) w.listener("rename", name); }), 0, `${name}: small bursts apart are no flood`);
  }
});

test("changes in the folder's own .git ask once, when they go quiet, whether what My Cloud was told of it moved", (t) => {
  let asked = 0, moved = false;
  const dir = folder(t);
  mkdirSync(join(dir, ".git"));
  const w = watched(t, dir, { gitMoved: () => { asked++; return moved; } });
  w.settle();
  asked = 0;
  for (const answer of [false, true, false]) {
    moved = answer;
    for (const name of [".git/HEAD.lock", ".git\\refs\\heads\\main", ".git/packed-refs"]) assert.equal(w.change(name, "rename"), answer ? 1 : 0, name);
    assert.equal(w.change(".git"), answer ? 1 : 0, "Windows names the folder a write was in");
  }
  w.settle();
  asked = 0;
  assert.equal(w.passesFrom(() => { for (let i = 0; i < 50; i++) w.listener("rename", ".git/index.lock"); }), 0);
  assert.equal(asked, 1);
  moved = true;
  for (const name of ["node_modules/a/.git/HEAD", "web/.git/HEAD", "node_modules/a.js"]) assert.equal(w.change(name, "rename"), 0, name);
  assert.equal(asked, 1);
});

for (const [name, before, act, carried] of [
  ["renamed out of a skipped name", ["node_modules/a.js"], (dir) => renameSync(join(dir, "node_modules"), join(dir, "lib")), "lib/a.js"],
  ["moved out of a skipped folder", ["node_modules/pkg/a.js", "src/b.js"], (dir) => renameSync(join(dir, "node_modules", "pkg"), join(dir, "src", "pkg")), "src/pkg/a.js"],
  ["renamed around a nested skipped folder", ["web/node_modules/a.js", "web/b.js"], (dir) => renameSync(join(dir, "web"), join(dir, "site")), "site/b.js"],
]) {
  test(`this system's own watcher: a folder ${name} starts a pass, and so does a later write in it`, { timeout: 30_000 }, async (t) => {
    const dir = realpathSync(folder(t));
    for (const file of before) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), "one"); }
    let passed;
    const clock = { now: Date.now() };
    const nextPass = () => new Promise((resolve) => { passed = resolve; });
    let quiet = nextPass();
    const close = watchFolder(dir, () => passed(), { debounceMs: 20, now: () => (clock.now += QUIET_MS) });
    t.after(close);
    // macOS starts its event stream after watch() returns and reports nothing from before: write until it is live.
    const probe = setInterval(() => writeFileSync(join(dir, "probe.txt"), String(Date.now())), 100);
    t.after(() => clearInterval(probe));
    await quiet;
    clearInterval(probe);
    quiet = nextPass();
    act(dir);
    await quiet;
    assert.ok((await scanPc(dir, new Map(), { now: LATER })).entries.has(carried));
    quiet = nextPass();
    writeFileSync(join(dir, carried), "two");
    await quiet;
  });
}

// chmod cannot make a folder unreadable on Windows (no POSIX mode bits), so this case is POSIX-only.
test("a folder it cannot read stops the scan instead of reading as empty", { skip: process.platform === "win32" }, async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "a.txt"), "one");
  chmodSync(join(dir, "sub"), 0o000);
  try { await assert.rejects(scanPc(dir, new Map(), { now: LATER }), /EACCES|EPERM/); } finally { chmodSync(join(dir, "sub"), 0o700); }
});

function settledWatch(t, root, onChange) {
  let clock = 1_000_000, changed;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const setExactly = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (run, ms) => setExactly(run, Math.max(1, ms - 1)));
  const close = watchSettledFolder(root, onChange, { now: () => clock, watchImpl: (_root, _options, listener) => { changed = listener; return { close() {}, on() {} }; } });
  t.after(close);
  return { now: () => clock, changed: (name) => changed("change", name), pass(ms) { for (let i = 0; i < ms; i++) { clock += 1; t.mock.timers.tick(1); } } };
}

test("each save is reported once, when a scan takes the file, also on a drive whose clock is a little ahead", async (t) => {
  const dir = folder(t), file = join(dir, "a.txt");
  const scans = [];
  const w = settledWatch(t, dir, () => scans.push(scanPc(dir, new Map(), { now: w.now })));
  for (const text of ["one", "two"]) {
    writeFileSync(file, text);
    utimesSync(file, new Date(w.now() + 50), new Date(w.now() + 50));
    w.changed("a.txt");
    w.pass(5);
    w.changed("a.txt");
    w.pass(60_000);
    assert.equal(scans.length, 1);
    assert.equal((await scans.pop()).entries.get("a.txt").unsettled, undefined);
  }
});

test("changes that go on do not hold back the ones before them, and the last one is reported too", (t) => {
  const reports = [], changes = [];
  const w = settledWatch(t, "/x", () => reports.push(w.now()));
  for (let i = 0; i < 10; i++) { changes.push(w.now()); w.changed("dev.log"); w.pass(1_050); }
  const during = reports.length;
  w.pass(60_000);
  assert.deepEqual([during, reports.length], [4, 5]);
  for (const at of changes) assert.ok(reports.some((report) => report - at >= 2_000 && report - at <= 4_500), String(at));
});

test("a change under a folder Files never carries is left out; the branch and the remote of its own .git are not", () => {
  for (const platform of ["linux", "darwin", "win32"]) {
    for (const name of ["node_modules", "node_modules/x/a.js", "pkg/node_modules/y", "pkg\\node_modules\\y", ".git/index", ".git/objects/ab/cd", ".git\\refs\\heads\\main", "pkg/.git/HEAD"]) assert.equal(changeInSkippedFolder(name, platform), true, `${platform}: ${name}`);
    for (const name of ["src", "src/a.ts", "node_modules.txt", "~$Report.docx", ".git/HEAD", ".git\\HEAD", ".git/config"]) assert.equal(changeInSkippedFolder(name, platform), false, `${platform}: ${name}`);
    assert.equal(changeInSkippedFolder(".git", platform), platform !== "linux", `${platform}: .git`);
  }
});

test("the watch leaves out what Files never carries, and a change without a name still counts", async () => {
  let given, fire, calls = 0;
  const close = watchSettledFolder("/x", () => { calls += 1; }, { debounceMs: 1, quietMs: 1, watchImpl: (_root, options, listener) => { given = options; fire = listener; return { close() {}, on() {} }; } });
  assert.equal(given.recursive, true);
  assert.equal(given.ignore("node_modules"), true);
  assert.equal(given.ignore("src"), false);
  for (const [name, expected] of [["node_modules/x/a.js", 0], [".git/index", 0], [".git/HEAD", 1], ["src/a.ts", 1], [null, 1], [undefined, 1]]) {
    calls = 0;
    fire("change", name);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(calls, expected, String(name));
  }
  close();
});

test("a settled shared folder watches Git metadata without delaying a pending save", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let fire, ignore, moved = false, passes = 0;
  const close = watchSettledFolder("/x", () => passes++, {
    now: Date.now, gitMoved: () => moved,
    watchImpl: (_root, options, listener) => { ignore = options.ignore; fire = listener; return { close() {} }; },
  });
  t.after(close);
  for (const name of [".git", ".git/config", ".git/HEAD", ".git/refs", ".git/refs/heads", ".git/refs/heads/topic/main", ".git/packed-refs"]) {
    assert.equal(ignore(name), false, name);
  }
  assert.equal(ignore(".git/objects/a/b"), true);
  fire("change", "a.txt");
  t.mock.timers.tick(1_000);
  fire("change", ".git/index");
  t.mock.timers.tick(1_100);
  assert.equal(passes, 1);
  fire("change", ".git/config");
  t.mock.timers.tick(1_000);
  assert.equal(passes, 1);
  moved = true;
  fire("rename", ".git/packed-refs");
  t.mock.timers.tick(1_000);
  assert.equal(passes, 2);
});
