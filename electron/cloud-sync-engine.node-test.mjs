import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  /** The next request goes out and its answer never comes; `landed` says whether it reached My Cloud. */
  const loseAnswer = async (landed, pass = share) => {
    const { upload, uploadTogether } = cloud.client;
    const lost = (send) => async (...args) => {
      if (landed) await send(...args); else args[0].sending?.();
      throw new TypeError("fetch failed");
    };
    Object.assign(cloud.client, { upload: lost(upload), uploadTogether: async (...args) => { cloud.client.upload = upload; return lost(uploadTogether)(...args); } });
    await assert.rejects(pass(), /fetch failed/);
    Object.assign(cloud.client, { upload, uploadTogether });
  };
  const remove = (path) => rmSync(join(local, ...path.split("/")));
  return { dir, state, local, cloud, folder, share, outputs, write, read, trashed, marked, loseAnswer, remove };
}

test("shared: this computer's files go to My Cloud, a second pass sends nothing, and a bot's change there is replaced", async (t) => {
  const s = setup(t);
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

test("shared: a file removed here is removed from My Cloud; many at once wait for the person, and Keep keeps them", async (t) => {
  const s = setup(t);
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

test("shared: Remove from My Cloud carries the deletes out", async (t) => {
  const s = setup(t);
  s.write("a.txt", "a");
  await s.share();
  rmSync(join(s.local, "a.txt"));
  assert.equal((await s.share()).status, "confirm-deletes");
  await s.share({ approveDeletes: true });
  assert.equal(s.cloud.get("f1", "a.txt"), undefined);
});

test("shared: a missing folder, a link and a hard-linked file never read as deleted", async (t) => {
  const s = setup(t);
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

test("shared: a full My Cloud leaves the rest waiting, smallest first", async (t) => {
  const s = setup(t, { freeBytes: GB + 10 });
  s.write("small.txt", "12345");
  s.write("big.txt", "x".repeat(100));
  const result = await s.share();
  assert.equal(result.status, "waiting");
  assert.equal(result.waitingBytes, 100);
  assert.equal(s.cloud.get("f1", "small.txt"), "12345");
});

test("bots' work: new files come down marked as downloaded; nothing here is deleted, and agent configs never come", async (t) => {
  const s = setup(t);
  s.cloud.put("f1", "report.md", "v1");
  s.cloud.put("f1", ".mcp.json", "{\"mcpServers\":{}}");
  s.cloud.put("f1", ".Claude/settings.json", "{}");
  s.cloud.put("f1", "node_modules/x/index.js", "x");
  await s.outputs();
  assert.equal(s.read("report.md"), "v1");
  assert.deepEqual(readdirSync(s.local).sort(), ["report.md"]);
  assert.equal(s.marked.length, 1);
  // Removed on My Cloud: still here.
  s.cloud.folders.get("f1").files.delete("report.md");
  await s.outputs();
  assert.equal(s.read("report.md"), "v1");
});

test("bots' work: waits for the local disk reserve, then downloads when it fits", async (t) => {
  const s = setup(t);
  s.cloud.put("f1", "report.md", "v1");
  const waiting = await s.outputs({ freeBytes: () => GB + 1 });
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.waitingBytes, 2);
  assert.equal(existsSync(join(s.local, "report.md")), false);
  assert.deepEqual(s.cloud.calls.filter(([kind]) => kind === "download"), []);

  const ready = await s.outputs({ freeBytes: () => GB + 2 });
  assert.equal(ready.status, "synced");
  assert.equal(ready.waitingBytes, 0);
  assert.equal(s.read("report.md"), "v1");
  assert.deepEqual(s.cloud.calls.filter(([kind]) => kind === "download"), [["download", "report.md"]]);
});

test("bots' work: a newer version replaces an untouched file (the old one to the Recycle Bin), and lands beside the person's edit", async (t) => {
  const s = setup(t);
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

test("bots' work: a damaged download is thrown away, and a path from My Cloud never leaves the folder", async (t) => {
  const s = setup(t);
  s.cloud.put("f1", "ok.md", "fine");
  const download = s.cloud.client.download;
  s.cloud.client.download = async (folderId, path, temporary, size) => { const sent = await download(folderId, path, temporary, size); writeFileSync(temporary, "tampered"); return sent; };
  const result = await s.outputs();
  assert.equal(existsSync(join(s.local, "ok.md")), false);
  assert.equal(result.status, "copying");
  s.cloud.client.download = download;
  s.cloud.folders.get("f1").files.set("../escape.md", Buffer.from("x"));
  await s.outputs();
  assert.equal(s.read("ok.md"), "fine");
  assert.equal(existsSync(join(s.dir, "escape.md")), false);
});

test("bots' work: a repeatedly failing file is a problem rather than endless copying", async (t) => {
  const s = setup(t);
  s.cloud.put("f1", "report.md", "the report");
  const download = s.cloud.client.download;
  s.cloud.client.download = async () => { throw new Error("File is locked"); };
  assert.equal((await s.outputs()).status, "copying");
  assert.equal((await s.outputs()).status, "copying");
  const failed = await s.outputs();
  assert.equal(failed.status, "problem");
  assert.equal(failed.problem, "report.md: File is locked");
  s.cloud.client.download = download;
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

test("shared: files sent together are noted in one commit and recorded in another, and one the pass stops at leaves every landed one recorded", async (t) => {
  const s = setup(t);
  for (let n = 0; n < 60; n++) s.write(`f${n}.txt`, `file ${n}`);
  const before = commitCount(join(s.dir, "state.db"));
  assert.equal((await s.share()).done, 60);
  assert.equal(commitCount(join(s.dir, "state.db")) - before, 2, "what is sent, then what landed");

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

const unanswered = (s) => [...s.state.sending("f1").keys()].sort();
const deletedThere = (s) => s.cloud.calls.filter(([kind]) => kind === "delete").map(([, path]) => path).sort();

for (const together of [true, false]) {
  test(`shared: a new file whose answer was lost and that is then deleted here goes from My Cloud (sent ${together ? "together" : "alone"})`, async (t) => {
    const s = setup(t, { together });
    s.write("stays.txt", "stays");
    await s.share();
    s.write("gone.txt", "gone soon");
    await s.loseAnswer(true);
    assert.equal(s.cloud.get("f1", "gone.txt"), "gone soon");
    assert.deepEqual(unanswered(s), ["gone.txt"]);
    s.remove("gone.txt");
    assert.equal((await s.share()).status, "synced");
    assert.equal(s.cloud.get("f1", "gone.txt"), undefined);
    assert.equal(s.cloud.get("f1", "stays.txt"), "stays");
    assert.deepEqual(unanswered(s), []);
    assert.deepEqual(await effects(s, s.share), { status: "synced", commits: 0, calls: [] });
  });
}

test("shared: a lost answer, then the file edited here: the edit is sent, and what it replaced is never what gets deleted", async (t) => {
  const s = setup(t);
  s.write("stays.txt", "stays");
  s.write("draft.txt", "first");
  await s.loseAnswer(true);
  s.write("draft.txt", "second", AT + 1_000);
  await s.loseAnswer(false);
  assert.equal(s.cloud.get("f1", "draft.txt"), "first");
  s.remove("draft.txt");
  await s.share();
  assert.equal(s.cloud.get("f1", "draft.txt"), "first", "not what was sent last: left there");

  s.write("notes.txt", "first");
  await s.loseAnswer(true);
  s.write("notes.txt", "second", AT + 1_000);
  assert.equal((await s.share()).status, "synced");
  assert.equal(s.cloud.get("f1", "notes.txt"), "second");
  assert.deepEqual(unanswered(s), []);
});

test("shared: a bot's change to a file whose answer was lost stays, also when it changes back or lands just before the delete", async (t) => {
  const s = setup(t);
  for (const name of ["stays.txt", "a.txt", "b.txt"]) s.write(name, name);
  await s.loseAnswer(true);
  s.remove("a.txt");
  s.remove("b.txt");
  s.cloud.put("f1", "a.txt", "a bot's version");
  const { ops } = s.cloud.client;
  s.cloud.client.ops = async (...args) => { s.cloud.put("f1", "b.txt", "a bot was quicker"); return ops(...args); };
  await s.share();
  s.cloud.client.ops = ops;
  assert.deepEqual([s.cloud.get("f1", "a.txt"), s.cloud.get("f1", "b.txt")], ["a bot's version", "a bot was quicker"]);
  for (const name of ["a.txt", "b.txt"]) s.cloud.put("f1", name, name);
  await s.share();
  assert.deepEqual([s.cloud.get("f1", "a.txt"), s.cloud.get("f1", "b.txt")], ["a.txt", "b.txt"]);
  assert.deepEqual(deletedThere(s), ["b.txt"], "the one refused");
});

test("shared: a bot's own file with the very same content stays when what was sent never landed", async (t) => {
  const s = setup(t);
  const { files } = s.cloud.client;
  const never = async (name, { beforeSending = () => {}, afterwards = () => {} }) => {
    s.write(name, "same");
    s.cloud.client.files = async (id) => { const listed = await files(id); beforeSending(); return listed; };
    await s.loseAnswer(false);
    s.cloud.client.files = files;
    s.remove(name);
    await afterwards();
    await s.share();
    assert.equal(s.cloud.get("f1", name), "same", name);
    s.cloud.folders.get("f1").files.delete(name);
  };
  s.write("stays.txt", "stays");
  await s.share();
  await never("before it was sent.txt", { beforeSending: () => { s.cloud.put("f1", "before it was sent.txt", "same"); s.cloud.state.now += 1_000; } });
  await never("the next day.txt", { afterwards: () => { s.cloud.state.now += 24 * 60 * 60_000; s.cloud.put("f1", "the next day.txt", "same"); } });
  await never("after a pass saw it was not there.txt", { afterwards: async () => { await s.share(); s.cloud.put("f1", "after a pass saw it was not there.txt", "same"); } });
  assert.deepEqual(deletedThere(s), []);
});

test("shared: a refused file is on its way no longer, and nothing is noted while My Cloud's time is unknown", async (t) => {
  const s = setup(t);
  const { uploadTogether, sendingWindow } = s.cloud.client;
  s.write("stays.txt", "stays");
  s.write("a.txt", "a");
  s.cloud.client.uploadTogether = async (id, uploads) => uploads.map(({ path }) => (path === "a.txt" ? { error: new Error("refused") } : { full: true }));
  await s.share();
  assert.deepEqual(unanswered(s), []);
  s.cloud.client.uploadTogether = uploadTogether;
  s.cloud.client.sendingWindow = () => null;
  await s.loseAnswer(true);
  assert.deepEqual(unanswered(s), []);
  s.cloud.client.sendingWindow = sendingWindow;
  s.remove("a.txt");
  await s.share();
  assert.equal(s.cloud.get("f1", "a.txt"), "a");
});

const KILLED_WHILE_SENDING = `
  const [engine, states, fakes, file, local, landed] = process.argv.slice(1);
  const { newReport, shareFolder } = await import(engine);
  const { fakeCloud } = await import(fakes);
  const cloud = fakeCloud();
  cloud.addFolder({ id: "f1", kind: "pc", computerId: "c", pcPath: local });
  const { uploadTogether } = cloud.client;
  cloud.client.uploadTogether = async (...args) => { if (landed === "yes") await uploadTogether(...args); process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); };
  await shareFolder({ client: cloud.client, state: (await import(states)).openSyncState(file), folder: { id: "f1" }, local, report: newReport() });
`;
for (const landed of ["yes", "no"]) {
  test(`shared: the app killed ${landed === "yes" ? "between sending and the answer" : "between noting and sending"}`, async (t) => {
    const s = setup(t);
    for (const name of ["a.txt", "b.txt", "c.txt"]) s.write(name, name);
    const url = (path) => new URL(path, import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", KILLED_WHILE_SENDING, url("./cloud-sync-engine.mjs"), url("./cloud-sync-state.mjs"), url("./fixtures/cloud-sync-fake-cloud.mjs"), join(s.dir, "state.db"), s.local, landed], { encoding: "utf8" });
    assert.notEqual(child.status, 0);
    assert.equal(child.stderr, "");
    assert.deepEqual(unanswered(s), ["a.txt", "b.txt", "c.txt"]);
    if (landed === "yes") for (const name of ["a.txt", "b.txt", "c.txt"]) s.cloud.put("f1", name, name);
    s.remove("a.txt");
    assert.equal((await s.share()).status, "synced");
    assert.deepEqual([...s.cloud.folders.get("f1").files.keys()].sort(), ["b.txt", "c.txt"]);
    assert.deepEqual(unanswered(s), []);
    assert.deepEqual(deletedThere(s), landed === "yes" ? ["a.txt"] : []);
  });
}

test("shared: many files gone at once after lost answers wait for the person; Keep keeps them for good, Remove removes them", async (t) => {
  for (const approveDeletes of [false, true]) {
    const s = setup(t);
    for (let n = 0; n < 20; n++) s.write(`known${n}.txt`, `known ${n}`);
    await s.share();
    for (let n = 0; n < 6; n++) s.write(`new${n}.txt`, `new ${n}`);
    await s.loseAnswer(true);
    for (let n = 0; n < 6; n++) { s.remove(`new${n}.txt`); s.remove(`known${n}.txt`); }
    for (let again = 0; again < 2; again++) {
      const asked = await s.share();
      assert.deepEqual([asked.status, asked.pendingDeletes], ["confirm-deletes", 12]);
    }
    assert.deepEqual(deletedThere(s), []);
    await s.share({ approveDeletes });
    assert.deepEqual(unanswered(s), []);
    assert.equal((await s.share()).status, "synced");
    assert.equal(deletedThere(s).length, approveDeletes ? 12 : 0);
    assert.equal(s.cloud.get("f1", "new3.txt"), approveDeletes ? undefined : "new 3");
  }
});

test("shared: a folder emptied after its first answer was lost waits for the person, even for one file", async (t) => {
  const s = setup(t);
  s.write("only.txt", "only");
  await s.loseAnswer(true);
  s.remove("only.txt");
  const asked = await s.share();
  assert.deepEqual([asked.status, asked.pendingDeletes], ["confirm-deletes", 1]);
  assert.equal(s.cloud.get("f1", "only.txt"), "only");
});

test("shared: what was sent before the folder was unshared says nothing about the folder shared again", async (t) => {
  const s = setup(t);
  s.write("stays.txt", "stays");
  s.write("a.txt", "a");
  await s.loseAnswer(true);
  s.state.dropFolder("f1");
  s.remove("a.txt");
  await s.share();
  assert.equal(s.cloud.get("f1", "a.txt"), "a");
});

test("shared: a folder that is missing or can't be read removes nothing whose answer was lost", async (t) => {
  const s = setup(t);
  s.write("stays.txt", "stays");
  s.write("sub/a.txt", "a");
  await s.loseAnswer(true);
  const away = join(s.dir, "away");
  renameSync(s.local, away);
  assert.equal((await s.share()).status, "missing");
  renameSync(away, s.local);
  if (process.platform !== "win32" && process.getuid() !== 0) {
    chmodSync(join(s.local, "sub"), 0o000);
    await assert.rejects(s.share(), /EACCES/);
    chmodSync(join(s.local, "sub"), 0o700);
  }
  assert.deepEqual([s.cloud.get("f1", "sub/a.txt"), unanswered(s)], ["a", ["stays.txt", "sub/a.txt"]]);
});

test("shared: 300 new small files take two commits per request, an edit of one takes one, and files My Cloud has no room for none", async (t) => {
  const s = setup(t);
  for (let n = 0; n < 300; n++) s.write(`f${n}.txt`, `file ${n}`);
  let requests = 0;
  const { uploadTogether } = s.cloud.client;
  s.cloud.client.uploadTogether = (...args) => { requests++; return uploadTogether(...args); };
  assert.equal((await effects(s, s.share)).commits, 10);
  assert.equal(requests, 5);
  assert.deepEqual(unanswered(s), []);
  s.write("f7.txt", "edited", AT + 1_000);
  assert.equal((await effects(s, s.share)).commits, 1);
  for (let n = 0; n < 5; n++) s.write(`one by one ${n}.txt`, `file ${n}`);
  s.cloud.client.uploadTogether = async () => [];
  assert.equal((await effects(s, s.share)).commits, 6, "noted with the request that failed, not again for each");
  s.cloud.state.freeBytes = GB;
  for (let n = 0; n < 20; n++) s.write(`waits${n}.txt`, `no room ${n}`);
  const { status, commits } = await effects(s, s.share);
  assert.deepEqual([status, commits], ["waiting", 0]);
});
