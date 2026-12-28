import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SyncFolder } from "./cloud-sync-store.ts";
import { createCloudSync, type CloudSync } from "./cloud-sync.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync), lstatSync: vi.fn(fs.lstatSync), renameSync: vi.fn(fs.renameSync) };
});

const PC = "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93";
const GB = 1024 ** 3;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const never = new AbortController().signal;
let home: string, bots: string, sync: CloudSync, folder: SyncFolder;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omb-sync-walks-"));
  bots = join(home, "data", "task-workspaces");
  sync = createCloudSync({ dataDir: join(home, "data"), root: join(home, "Synced"), statfs: () => ({ totalBytes: 10 * GB, freeBytes: 9 * GB }) });
  folder = sync.register({ computerId: PC, computerName: "PC", pcPath: "/project", name: "Project" });
});
afterEach(() => {
  vi.restoreAllMocks();
  sync.close();
  rmSync(home, { recursive: true, force: true });
});

const at = (path: string) => join(folder.cloudPath, ...path.split("/"));
const write = (file: string, text: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text); };
const paths = async () => (await sync.files(folder.id)).map((file) => file.path);
const recorded = () => sync.store.db.prepare("SELECT path FROM files WHERE folder = ? ORDER BY path").all(folder.id).map((row) => row.path);
async function upload(path: string, text: string, baseSha256: string | null) {
  const { uploadId } = sync.beginUpload(folder.id, { path, size: Buffer.byteLength(text), sha256: sha(text), baseSha256 });
  await sync.writePart(uploadId, 0, (async function* () { yield Buffer.from(text); })());
  return uploadId;
}
/** Runs `change` when the next walk is asked for, before it begins. */
function beforeWalk(change: () => void) {
  const { postMessage } = Worker.prototype;
  vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (this: Worker, ...ask) { change(); postMessage.apply(this, ask); });
}
/** The parts of `under` this thread read while `work` ran. */
async function readHere(under: string, work: () => Promise<unknown>): Promise<string[]> {
  vi.mocked(readdirSync).mockClear();
  vi.mocked(lstatSync).mockClear();
  await work();
  const calls: Array<readonly unknown[]> = [...vi.mocked(readdirSync).mock.calls, ...vi.mocked(lstatSync).mock.calls];
  return calls.map(([path]) => String(path)).filter((path) => path.startsWith(under + sep)).map((path) => path.slice(under.length + 1));
}
/** Counts the event loop's turns while `work` runs, with a clock on which every step takes long. */
async function turns<T>(work: (count: () => number) => Promise<T>): Promise<T> {
  let count = 0, clock = 0, working = true;
  const turn = () => { count++; if (working) setImmediate(turn); };
  setImmediate(turn);
  vi.spyOn(performance, "now").mockImplementation(() => clock += 1_000);
  try { return await work(() => count); } finally { working = false; vi.mocked(performance.now).mockRestore(); }
}

it("reads neither the bots' folders nor a recorded folder's files on the server's thread", async () => {
  for (let i = 0; i < 20; i++) write(join(bots, "bot1", `t${i}`, "deep", "report.md"), "x");
  write(at("sub/a.txt"), "a");
  await sync.files(folder.id);
  expect(await readHere(bots, async () => expect((await sync.summary()).folders).toHaveLength(21))).toEqual([]);
  expect(await readHere(bots, async () => expect((await sync.changes(1, 0, never)).folderIds).toHaveLength(21))).toEqual([]);
  expect(await readHere(folder.cloudPath, async () => expect(await paths()).toEqual(["sub/a.txt"]))).toEqual([]);
});

it("tells a change noted while the folders were read in the next poll", async () => {
  beforeWalk(() => sync.noteChange(folder.id));
  const { cursor } = await sync.summary();
  expect((await sync.changes(cursor, 0, never)).folderIds).toEqual([folder.id]);
  beforeWalk(() => sync.noteChange(folder.id));
  const every = await sync.changes(1, 0, never);
  expect(every.folderIds).toEqual([folder.id]);
  expect((await sync.changes(every.cursor, 0, never)).folderIds).toEqual([folder.id]);
});

it("lists what is shared once the bots' folders are read", async () => {
  let added!: SyncFolder;
  beforeWalk(() => {
    sync.store.unregister(folder.id);
    added = sync.register({ computerId: PC, computerName: "PC", pcPath: "/other", name: "Other" });
  });
  expect((await sync.summary()).folders.map(({ id }) => id)).toEqual([added.id]);
});

it("never gives part of the bots' folders for all of them", async () => {
  vi.spyOn(sync.store.walks, "walk").mockResolvedValueOnce({ found: [], failed: { message: "input/output error", code: "EIO" } });
  await expect(sync.summary()).rejects.toMatchObject({ code: "EIO" });
});

it("lists a file an upload replaces at that moment", async () => {
  await sync.commit(await upload("a.txt", "one", null));
  await sync.files(folder.id);
  const uploadId = await upload("a.txt", "two", sha("one"));
  let listing: ReturnType<CloudSync["files"]> | undefined, moved = "";
  vi.mocked(renameSync).mockImplementationOnce((from, to) => {
    renameSync(from, to);
    moved = String(from);
    listing = sync.files(folder.id);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  });
  await sync.commit(uploadId);
  expect(moved).toBe(at("a.txt"));
  expect((await listing)?.map((file) => [file.path, file.sha256])).toEqual([["a.txt", sha("two")]]);
});

it("says a folder is missing when it goes, or a link takes its place, before it is walked", async () => {
  write(at("a.txt"), "a");
  await sync.files(folder.id);
  const elsewhere = join(home, "elsewhere");
  write(join(elsewhere, "private.txt"), "private");
  for (const instead of [() => {}, () => symlinkSync(elsewhere, folder.cloudPath, "junction")]) {
    mkdirSync(folder.cloudPath, { recursive: true });
    beforeWalk(() => { rmSync(folder.cloudPath, { recursive: true }); instead(); });
    await expect(sync.files(folder.id)).rejects.toMatchObject({ status: 410 });
    expect(recorded()).toEqual(["a.txt"]);
  }
});

it("lists a file as it is when it is hashed, and none that is gone or behind a link by then", async () => {
  for (const path of ["changed.txt", "deleted.txt", "dir/x.txt", "file/x.txt", "kept.txt", "linked.txt"]) write(at(path), "before");
  const elsewhere = join(home, "elsewhere");
  write(join(elsewhere, "x.txt"), "private");
  const look = await sync.store.look(folder);
  write(at("changed.txt"), "after, and longer");
  for (const path of ["deleted.txt", "dir", "file", "linked.txt"]) rmSync(at(path), { recursive: true });
  symlinkSync(elsewhere, at("dir"), "junction");
  write(at("file"), "a file now");
  if (process.platform !== "win32") symlinkSync(join(elsewhere, "x.txt"), at("linked.txt"));
  const { size, mtimeMs } = lstatSync(at("changed.txt"));
  const listed = await sync.store.list(folder, look);
  expect(listed.map((file) => file.path)).toEqual(["changed.txt", "kept.txt"]);
  expect(listed[0]).toEqual({ path: "changed.txt", size, mtimeMs, sha256: sha("after, and longer") });
  expect(recorded()).toEqual(["changed.txt", "kept.txt"]);
});

it("goes through a large folder and its records in steps that let others in", async () => {
  const add = sync.store.db.prepare("INSERT INTO files VALUES (?, ?, ?, ?, ?)");
  sync.store.db.exec("BEGIN");
  for (let i = 0; i < 1_500; i++) {
    write(at(`dir/${i}.txt`), "x");
    const { size, mtimeMs } = lstatSync(at(`dir/${i}.txt`));
    add.run(folder.id, `dir/${i}.txt`, size, mtimeMs, sha(String(i)));
  }
  sync.store.db.exec("COMMIT");
  const { walked } = await sync.store.look(folder);
  vi.spyOn(sync.store.walks, "walk").mockResolvedValueOnce(walked);
  const { listed, read, compared } = await turns(async (count) => {
    const look = await sync.store.look(folder), read = count();
    return { read, listed: await sync.store.list(folder, look), compared: count() - read };
  });
  expect(listed.map((file) => [file.path, file.sha256])).toEqual(Array.from({ length: 1_500 }, (_, i) => String(i)).sort().map((i) => [`dir/${i}.txt`, sha(i)]));
  expect(read).toBeGreaterThanOrEqual(1_500);
  expect(compared).toBeGreaterThanOrEqual(1_500);
});

it("forgets thousands of files that are gone in steps that let others in", async () => {
  write(at("kept.txt"), "x");
  const add = sync.store.db.prepare("INSERT INTO files VALUES (?, ?, 1, 1, 'x')");
  sync.store.db.exec("BEGIN");
  for (let i = 0; i < 5_000; i++) add.run(folder.id, `gone/${i}.txt`);
  sync.store.db.exec("COMMIT");
  const left = [5_000];
  let listing = true;
  const look = () => { left.push(recorded().length); if (listing) setImmediate(look); };
  setImmediate(look);
  expect(await paths()).toEqual(["kept.txt"]);
  listing = false;
  expect(recorded()).toEqual(["kept.txt"]);
  expect(Math.max(...[...left, 1].slice(1).map((count, i) => left[i]! - count))).toBeLessThanOrEqual(2_000);
});

it("empties the trash of what expired in steps that let others in, and keeps the entry of a file it cannot remove", async () => {
  const trash = join(home, "data", "sync", "trash"), add = sync.store.db.prepare("INSERT INTO trash (id, folder, path, size, deleted_at) VALUES (?, 'f', 'x', 1, ?)");
  for (let i = 0; i < 20; i++) { add.run(`old-${i}`, 1); writeFileSync(join(trash, `old-${i}`), "x"); }
  add.run("recent", Date.now());
  writeFileSync(join(trash, "recent"), "x");
  add.run("stuck", 1);
  mkdirSync(join(trash, "stuck"));
  const seen = new Set<string>(), entries = () => sync.trash().entries.map(({ id }) => id).sort();
  vi.spyOn(sync.store.walks, "walk").mockResolvedValueOnce({ found: [] });
  const { disk } = await turns(async () => {
    let answered = false;
    const summary = sync.summary().finally(() => { answered = true; });
    while (!answered) {
      expect(readdirSync(trash).sort()).toEqual(entries());
      seen.add(entries().join());
      await nextTurn();
    }
    return summary;
  });
  expect(disk.trashBytes).toBe(2);
  expect(seen.size).toBeGreaterThanOrEqual(20);
  expect(entries()).toEqual(["recent", "stuck"]);
});

it("adds up the sizes of every recorded file in steps that let others in", async () => {
  const add = sync.store.db.prepare("INSERT INTO files VALUES (?, ?, ?, 1, 'x')");
  sync.store.db.exec("BEGIN");
  for (let i = 0; i < 4_500; i++) add.run(["bot-a-t", "bots", folder.id][i % 3]!, `${i}.txt`, i);
  sync.store.db.exec("DELETE FROM files WHERE size BETWEEN 100 AND 200");
  sync.store.db.exec("COMMIT");
  const expected = { pc: 0, bot: 0 };
  for (let i = 0; i < 4_500; i++) if (i < 100 || i > 200) expected[i % 3 === 0 ? "bot" : "pc"] += i;
  const [sum, passed] = await turns(async (count) => [await sync.store.bytesByKind(), count()] as const);
  expect(sum).toEqual(expected);
  expect(passed).toBeGreaterThanOrEqual(2);
});
