import { once } from "node:events";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { walkAll } from "./cloud-sync-store.ts";
import { createWalkThread, type WalkAsk } from "./cloud-sync-walk-thread.ts";

const windows = process.platform === "win32";
const here = vi.fn((ask: WalkAsk) => walkAll(ask));
const threads: Array<ReturnType<typeof createWalkThread>> = [];
let home: string;
const walker = (idleMs?: number) => {
  const thread = createWalkThread(here, idleMs);
  threads.push(thread);
  return thread;
};
const file = (path: string, text = "x") => {
  mkdirSync(join(home, path, ".."), { recursive: true });
  writeFileSync(join(home, path), text);
};
const files = (path: string): WalkAsk => ({ kind: "files", root: join(home, path) });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omb-sync-walks-"));
  here.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const thread of threads.splice(0)) thread.close();
  rmSync(home, { recursive: true, force: true });
});

it("meets the same files in the same order as the walk on the calling thread", async () => {
  for (const name of ["b.txt", "B.txt.md", "a.txt", "a/z.txt", "a/b/c/deep.txt", "a b/c.txt", "é.txt", "Zoë/ü.txt", "10.txt", "9.txt"]) file(`folder/${name}`, name);
  for (const name of ["node_modules/x.js", "a/.git/HEAD", ".DS_Store", "a/half.part", "cafe\u0301.txt", ...(windows ? [] : ["back\\slash.txt"])]) file(`folder/${name}`);
  mkdirSync(join(home, "folder", "empty", "inside"), { recursive: true });
  linkSync(join(home, "folder", "b.txt"), join(home, "outside.txt"));
  symlinkSync(join(home, "folder", "a"), join(home, "folder", "linked"), "junction");
  if (!windows) symlinkSync(join(home, "folder", "a.txt"), join(home, "folder", "linked.txt"));
  for (let i = 0; i < 2_100; i++) file(`folder/many/${i}.md`);
  const expected = walkAll(files("folder"));
  expect(expected.found.map((entry) => (entry as { path: string }).path).filter((path) => !path.startsWith("many/")))
    .toEqual(["10.txt", "9.txt", "B.txt.md", "Zoë/ü.txt", "a/b/c/deep.txt", "a/z.txt", "a b/c.txt", "a.txt", "é.txt"]);
  expect(expected.found).toHaveLength(2_109);
  expect(await walker().walk(files("folder"))).toEqual(expected);
  expect(await walker().walk(files("not there"))).toEqual({ found: [] });
  expect(here).not.toHaveBeenCalled();
});

it("meets the same bot folders in the same order as the walk on the calling thread", async () => {
  for (const path of ["b/t/x.md", "a/t2/deep/x.md", "a/t/x.md", "a/no id!/x.md", "a-b/c/x.md", "C/t/x.md", "a/skipped/node_modules/x.js"]) file(`bots/${path}`);
  mkdirSync(join(home, "bots", "a", "empty"), { recursive: true });
  file("bots/loose.txt");
  const ask: WalkAsk = { kind: "folders", root: join(home, "bots") };
  const expected = walkAll(ask);
  expect(expected.found.map((folder) => (folder as { id: string }).id)).toEqual(["bot-C-t", "bot-a-t", "bot-a-t2", "bot-a-b-c", "bot-b-t"]);
  expect(await walker().walk(ask)).toEqual(expected);
  expect(here).not.toHaveBeenCalled();
});

it.skipIf(windows || process.getuid?.() === 0)("tells an error with what was met before it", async () => {
  file("folder/a.txt");
  file("folder/b/hidden.txt");
  file("folder/c.txt");
  chmodSync(join(home, "folder", "b"), 0o000);
  try {
    const walked = await walker().walk(files("folder"));
    expect(walked).toMatchObject({ found: [{ path: "a.txt" }], failed: { code: "EACCES" } });
    expect(walked).toEqual(walkAll(files("folder")));
  } finally { chmodSync(join(home, "folder", "b"), 0o700); }
});

it("walks one folder at a time, and a walk that has not begun answers everyone who asks for it", async () => {
  file("one/a.txt");
  file("two/b.txt");
  const asked = vi.spyOn(Worker.prototype, "postMessage"), thread = walker();
  const begun = thread.walk(files("one")), waiting = thread.walk(files("one")), same = thread.walk(files("one"));
  const other = thread.walk(files("two")), folders = thread.walk({ ...files("one"), kind: "folders" });
  expect(waiting).not.toBe(begun);
  expect(same).toBe(waiting);
  expect(asked).toHaveBeenCalledTimes(1);
  await begun;
  expect(asked).toHaveBeenCalledTimes(2);
  await waiting;
  expect(asked).toHaveBeenCalledTimes(3);
  await Promise.all([other, folders]);
  expect(asked.mock.calls.map(([ask]) => ask)).toEqual([files("one"), files("one"), files("two"), { ...files("one"), kind: "folders" }]);
});

it("walks on the calling thread when its thread ends without an answer or cannot be asked, and has a thread again after", async () => {
  file("folder/a.txt");
  const expected = walkAll(files("folder")), thread = walker();
  const asked = vi.spyOn(Worker.prototype, "postMessage"), warned = vi.spyOn(console, "warn").mockReturnValue();
  asked.mockImplementationOnce(function (this: Worker) { void this.terminate(); });
  expect(await Promise.all([thread.walk(files("folder")), thread.walk(files("folder"))])).toEqual([expected, expected]);
  expect(here).toHaveBeenCalledTimes(1);
  asked.mockImplementationOnce(() => { throw new Error("no thread"); });
  expect(await thread.walk(files("folder"))).toEqual(expected);
  expect(here).toHaveBeenCalledTimes(2);
  expect(warned.mock.calls).toEqual([[expect.stringContaining("ended with code")], [expect.stringContaining("no thread")]]);
  expect(await thread.walk(files("folder"))).toEqual(expected);
  expect(here).toHaveBeenCalledTimes(2);
});

it("ends its thread once nobody asked for a while, and starts another for the next walk", async () => {
  file("folder/a.txt");
  const asked = vi.spyOn(Worker.prototype, "postMessage"), thread = walker(1);
  await thread.walk(files("folder"));
  await once(asked.mock.contexts[0] as Worker, "exit");
  expect(await thread.walk(files("folder"))).toEqual(walkAll(files("folder")));
  expect(asked.mock.contexts[1]).not.toBe(asked.mock.contexts[0]);
  expect(here).not.toHaveBeenCalled();
});

it("answers nobody once closed, and does not walk on the calling thread instead", async () => {
  file("folder/a.txt");
  const thread = walker(), unanswered = Promise.allSettled([thread.walk(files("folder")), thread.walk(files("folder"))]);
  thread.close();
  expect((await unanswered).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  await expect(thread.walk(files("folder"))).rejects.toThrow();
  expect(here).not.toHaveBeenCalled();
});

it("is part of the server's bundle", () => {
  const script = readFileSync(new URL("../scripts/bundle-server.mjs", import.meta.url), "utf8");
  expect(/const ENTRY_POINTS = \[([\s\S]*?)\];/.exec(script)?.[1]).toContain('"cloud-sync-walk.worker.ts"');
});
