import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FILE_EDIT_LIMITS } from "../shared/file-edit.ts";
import { createFileEdits, type FileEdits } from "./file-edits.ts";
import { omittedAsTeamPrivate } from "./workspace-backup-team-private.ts";

let root: string;
let workspace: string;
let dataDir: string;
let clock = 1_000;
const now = () => (clock += 1_000);
const edits = (): FileEdits => createFileEdits({ dir: dataDir, now });
const thread = "t_1";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-file-edits-"));
  workspace = join(root, "workspace");
  dataDir = join(root, "data", "file-edits");
  mkdirSync(workspace, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function file(name: string, content: string | Buffer): string {
  const path = join(workspace, name);
  writeFileSync(path, content);
  return path;
}

async function rejection(work: Promise<unknown>): Promise<{ status?: number; code?: string }> {
  try {
    await work;
  } catch (error) {
    return error as { status?: number; code?: string };
  }
  throw new Error("expected a refusal");
}

describe("hand edits of a bot's file", () => {
  it("writes the bot's own file in place and keeps what it replaced as an earlier version", async () => {
    const path = file("report.md", "# Report\n\nRevenue rose.\n");
    const store = edits();
    const opened = await store.open(thread, path, [workspace]);
    expect(opened).toMatchObject({ text: "# Report\n\nRevenue rose.\n", versions: [] });

    const saved = await store.save({ threadId: thread, target: path, roots: [workspace], text: "# Report\n\nRevenue rose 12%.\n", base: opened.sha, force: false });
    expect(readFileSync(path, "utf8")).toBe("# Report\n\nRevenue rose 12%.\n");
    expect(saved.versions.map((version) => version.by)).toEqual(["you", "before"]);
    expect(saved.versions[0]!.sha).toBe(saved.sha);

    const before = await store.version(thread, path, [workspace], saved.versions[1]!.id);
    expect(before.text).toBe("# Report\n\nRevenue rose.\n");

    const restored = await store.save({ threadId: thread, target: path, roots: [workspace], text: before.text, base: saved.sha, force: false });
    expect(readFileSync(path, "utf8")).toBe("# Report\n\nRevenue rose.\n");
    expect(restored.versions.map((version) => version.by)).toEqual(["you", "you", "before"]);
  });

  it("refuses to save over a file that changed since the person opened it, unless they save theirs over it", async () => {
    const path = file("notes.md", "one\n");
    const store = edits();
    const { sha } = await store.open(thread, path, [workspace]);
    writeFileSync(path, "the bot wrote this meanwhile\n");
    expect(await rejection(store.save({ threadId: thread, target: path, roots: [workspace], text: "mine\n", base: sha, force: false }))).toMatchObject({ status: 409, code: "file_changed" });
    expect(readFileSync(path, "utf8")).toBe("the bot wrote this meanwhile\n");

    const forced = await store.save({ threadId: thread, target: path, roots: [workspace], text: "mine\n", base: sha, force: true });
    expect(readFileSync(path, "utf8")).toBe("mine\n");
    // The bot's write it replaced is kept, so nothing is lost.
    expect((await store.version(thread, path, [workspace], forced.versions[1]!.id)).text).toBe("the bot wrote this meanwhile\n");
  });

  it("refuses a save when the bot rewrites the file after the save read it, and keeps the bot's text", async () => {
    const path = file("busy.md", "one\n");
    let botWrites = false;
    // The clock is read while the save keeps the version it replaces: after it read the file, before it writes it.
    const store = createFileEdits({ dir: dataDir, now: () => { if (botWrites) writeFileSync(path, "the bot wrote this meanwhile\n"); return now(); } });
    const { sha } = await store.open(thread, path, [workspace]);
    botWrites = true;
    expect(await rejection(store.save({ threadId: thread, target: path, roots: [workspace], text: "mine\n", base: sha, force: false }))).toMatchObject({ status: 409, code: "file_changed" });
    expect(readFileSync(path, "utf8")).toBe("the bot wrote this meanwhile\n");
  });

  it("finishes keeping the version and telling the bot when a save wrote the file but failed after it", async () => {
    const path = file("half.md", "one\n");
    let failOnce = false;
    // The clock is read while the save keeps its records; fail the first record kept after the file was written.
    const store = createFileEdits({ dir: dataDir, now: () => {
      if (failOnce && readFileSync(path, "utf8") === "mine\n") { failOnce = false; throw new Error("disk full"); }
      return now();
    } });
    const { sha } = await store.open(thread, path, [workspace]);
    failOnce = true;
    await expect(store.save({ threadId: thread, target: path, roots: [workspace], text: "mine\n", base: sha, force: false })).rejects.toThrow("disk full");
    expect(readFileSync(path, "utf8")).toBe("mine\n");

    // The person's retry meets the file they wrote, and saves theirs anyway.
    expect(await rejection(store.save({ threadId: thread, target: path, roots: [workspace], text: "mine\n", base: sha, force: false }))).toMatchObject({ status: 409 });
    const retried = await store.save({ threadId: thread, target: path, roots: [workspace], text: "mine\n", base: sha, force: true });
    expect(retried.versions.map((version) => version.by)).toEqual(["you", "before"]);
    expect(retried.versions[0]!.sha).toBe(retried.sha);
    expect(store.untoldBlock(thread)?.block).toContain(path);

    // A save of the same text again keeps no second copy.
    expect((await store.save({ threadId: thread, target: path, roots: [workspace], text: "mine\n", base: retried.sha, force: false })).versions).toHaveLength(2);
  });

  it("keeps nothing for a conversation deleted while its save was writing the file", async () => {
    const path = file("gone.md", "one\n");
    let deleted = false, deleting = false;
    // The clock is read just before the save writes the file: the conversation is deleted then, and its folder removed.
    const store = createFileEdits({ dir: dataDir, alive: () => !deleted, now: () => {
      if (deleting) { deleting = false; deleted = true; setImmediate(() => rmSync(join(dataDir, thread), { recursive: true, force: true })); }
      return now();
    } });
    const { sha } = await store.open(thread, path, [workspace]);
    deleting = true;
    await store.save({ threadId: thread, target: path, roots: [workspace], text: "mine\n", base: sha, force: false }).catch(() => undefined);
    await new Promise((done) => setImmediate(done));
    expect(readdirSync(dataDir)).toEqual([]);
    expect(await rejection(store.save({ threadId: thread, target: path, roots: [workspace], text: "again\n", base: sha, force: true }))).toMatchObject({ status: 404 });
  });

  it("lets only one of two saves from the same starting point through", async () => {
    const path = file("race.md", "start\n");
    const store = edits();
    const { sha } = await store.open(thread, path, [workspace]);
    const results = await Promise.allSettled([
      store.save({ threadId: thread, target: path, roots: [workspace], text: "first\n", base: sha, force: false }),
      store.save({ threadId: thread, target: path, roots: [workspace], text: "second\n", base: sha, force: false }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { status: 409, code: "file_changed" } });
    expect(["first\n", "second\n"]).toContain(readFileSync(path, "utf8"));
  });

  it("never lets a reader see the file empty or half written while a save replaces it", async () => {
    const before = "a".repeat(FILE_EDIT_LIMITS.bytes - 16), after = "b".repeat(FILE_EDIT_LIMITS.bytes - 16);
    const path = file("big.md", before);
    const store = edits();
    const { sha } = await store.open(thread, path, [workspace]);
    let saving = true;
    const seen = new Set<string>();
    const reading = Array.from({ length: 4 }, async () => {
      while (saving) {
        const text = await readFile(path, "utf8").catch(() => before);
        seen.add(text === before ? "before" : text === after ? "after" : `torn at ${text.length}`);
      }
    });
    // Windows refuses to rename over a file other readers hold open the whole time; then the save fails and nothing changes.
    const saved = await store.save({ threadId: thread, target: path, roots: [workspace], text: after, base: sha, force: false })
      .then(() => true, (error: NodeJS.ErrnoException) => { if (process.platform !== "win32") throw error; return false; })
      .finally(() => { saving = false; });
    await Promise.all(reading);
    expect([...seen].filter((each) => each.startsWith("torn"))).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(saved ? after : before);
    expect(readdirSync(workspace)).toEqual(["big.md"]);
  });

  it.skipIf(process.platform === "win32")("keeps the file's own permissions, whatever the server's umask", async () => {
    const path = file("shared.md", "shared\n");
    chmodSync(path, 0o664);
    // A worker thread can't change the umask, so the save runs in its own process.
    const script = `
      import { createFileEdits } from ${JSON.stringify(new URL("./file-edits.ts", import.meta.url).href)};
      process.umask(0o022);
      const [path, workspace, dir] = process.argv.slice(1);
      const store = createFileEdits({ dir });
      const { sha } = await store.open("t_1", path, [workspace]);
      await store.save({ threadId: "t_1", target: path, roots: [workspace], text: "still shared\\n", base: sha, force: false });
    `;
    const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, path, workspace, dataDir], { encoding: "utf8", timeout: 20_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("still shared\n");
    expect(statSync(path).mode & 0o777).toBe(0o664);
  });

  it("saves a file whose name is as long as the folder allows", async () => {
    const path = file(`${"a".repeat(240)}.md`, "long\n");
    const store = edits();
    const { sha } = await store.open(thread, path, [workspace]);
    await store.save({ threadId: thread, target: path, roots: [workspace], text: "longer\n", base: sha, force: false });
    expect(readFileSync(path, "utf8")).toBe("longer\n");
  });

  it("keeps Windows line ends and a byte-order mark exactly as the text carries them", async () => {
    const path = file("windows.md", Buffer.from("﻿line one\r\nline two\r\n", "utf8"));
    const store = edits();
    const opened = await store.open(thread, path, [workspace]);
    expect(opened.text).toBe("﻿line one\r\nline two\r\n");
    await store.save({ threadId: thread, target: path, roots: [workspace], text: "﻿line one\r\nline 2\r\n", base: opened.sha, force: false });
    expect(readFileSync(path)).toEqual(Buffer.from("﻿line one\r\nline 2\r\n", "utf8"));
  });

  it("refuses files it can't edit safely: outside the bot's folders, not text, the wrong kind, or too large", async () => {
    const store = edits();
    const outside = join(root, "elsewhere.md");
    writeFileSync(outside, "secret plans\n");
    expect(await rejection(store.open(thread, outside, [workspace]))).toMatchObject({ status: 403, code: "outside_workspace" });
    expect(await rejection(store.save({ threadId: thread, target: outside, roots: [workspace], text: "x", base: "", force: true }))).toMatchObject({ status: 403 });
    expect(readFileSync(outside, "utf8")).toBe("secret plans\n");

    expect(await rejection(store.open(thread, file("latin.md", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])), [workspace]))).toMatchObject({ status: 415, code: "not_text" });
    expect(await rejection(store.open(thread, file("script.sh", "echo hi\n"), [workspace]))).toMatchObject({ status: 415, code: "not_editable" });
    expect(await rejection(store.open(thread, file("huge.md", "x".repeat(FILE_EDIT_LIMITS.bytes + 1)), [workspace]))).toMatchObject({ status: 413 });

    const small = file("small.md", "ok\n");
    const { sha } = await store.open(thread, small, [workspace]);
    expect(await rejection(store.save({ threadId: thread, target: small, roots: [workspace], text: "x".repeat(FILE_EDIT_LIMITS.bytes + 1), base: sha, force: false }))).toMatchObject({ status: 413 });
    expect(readFileSync(small, "utf8")).toBe("ok\n");
    expect(await rejection(store.version(thread, small, [workspace], "../../untold"))).toMatchObject({ status: 404, code: "no_version" });
  });

  it("tells the bot about a hand edit on the conversation's next send, once, and after a restart too", async () => {
    const path = file("plan.md", "draft\n");
    const first = edits();
    const { sha } = await first.open(thread, path, [workspace]);
    await first.save({ threadId: thread, target: path, roots: [workspace], text: "final\n", base: sha, force: false });
    expect(first.untoldBlock("t_other")).toBeNull();

    const restarted = edits();
    const told = restarted.untoldBlock(thread);
    expect(told?.block).toContain("edited these files by hand");
    expect(told?.block).toContain(path);
    expect((await restarted.open(thread, path, [workspace])).versions).toHaveLength(2);

    // A save that lands after the note was made, but before its send was accepted, is still told next time.
    const latest = await restarted.open(thread, path, [workspace]);
    await restarted.save({ threadId: thread, target: path, roots: [workspace], text: "final, really\n", base: latest.sha, force: false });
    told!.deliver();
    expect(restarted.untoldBlock(thread)?.block).toContain(path);
    restarted.untoldBlock(thread)!.deliver();
    expect(restarted.untoldBlock(thread)).toBeNull();
    expect(edits().untoldBlock(thread)).toBeNull();
  });

  it("never fails a send the bot already accepted when the note can't be marked as told", async () => {
    const path = file("plan.md", "draft\n");
    const store = edits();
    const { sha } = await store.open(thread, path, [workspace]);
    await store.save({ threadId: thread, target: path, roots: [workspace], text: "final\n", base: sha, force: false });
    const told = store.untoldBlock(thread)!;
    // Something in the way of the note's file: marking it told fails, and the note waits for the next send.
    const untold = join(dataDir, thread, "untold.json");
    rmSync(untold);
    mkdirSync(untold);
    writeFileSync(join(untold, "in-the-way"), "");
    expect(() => told.deliver()).not.toThrow();
  });

  it("still tells the bot about a save made in the same millisecond as the one its last note named", async () => {
    const path = file("fast.md", "one\n");
    const store = createFileEdits({ dir: dataDir, now: () => 1_000 });
    const { sha } = await store.open(thread, path, [workspace]);
    const saved = await store.save({ threadId: thread, target: path, roots: [workspace], text: "two\n", base: sha, force: false });
    const told = store.untoldBlock(thread)!;
    await store.save({ threadId: thread, target: path, roots: [workspace], text: "three\n", base: saved.sha, force: false });
    told.deliver();
    expect(store.untoldBlock(thread)?.block).toContain(path);
  });

  it("keeps at most the limit of earlier versions and deletes the oldest ones' text", async () => {
    const path = file("long.md", "v0\n");
    const store = edits();
    let { sha } = await store.open(thread, path, [workspace]);
    for (let index = 1; index <= FILE_EDIT_LIMITS.versions + 5; index += 1) {
      ({ sha } = await store.save({ threadId: thread, target: path, roots: [workspace], text: `v${index}\n`, base: sha, force: false }));
    }
    const { versions } = await store.open(thread, path, [workspace]);
    expect(versions).toHaveLength(FILE_EDIT_LIMITS.versions);
    const folder = readdirSync(join(dataDir, thread)).find((name) => name !== "untold.json")!;
    expect(readdirSync(join(dataDir, thread, folder)).filter((name) => name.endsWith(".bin"))).toHaveLength(FILE_EDIT_LIMITS.versions);
    expect(await rejection(store.version(thread, path, [workspace], "missing"))).toMatchObject({ status: 404 });
  });

  it("keeps each conversation's versions under its own id, where a Team Cloud's private backup leaves them out", async () => {
    const path = file("shared.md", "start\n");
    const store = edits();
    const { sha } = await store.open("t_mine", path, [workspace]);
    await store.save({ threadId: "t_mine", target: path, roots: [workspace], text: "mine\n", base: sha, force: false });
    expect((await store.open("t_other", path, [workspace])).versions).toEqual([]);
    expect(store.untoldBlock("t_other")).toBeNull();
    expect(readdirSync(dataDir)).toEqual(["t_mine"]);
    const kept = readdirSync(join(dataDir, "t_mine"), { recursive: true }).map((name) => `file-edits/t_mine/${String(name).replaceAll("\\", "/")}`);
    const privacy = { threads: new Set(["t_mine"]), bots: new Set<string>(), attachments: new Set<string>() };
    expect(kept.length).toBeGreaterThan(2);
    expect(kept.every((name) => omittedAsTeamPrivate(name, privacy))).toBe(true);
    expect(await rejection(store.open("../escape", path, [workspace]))).toMatchObject({ status: 400 });
  });
});
