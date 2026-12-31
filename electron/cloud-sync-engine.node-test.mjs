import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fetchOutputs, newReport, shareFolder } from "./cloud-sync-engine.mjs";
import { openSyncState } from "./cloud-sync-state.mjs";
import { fakeCloud } from "./fixtures/cloud-sync-fake-cloud.mjs";
import { commitCount } from "./fixtures/cloud-sync-state-file.mjs";

const AT = new Date(2026, 9, 15, 12).getTime();
const GB = 1024 ** 3;
function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-files-engine-"));
  const state = openSyncState(join(dir, "state.db"));
  t.after(() => { state.close(); rmSync(dir, { recursive: true, force: true }); });
  const local = join(dir, "Clients");
  mkdirSync(local);
  const cloud = fakeCloud(options);
  const folder = cloud.addFolder({ id: "f1", kind: "pc", computerId: "c", pcPath: local, cloudPath: "/data/Synced/PC/Clients" });
  const trashed = [], marked = [];
  const share = async (extra = {}) => { const report = newReport(); return shareFolder({ client: cloud.client, state, folder, local, now: () => AT + 60_000, report, ...extra }); };
  const outputs = async (extra = {}) => {
    const report = newReport();
    return fetchOutputs({ client: cloud.client, state, folder, local, platform: "linux", now: () => AT + 60_000, freeBytes: () => 100 * GB,
      trashItem: async (file) => { trashed.push(file); rmSync(file); }, markDownloaded: async (file) => { marked.push(file); }, report, ...extra });
  };
  const write = (path, text, at = AT) => { const file = join(local, ...path.split("/")); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text); utimesSync(file, new Date(at), new Date(at)); };
  const read = (path) => readFileSync(join(local, ...path.split("/")), "utf8");
  return { dir, state, local, cloud, folder, share, outputs, write, read, trashed, marked };
}

const LISTS = [["", true], [" (always the full list)", false]];
/** What a pass does never depends on whether My Cloud may answer "same" instead of its list. */
function eitherList(name, work) {
  for (const [how, same] of LISTS) test(`${name}${how}`, (t) => work(t, (options = {}) => setup(t, { ...options, same })));
}
/** A bot's work comes down by the same rules whether files share a request or go one at a time. */
function bothWays(name, work) {
  for (const together of [true, false]) for (const [how, same] of LISTS) test(`bots' work, ${together ? "files together" : "one at a time"}: ${name}${how}`, async (t) => {
    const s = setup(t, { together, same });
    await work(t, s);
    assert.equal(s.cloud.calls.some(([kind]) => kind === "downloadTogether"), together);
  });
}
/** Every file's content from My Cloud arrives as `change` returns it, whichever way it comes. */
function arrivesAs(s, change) {
  const { download, downloadTogether } = s.cloud.client;
  s.cloud.client.download = async (folderId, path, temporary, size) => { const sent = await download(folderId, path, temporary, size); writeFileSync(temporary, change(path, readFileSync(temporary))); return sent; };
  s.cloud.client.downloadTogether = async function* (folderId, files) { for await (const { file, content } of downloadTogether(folderId, files)) yield { file, content: change(file.path, content) }; };
  return () => { Object.assign(s.cloud.client, { download, downloadTogether }); };
}

eitherList("shared: this computer's files go to My Cloud, a second pass sends nothing, and a bot's change there is replaced", async (t, setup) => {
  const s = setup();
  s.write("brief.docx", "v1");
  s.write("notes/plan.md", "plan");
  assert.equal((await s.share()).status, "synced");
  assert.equal(s.cloud.get("f1", "brief.docx"), "v1");
  assert.equal(s.cloud.get("f1", "notes/plan.md"), "plan");
  const sent = s.cloud.calls.length;
  await s.share();
  assert.equal(s.cloud.calls.length, sent);
  // A bot edits the copy anyway, and adds a file of its own: the edit is replaced, the bot's file stays.
  s.cloud.put("f1", "brief.docx", "bot's edit");
  s.cloud.put("f1", "bot-made.md", "mine");
  await s.share();
  assert.equal(s.cloud.get("f1", "brief.docx"), "v1");
  assert.equal(s.cloud.get("f1", "bot-made.md"), "mine");
  assert.equal(existsSync(join(s.local, "bot-made.md")), false);
});

eitherList("shared: a file removed here is removed from My Cloud; many at once wait for the person, and Keep keeps them", async (t, setup) => {
  const s = setup();
  for (let n = 0; n < 12; n++) s.write(`f${n}.txt`, `file ${n}`);
  await s.share();
  rmSync(join(s.local, "f0.txt"));
  await s.share();
  assert.equal(s.cloud.get("f1", "f0.txt"), undefined);
  for (let n = 1; n < 12; n++) rmSync(join(s.local, `f${n}.txt`));
  const asked = await s.share();
  assert.equal(asked.status, "confirm-deletes");
  assert.equal(asked.pendingDeletes, 11);
  assert.equal(s.cloud.get("f1", "f5.txt"), "file 5");
  // Keep them: they stay on My Cloud, and the folder is not asked about them again.
  await s.share({ approveDeletes: false });
  assert.equal(s.cloud.get("f1", "f5.txt"), "file 5");
  assert.equal((await s.share()).status, "synced");
  assert.equal(s.cloud.get("f1", "f5.txt"), "file 5");
});

eitherList("shared: Remove from My Cloud carries the deletes out", async (t, setup) => {
  const s = setup();
  s.write("a.txt", "a");
  await s.share();
  rmSync(join(s.local, "a.txt"));
  assert.equal((await s.share()).status, "confirm-deletes");
  await s.share({ approveDeletes: true });
  assert.equal(s.cloud.get("f1", "a.txt"), undefined);
});

eitherList("shared: a missing folder, a link and a hard-linked file never read as deleted", async (t, setup) => {
  const s = setup();
  s.write("a.txt", "a");
  s.write("b.txt", "b");
  s.write("sub/c.txt", "c");
  await s.share();
  // b.txt becomes a hard link and sub a link to a folder elsewhere: both still there, neither removed from My Cloud.
  rmSync(join(s.local, "b.txt"));
  writeFileSync(join(s.dir, "b-elsewhere.txt"), "b");
  linkSync(join(s.dir, "b-elsewhere.txt"), join(s.local, "b.txt"));
  rmSync(join(s.local, "sub"), { recursive: true });
  mkdirSync(join(s.dir, "moved-sub"));
  symlinkSync(join(s.dir, "moved-sub"), join(s.local, "sub"));
  await s.share();
  assert.equal(s.cloud.get("f1", "b.txt"), "b");
  assert.equal(s.cloud.get("f1", "sub/c.txt"), "c");
  // The whole folder moved away: nothing is touched, and the person is asked where it went.
  rmSync(s.local, { recursive: true });
  assert.equal((await s.share()).status, "missing");
  assert.equal(s.cloud.get("f1", "a.txt"), "a");
});

eitherList("shared: a full My Cloud leaves the rest waiting, smallest first", async (t, setup) => {
  const s = setup({ freeBytes: GB + 10 });
  s.write("small.txt", "12345");
  s.write("big.txt", "x".repeat(100));
  const result = await s.share();
  assert.equal(result.status, "waiting");
  assert.equal(result.waitingBytes, 100);
  assert.equal(s.cloud.get("f1", "small.txt"), "12345");
});

bothWays("new files come down marked as downloaded; nothing here is deleted, and agent configs never come", async (t, s) => {
  s.cloud.put("f1", "report.md", "v1");
  s.cloud.put("f1", "notes/plan.md", "plan");
  s.cloud.put("f1", ".mcp.json", "{\"mcpServers\":{}}");
  s.cloud.put("f1", ".Claude/settings.json", "{}");
  s.cloud.put("f1", "node_modules/x/index.js", "x");
  await s.outputs();
  assert.equal(s.read("report.md"), "v1");
  assert.equal(s.read("notes/plan.md"), "plan");
  assert.deepEqual(readdirSync(s.local).sort(), ["notes", "report.md"]);
  assert.equal(s.marked.length, 2);
  // Removed on My Cloud: still here.
  s.cloud.folders.get("f1").files.delete("report.md");
  await s.outputs();
  assert.equal(s.read("report.md"), "v1");
});

bothWays("waits for the local disk reserve, then downloads when it fits", async (t, s) => {
  for (const path of ["report.md", "notes.md"]) s.cloud.put("f1", path, "v1");
  const waiting = await s.outputs({ freeBytes: () => GB + 1 });
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.waitingBytes, 4);
  assert.deepEqual(readdirSync(s.local), []);
  assert.deepEqual(s.cloud.calls, []);

  const ready = await s.outputs({ freeBytes: () => GB + 5 });
  assert.equal(ready.status, "synced");
  assert.equal(ready.waitingBytes, 0);
  assert.deepEqual(["report.md", "notes.md"].map(s.read), ["v1", "v1"]);
  assert.equal(s.cloud.calls.length, s.cloud.client.fetchesTogether() ? 1 : 2);
});

bothWays("a newer version replaces an untouched file (the old one to the Recycle Bin), and lands beside the person's edit", async (t, s) => {
  s.cloud.put("f1", "report.md", "v1");
  s.cloud.put("f1", "draft.md", "d1");
  await s.outputs();
  s.cloud.put("f1", "report.md", "v2");
  s.write("draft.md", "my edit", AT + 1_000);
  s.cloud.put("f1", "draft.md", "d2");
  await s.outputs();
  assert.equal(s.read("report.md"), "v2");
  assert.equal(s.trashed.length, 1);
  assert.equal(s.read("draft.md"), "my edit");
  const beside = readdirSync(s.local).find((name) => name.startsWith("draft (new from My Cloud"));
  assert.ok(beside, readdirSync(s.local).join(", "));
  assert.equal(s.read(beside), "d2");
  // Once beside it, not again until My Cloud changes it.
  await s.outputs();
  assert.equal(readdirSync(s.local).filter((name) => name.startsWith("draft (new")).length, 1);
});

bothWays("a damaged download is thrown away, and a path from My Cloud never leaves the folder", async (t, s) => {
  s.cloud.put("f1", "ok.md", "fine");
  s.cloud.put("f1", "other.md", "other");
  const arriveWhole = arrivesAs(s, (path, content) => (path === "ok.md" ? Buffer.from("tampered") : content));
  const result = await s.outputs();
  assert.deepEqual(readdirSync(s.local), ["other.md"]);
  assert.equal(result.status, "copying");
  arriveWhole();
  s.cloud.folders.get("f1").files.set("../escape.md", Buffer.from("x"));
  await s.outputs();
  assert.equal(s.read("ok.md"), "fine");
  assert.equal(existsSync(join(s.dir, "escape.md")), false);
});

bothWays("a repeatedly failing file is a problem rather than endless copying", async (t, s) => {
  for (const path of ["report.md", "notes.md"]) s.cloud.put("f1", path, `the ${path}`);
  const locked = { markDownloaded: async (file) => { if (file.includes("report.md")) throw new Error("File is locked"); } };
  assert.equal((await s.outputs(locked)).status, "copying");
  assert.equal(s.read("notes.md"), "the notes.md");
  assert.equal((await s.outputs(locked)).status, "copying");
  const failed = await s.outputs(locked);
  assert.equal(failed.status, "problem");
  assert.equal(failed.problem, "report.md: File is locked");
  const recovered = await s.outputs();
  assert.equal(recovered.status, "synced");
  assert.equal(recovered.problem, null);
  assert.deepEqual(s.state.failures(), []);
});

/** What a pass did to the state file and to My Cloud. */
async function effects(s, pass) {
  const commits = commitCount(join(s.dir, "state.db")), calls = s.cloud.calls.length;
  const result = await pass();
  return { status: result.status, commits: commitCount(join(s.dir, "state.db")) - commits, calls: s.cloud.calls.slice(calls) };
}

for (const direction of ["share", "outputs"]) {
  test(`${direction}: files both sides already hold are recorded in one commit, also when only their times change`, async (t) => {
    const s = setup(t);
    const names = Array.from({ length: 40 }, (_, n) => `src/f${n}.ts`);
    for (const name of names) { s.write(name, name); s.cloud.put("f1", name, name); }
    const pass = () => effects(s, s[direction]);
    assert.deepEqual(await pass(), { status: "synced", commits: 1, calls: [] });
    assert.equal(s.state.base("f1").size, 40);
    assert.deepEqual(await pass(), { status: "synced", commits: 0, calls: [] });
    for (const name of names) s.write(name, name, AT - 5_000);
    assert.deepEqual(await pass(), { status: "synced", commits: 1, calls: [] });
    assert.ok([...s.state.base("f1").values()].every((known) => known.mtimeMs === AT - 5_000));
    assert.deepEqual(await pass(), { status: "synced", commits: 0, calls: [] });
  });
}

test("shared: files gone on both sides, and files the person keeps on My Cloud, are forgotten in one commit", async (t) => {
  const s = setup(t);
  for (let n = 0; n < 40; n++) { s.write(`f${n}.txt`, `file ${n}`); s.cloud.put("f1", `f${n}.txt`, `file ${n}`); }
  await s.share();
  for (let n = 0; n < 20; n++) { rmSync(join(s.local, `f${n}.txt`)); s.cloud.folders.get("f1").files.delete(`f${n}.txt`); }
  assert.deepEqual(await effects(s, s.share), { status: "synced", commits: 1, calls: [] });
  assert.equal(s.state.base("f1").size, 20);
  for (let n = 20; n < 39; n++) rmSync(join(s.local, `f${n}.txt`));
  assert.deepEqual(await effects(s, s.share), { status: "confirm-deletes", commits: 0, calls: [] });
  assert.deepEqual(await effects(s, () => s.share({ approveDeletes: false })), { status: "synced", commits: 1, calls: [] });
  assert.deepEqual([...s.state.base("f1").keys()], ["f39.txt"]);
  assert.equal(s.cloud.get("f1", "f20.txt"), "file 20");
});

test("shared: each file sent on its own is recorded on its own, as soon as it is sent", async (t) => {
  const s = setup(t, { together: false });
  for (let n = 0; n < 6; n++) s.write(`f${n}.txt`, `file ${n}`);
  const setBase = s.state.setBase;
  const recorded = [];
  s.state.setBase = (folder, path, row) => { setBase(folder, path, row); recorded.push([path, s.state.base("f1").size]); };
  await s.share();
  assert.deepEqual(recorded.map(([, size]) => size), [1, 2, 3, 4, 5, 6]);
});

test("shared: files sent together are recorded in one commit, and one the pass stops at leaves every landed one recorded", async (t) => {
  const s = setup(t);
  for (let n = 0; n < 60; n++) s.write(`f${n}.txt`, `file ${n}`);
  const before = commitCount(join(s.dir, "state.db"));
  assert.equal((await s.share()).done, 60);
  assert.equal(commitCount(join(s.dir, "state.db")) - before, 1);

  for (let n = 0; n < 3; n++) s.write(`f${n}.txt`, `file ${n} again`, AT + 1_000);
  const { uploadTogether } = s.cloud.client;
  s.cloud.client.uploadTogether = async (folderId, uploads) => {
    const [first, last] = await uploadTogether(folderId, [uploads[0], uploads[2]]);
    s.cloud.client.upload = async () => { throw new TypeError("fetch failed"); };
    return [first, null, last];
  };
  await assert.rejects(s.share(), /fetch failed/);
  const recorded = s.state.base("f1");
  assert.deepEqual([0, 1, 2].map((n) => recorded.get(`f${n}.txt`).mtimeMs), [AT + 1_000, AT, AT + 1_000]);
});

const KILLED_WHILE_RECORDING = `
  const { existsSync } = await import("node:fs");
  const { openSyncState } = await import(process.argv[1]);
  const [file, records] = [process.argv[2], JSON.parse(process.argv[3])];
  const spill = Array.from({ length: 12_000 }, (_, n) => ({ path: "spill/" + n + "-" + "x".repeat(100), sha256: "y".repeat(64), size: n, mtimeMs: n }));
  const dies = { path: "dies.ts", get sha256() { if (existsSync(file + "-journal")) process.kill(process.pid, "SIGKILL"); throw new Error("not killed mid-write"); } };
  openSyncState(file).recordBase("f1", [...records, ...spill, dies]);
`;
for (const direction of ["share", "outputs"]) {
  for (const earlier of ["nothing recorded yet", "only the times changed"]) {
    test(`${direction}: the app killed while recording (${earlier}) only records again: nothing is sent, fetched or removed`, async (t) => {
      const s = setup(t);
      const names = Array.from({ length: 12 }, (_, n) => `src/f${n}.ts`);
      for (const name of names) { s.write(name, name); s.cloud.put("f1", name, name); }
      if (earlier === "only the times changed") {
        await s[direction]();
        for (const name of names) s.write(name, name, AT - 5_000);
      }
      const before = s.state.base("f1");
      const file = join(s.dir, "state.db");
      const bytes = readFileSync(file);
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", KILLED_WHILE_RECORDING, new URL("./cloud-sync-state.mjs", import.meta.url).href, file,
        JSON.stringify(names.map((path) => ({ path, sha256: "half-recorded", size: 1, mtimeMs: 1 })))], { encoding: "utf8" });
      assert.notEqual(child.status, 0);
      assert.doesNotMatch(child.stderr, /Error/);
      assert.ok(existsSync(`${file}-journal`));
      assert.notDeepEqual(readFileSync(file), bytes, "rows of the killed batch had reached the file");
      assert.deepEqual(s.state.base("f1"), before);
      assert.deepEqual(await effects(s, s[direction]), { status: "synced", commits: 1, calls: [] });
      assert.equal(s.state.base("f1").size, 12);
      assert.deepEqual(names.map((name) => s.read(name)), names);
    });
  }
}

test("shared: while My Cloud holds exactly what was recorded, its list is not sent again; any other file there brings it back", async (t) => {
  const s = setup(t);
  s.write("Caf\u00e9/a.txt", "a");
  s.write("A.txt", "A");
  await s.share();
  await s.share();
  s.write("A.txt", "changed", AT + 1_000);
  await s.share();
  await s.share();
  assert.deepEqual(s.cloud.listings.splice(0), ["full", "same", "same", "same"]);
  assert.equal(s.cloud.get("f1", "A.txt"), "changed");
  s.cloud.put("f1", "bot-made.md", "mine");
  await s.share();
  s.cloud.folders.get("f1").files.clear();
  await s.share();
  assert.deepEqual(s.cloud.listings, ["full", "full"]);
  assert.equal(s.cloud.get("f1", "A.txt"), "changed");
  assert.equal(s.cloud.get("f1", "Caf\u00e9/a.txt"), "a");
});

test("shared: a file sent but never recorded, as when the app is closed in between, brings the full list", async (t) => {
  const s = setup(t);
  s.write("a.txt", "a");
  s.write("b.txt", "b");
  await s.share();
  s.write("a.txt", "a2", AT + 1_000);
  s.write("c.txt", "c", AT + 1_000);
  const { recordBase, setBase } = s.state;
  Object.assign(s.state, { recordBase: () => {}, setBase: () => {} });
  await s.share();
  Object.assign(s.state, { recordBase, setBase });
  s.cloud.listings.length = 0;
  const sent = s.cloud.calls.length;
  assert.equal((await s.share()).status, "synced");
  assert.equal((await s.share()).status, "synced");
  assert.deepEqual(s.cloud.listings, ["full", "same"]);
  assert.equal(s.cloud.calls.length, sent);
  assert.deepEqual(["a.txt", "b.txt", "c.txt"].map((path) => s.cloud.get("f1", path)), ["a2", "b", "c"]);
});

test("bots' work: a file the person edited or removed here stays so while My Cloud's list is the recorded one", async (t) => {
  const s = setup(t);
  for (const path of ["edited.md", "removed.md", "newer.md"]) s.cloud.put("f1", path, "v1");
  await s.outputs();
  s.write("edited.md", "my longer edit", AT + 1_000);
  s.write("newer.md", "my edit", AT + 1_000);
  rmSync(join(s.local, "removed.md"));
  s.cloud.put("f1", "newer.md", "v2");
  await s.outputs();
  await s.outputs();
  assert.deepEqual(s.cloud.listings, ["full", "full", "same"]);
  assert.deepEqual([s.read("edited.md"), s.read("newer.md"), existsSync(join(s.local, "removed.md"))], ["my longer edit", "my edit", false]);
  assert.equal(readdirSync(s.local).length, 3);
});
