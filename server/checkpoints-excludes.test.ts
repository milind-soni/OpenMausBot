import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { MAX_UNTRACKED_FILE_BYTES, changedExclusions, excludedFromMessage, excludedMessage, insideDirSet, oversizedFile } from "./checkpoints-excludes.ts";
import { CHECKPOINTS_DIR, diffWorkingTree, prime, release, snapshot } from "./checkpoints.ts";
import { isKept, keep, keepable, putBack } from "./checkpoints-keep.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const scratch: string[] = [];
afterAll(async () => {
  for (const cwd of scratch) await removeTempDir(cwd);
});
function workspace() {
  const cwd = mkdtempSync(join(tmpdir(), "omb-checkpoint-size-"));
  scratch.push(cwd);
  const bot = `size-test-${scratch.length}`;
  const shadow = join(CHECKPOINTS_DIR, bot, createHash("sha256").update(realpathSync(cwd)).digest("hex").slice(0, 16));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: shadow, encoding: "utf8" }).trim();
  const sparse = (path: string, size = MAX_UNTRACKED_FILE_BYTES + 1) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), "");
    truncateSync(join(cwd, path), size);
  };
  return { cwd, bot, shadow, git, sparse };
}

describe("checkpoint file size excludes", () => {
  it("uses a strict 100 MiB boundary and tolerates missing files", async () => {
    const { cwd, sparse } = workspace();
    sparse("at-limit", MAX_UNTRACKED_FILE_BYTES);
    sparse("above-limit");
    expect(await Promise.all(["at-limit", "above-limit", "missing", "at-limit/child"].map((path) => oversizedFile(cwd, Buffer.from(path))))).toEqual([false, true, false, false]);
  });

  it("excludes extensionless blobs on first and later captures and reconsiders shrinking files", async () => {
    const { cwd, bot, shadow, git, sparse } = workspace();
    writeFileSync(join(cwd, "source.txt"), "source");
    sparse("models/blobs/sha256-first");
    const first = await snapshot(bot, cwd, "first");
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(git("ls-tree", "-r", "--name-only", first!)).toBe("source.txt");
    sparse("models/blobs/sha256-later");
    const later = await snapshot(bot, cwd, "later");
    expect(later).toMatch(/^[0-9a-f]{40}$/);
    expect(later).not.toBe(first);
    expect(git("rev-parse", `${later}^{tree}`)).toBe(git("rev-parse", `${first}^{tree}`));
    expect(readFileSync(join(shadow, ".git/info/exclude"), "utf8")).toContain("/models/blobs/sha256-later\n");
    writeFileSync(join(cwd, "models/blobs/sha256-first"), "now small");
    const next = await snapshot(bot, cwd, "shrunk");
    expect(git("ls-tree", "-r", "--name-only", next!)).toBe("models/blobs/sha256-first\nsource.txt");
    await release(bot, cwd, "drain");
  });

  it.skipIf(process.platform === "win32")("anchors and escapes literal paths without excluding similar files", async () => {
    const { cwd, bot, git, sparse } = workspace();
    const path = "models/[blob]*?#! name";
    sparse(path);
    mkdirSync(join(cwd, "nested/models"), { recursive: true });
    writeFileSync(join(cwd, "nested", path), "small");
    writeFileSync(join(cwd, "models/blob-match#! name"), "small");
    const hash = await snapshot(bot, cwd, "escaped");
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
    expect(git("ls-tree", "-rz", "--name-only", hash!).split("\0").filter(Boolean)).toEqual(["models/blob-match#! name", `nested/${path}`]);
    await release(bot, cwd, "drain");
  });

  it("checks files revealed by removal of a cache tag before staging", async () => {
    const { cwd, bot, sparse, git } = workspace();
    sparse("cache/large");
    writeFileSync(join(cwd, "cache/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55");
    writeFileSync(join(cwd, "cache/source.txt"), "source");
    expect(await snapshot(bot, cwd, "cache")).toMatch(/^[0-9a-f]{40}$/);
    rmSync(join(cwd, "cache/CACHEDIR.TAG"));
    const hash = await snapshot(bot, cwd, "uncached");
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
    expect(git("ls-tree", "-r", "--name-only", hash!)).toBe("cache/source.txt");
    await release(bot, cwd, "drain");
  });

  it("keeps already tracked files when they grow past the limit", async () => {
    const { cwd, bot, shadow, git } = workspace();
    writeFileSync(join(cwd, "tracked"), "small");
    await snapshot(bot, cwd, "small");
    truncateSync(join(cwd, "tracked"), MAX_UNTRACKED_FILE_BYTES + 1);
    const hash = await snapshot(bot, cwd, "grown");
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
    expect(git("cat-file", "-s", `${hash}:tracked`)).toBe(String(MAX_UNTRACKED_FILE_BYTES + 1));
    expect(readFileSync(join(shadow, ".git/info/exclude"), "utf8")).not.toContain("/tracked\n");
    await release(bot, cwd, "drain");
  });

  it("preserves a pre-existing oversized path after it shrinks, including after a restart", async () => {
    const { cwd, bot, sparse } = workspace();
    sparse("existing");
    writeFileSync(join(cwd, "source.txt"), "before");
    const before = await snapshot(bot, cwd, "before", undefined, { pin: "turn" });
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    writeFileSync(join(cwd, "existing"), "shrunk");
    writeFileSync(join(cwd, "source.txt"), "after");
    writeFileSync(join(cwd, "new.txt"), "new");
    const diff = await diffWorkingTree(bot, cwd, before!);
    expect(diff).toEqual({ changed: ["source.txt"], added: ["new.txt"], deleted: [], truncated: 1 });
    expect(keepable(diff!, false)).toBe(false);
    expect(await snapshot(bot, cwd, "later snapshot")).not.toBe(before);
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual(diff);
    vi.resetModules();
    const fresh = await import("./checkpoints-keep.ts");
    expect(await fresh.putBack(bot, "turn", "undo", ["source.txt", "existing", "new.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "existing"), "utf8")).toBe("shrunk");
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("before");
    expect(await fresh.putBack(bot, "undo", "redo", ["source.txt", "existing", "new.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "existing"), "utf8")).toBe("shrunk");
    expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("new");
    await release(bot, cwd, "turn");
  });

  it("keeps Put files back when an omitted file the turn never listed only grows", async () => {
    const { cwd, bot, sparse } = workspace();
    sparse("data.db");
    writeFileSync(join(cwd, "source.txt"), "before");
    const before = await snapshot(bot, cwd, "before");
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    sparse("data.db", MAX_UNTRACKED_FILE_BYTES + 4096);
    writeFileSync(join(cwd, "source.txt"), "after");
    const diff = await diffWorkingTree(bot, cwd, before!);
    expect(diff).toEqual({ changed: ["source.txt"], added: [], deleted: [] });
    expect(keepable(diff!, false)).toBe(true);
    expect(await putBack(bot, "turn", "undo", ["source.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("before");
    expect(statSync(join(cwd, "data.db")).size).toBe(MAX_UNTRACKED_FILE_BYTES + 4096);
    await release(bot, cwd, "drain");
  });

  it("marks new oversized outputs as missing from the settled file list", async () => {
    const { cwd, bot, sparse } = workspace();
    sparse("existing");
    writeFileSync(join(cwd, "source.txt"), "before");
    const before = await snapshot(bot, cwd, "before");
    writeFileSync(join(cwd, "source.txt"), "after");
    const complete = await diffWorkingTree(bot, cwd, before!);
    expect(complete).toEqual({ changed: ["source.txt"], added: [], deleted: [] });
    expect(keepable(complete!, false)).toBe(true);
    sparse("new-output");
    const incomplete = await diffWorkingTree(bot, cwd, before!);
    expect(incomplete).toEqual({ changed: ["source.txt"], added: [], deleted: [], truncated: 1 });
    expect(keepable(incomplete!, false)).toBe(false);
    await release(bot, cwd, "drain");
  });

  // macOS (APFS) and Windows refuse file names that aren't valid UTF-8, so such a file can only exist on Linux.
  it.skipIf(process.platform !== "linux")("preserves non-UTF-8 path bytes in size checks and excludes across captures", async () => {
    const { cwd, bot, shadow, git } = workspace();
    const name = Buffer.from([98, 108, 111, 98, 45, 255, 91, 42, 93, 32]);
    const path = Buffer.concat([Buffer.from(cwd + "/"), name]);
    writeFileSync(path, "");
    truncateSync(path, MAX_UNTRACKED_FILE_BYTES + 1);
    writeFileSync(join(cwd, "blob-�[*] "), "valid UTF-8");
    writeFileSync(join(cwd, "模型.txt"), "source");
    const first = await snapshot(bot, cwd, "raw bytes");
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(git("ls-tree", "-rz", "--name-only", first!).split("\0").filter(Boolean)).toEqual(["blob-�[*] ", "模型.txt"]);
    const exclude = readFileSync(join(shadow, ".git/info/exclude"));
    expect(exclude.includes(Buffer.from([47, 98, 108, 111, 98, 45, 255, 92, 91, 92, 42, 92, 93, 92, 32, 10]))).toBe(true);
    expect(await snapshot(bot, cwd, "unchanged")).toBe(first);
    expect(await keep(bot, cwd, "raw-turn", first!)).toBe(true);
    writeFileSync(path, "small");
    writeFileSync(join(cwd, "blob-�[*] "), "edited UTF-8");
    expect(await diffWorkingTree(bot, cwd, first!)).toEqual({ changed: ["blob-�[*] "], added: [], deleted: [], truncated: 1 });
    expect(await putBack(bot, "raw-turn", "raw-undo", ["blob-�[*] "])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "blob-�[*] "), "utf8")).toBe("valid UTF-8");
    expect(readFileSync(path, "utf8")).toBe("small");
    const next = await snapshot(bot, cwd, "small");
    expect(execFileSync("git", ["ls-tree", "-rz", "--name-only", next!], { cwd: shadow }).includes(name)).toBe(true);
    await release(bot, cwd, "drain");
  });

  it("puts back a deleted file over an oversized replacement and saves that replacement for Undo", async () => {
    const { cwd, bot, git, sparse } = workspace();
    writeFileSync(join(cwd, "file"), "kept contents");
    const before = await snapshot(bot, cwd, "before deletion");
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    rmSync(join(cwd, "file"));
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual({ changed: [], added: [], deleted: ["file"] });
    sparse("file");
    sparse("unrelated");
    const replacementHash = execFileSync("git", ["hash-object", join(cwd, "file")], { encoding: "utf8" }).trim();
    await snapshot(bot, cwd, "replacement excluded");
    expect(await putBack(bot, "turn", "undo", ["file"])).toEqual({ ok: true });
    expect(statSync(join(cwd, "file")).size).toBe(Buffer.byteLength("kept contents"));
    expect(readFileSync(join(cwd, "file"), "utf8")).toBe("kept contents");
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).not.toContain("unrelated");
    expect(await putBack(bot, "undo", "redo", ["file"], { replaceUndo: true, dropSource: true })).toEqual({ ok: true });
    expect(statSync(join(cwd, "file")).size).toBe(MAX_UNTRACKED_FILE_BYTES + 1);
    expect(execFileSync("git", ["hash-object", join(cwd, "file")], { encoding: "utf8" }).trim()).toBe(replacementHash);
    await release(bot, cwd, "drain");
  });

  it("restores the saved Undo contents before retiring its ref when an oversized replacement is untracked", async () => {
    const { cwd, bot, git, sparse } = workspace();
    writeFileSync(join(cwd, "file"), "before turn");
    const before = await snapshot(bot, cwd, "before turn");
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    writeFileSync(join(cwd, "file"), "only saved in Undo");
    expect(await putBack(bot, "turn", "undo", ["file"])).toEqual({ ok: true });
    rmSync(join(cwd, "file"));
    await snapshot(bot, cwd, "absent");
    expect(git("ls-files")).toBe("");
    sparse("file");
    expect(await isKept(bot, "undo")).toBe(true);
    expect(await putBack(bot, "undo", "redo", ["file"], { replaceUndo: true, dropSource: true })).toEqual({ ok: true });
    expect(statSync(join(cwd, "file")).size).toBe(Buffer.byteLength("only saved in Undo"));
    expect(readFileSync(join(cwd, "file"), "utf8")).toBe("only saved in Undo");
    expect(await isKept(bot, "undo")).toBe(false);
    expect(await putBack(bot, "redo", "another-undo", ["file"])).toEqual({ ok: true });
    expect(statSync(join(cwd, "file")).size).toBe(MAX_UNTRACKED_FILE_BYTES + 1);
    await release(bot, cwd, "drain");
  });
});


describe("checkpoint exclusion integrity", () => {
  it("reads legacy and malformed metadata without throwing or losing valid paths", () => {
    const legacy = `Checkpoint-Excluded: ${Buffer.from("626c6f62\nnot-hex\n6\n").toString("base64")}`;
    expect(excludedFromMessage(legacy)).toEqual([{ path: Buffer.from("blob") }]);
    for (const value of ["{}", "null", '[null,12,{}, {"path":"zz"}, {"path":"00"}]']) {
      expect(excludedFromMessage(`Checkpoint-Excluded: ${Buffer.from(value).toString("base64")}`)).toEqual([]);
    }
    expect(excludedFromMessage(`Checkpoint-Excluded: ${Buffer.from("616263").toString("base64")}`)).toEqual([{ path: Buffer.from("abc") }]);
    const entry = { path: Buffer.from([255, 98]), fingerprint: "100:-200:300:400" };
    expect(excludedFromMessage(excludedMessage([entry]))).toEqual([entry]);
    expect(changedExclusions(excludedFromMessage(legacy), [{ path: Buffer.from("blob"), fingerprint: "100:200:300:400" }]).size).toBe(0);
    expect(changedExclusions(excludedFromMessage(legacy), [{ path: Buffer.from("other") }]).size).toBe(2);
  });

  it.each(["deleted", "overwritten", "replaced", "shrunk", "directory"])("tells an old omitted file that is %s, including after another snapshot and restart", async (mode) => {
    const { cwd, bot, git, sparse } = workspace();
    sparse("existing");
    writeFileSync(join(cwd, "source.txt"), "before");
    const before = await snapshot(bot, cwd, "before");
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    const oldStat = lstatSync(join(cwd, "existing"));
    if (mode === "deleted" || mode === "replaced" || mode === "directory") rmSync(join(cwd, "existing"));
    if (mode === "overwritten" || mode === "replaced") {
      sparse("existing");
      utimesSync(join(cwd, "existing"), oldStat.atime, oldStat.mtime);
    }
    if (mode === "shrunk") writeFileSync(join(cwd, "existing"), "small");
    if (mode === "directory") { mkdirSync(join(cwd, "existing")); writeFileSync(join(cwd, "existing/child"), "child"); }
    writeFileSync(join(cwd, "source.txt"), "after");
    const diff = await diffWorkingTree(bot, cwd, before!);
    expect(diff?.changed).toEqual(["source.txt"]);
    // Still omitted and still oversized: left out of the list, so Put files back stays.
    const stillOmitted = mode === "overwritten" || mode === "replaced";
    expect(diff?.truncated).toBe(stillOmitted ? undefined : 1);
    expect(keepable(diff!, false)).toBe(stillOmitted);
    const next = await snapshot(bot, cwd, "next");
    expect(next).not.toBe(before);
    if (mode === "overwritten" || mode === "replaced") expect(git("rev-parse", `${next}^{tree}`)).not.toBe("");
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual(diff);
    vi.resetModules();
    const fresh = await import("./checkpoints.ts");
    expect(await fresh.diffWorkingTree(bot, cwd, before!)).toEqual(diff);
    const restore = await import("./checkpoints-keep.ts");
    expect(await restore.putBack(bot, "turn", "undo", ["existing", "source.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("before");
    if (mode === "deleted") expect(() => lstatSync(join(cwd, "existing"))).toThrow();
    else if (mode === "directory") expect(readFileSync(join(cwd, "existing/child"), "utf8")).toBe("child");
    else expect(lstatSync(join(cwd, "existing")).size).toBe(mode === "shrunk" ? 5 : MAX_UNTRACKED_FILE_BYTES + 1);
    expect(await restore.putBack(bot, "undo", "redo", ["existing", "source.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("after");
    await fresh.release(bot, cwd, "drain");
  });

  it("updates metadata for same-size overwrites without rewriting excludes, and stabilizes across restart", async () => {
    const { cwd, bot, shadow, sparse, git } = workspace();
    sparse("large");
    const first = await snapshot(bot, cwd, "first");
    const exclude = join(shadow, ".git/info/exclude");
    const oldExclude = lstatSync(exclude, { bigint: true });
    const oldFile = lstatSync(join(cwd, "large"));
    sparse("large");
    utimesSync(join(cwd, "large"), oldFile.atime, oldFile.mtime);
    const second = await snapshot(bot, cwd, "rewritten");
    expect(second).not.toBe(first);
    expect(git("rev-parse", `${second}^{tree}`)).toBe(git("rev-parse", `${first}^{tree}`));
    expect(lstatSync(exclude, { bigint: true }).mtimeNs).toBe(oldExclude.mtimeNs);
    expect(await snapshot(bot, cwd, "stable")).toBe(second);
    vi.resetModules();
    const fresh = await import("./checkpoints.ts");
    expect(await fresh.snapshot(bot, cwd, "restart")).toBe(second);
    expect(await fresh.snapshot(bot, cwd, "stable again")).toBe(second);
    expect(await fresh.prime(bot, cwd)).toBe(true);
    expect(await fresh.diffWorkingTree(bot, cwd, second!)).toEqual({ changed: [], added: [], deleted: [] });
    writeFileSync(join(cwd, "large"), "small");
    expect((await fresh.diffWorkingTree(bot, cwd, second!))?.truncated).toBe(1);
    // The shrunken copy is staged now, so the regrown file is listed against the omission, not omitted beside it.
    sparse("large");
    expect((await fresh.diffWorkingTree(bot, cwd, second!))?.truncated).toBe(1);
    await fresh.release(bot, cwd, "drain");
  });

  it.skipIf(process.platform === "win32")("lets Git handle CR/LF names while other oversized files stay omitted", async () => {
    const { cwd, bot, shadow, git, sparse } = workspace();
    const names = ["cr\rname", "lf\nname"];
    for (const name of names) sparse(name);
    sparse("ordinary-large");
    writeFileSync(join(cwd, "source.txt"), "before");
    const before = await snapshot(bot, cwd, "unnameable");
    expect(before).toMatch(/^[0-9a-f]{40}$/);
    expect(git("ls-tree", "-rz", "--name-only", before!).split("\0").filter(Boolean)).toEqual([...names, "source.txt"]);
    expect(excludedFromMessage(git("show", "-s", "--format=%b", before!)).map(({ path }) => path.toString())).toEqual(["ordinary-large"]);
    const excludes = readFileSync(join(shadow, ".git/info/exclude"), "utf8");
    for (const name of names) expect(excludes).not.toContain(`/${name}\n`);
    expect(await prime(bot, cwd)).toBe(true);
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    writeFileSync(join(cwd, names[0]!), "changed");
    writeFileSync(join(cwd, "source.txt"), "after");
    const diff = await diffWorkingTree(bot, cwd, before!);
    expect(diff?.changed).toContain(names[0]);
    expect(keepable(diff!, false)).toBe(false);
    expect(await putBack(bot, "turn", "undo", ["source.txt", ...names])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, names[0]!), "utf8")).toBe("changed");
    expect(await putBack(bot, "undo", "redo", ["source.txt", ...names])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("after");
    await release(bot, cwd, "drain");
  });

  it("records only real omissions when gitignore negation overrides info/exclude, across Undo and Redo", async () => {
    const { cwd, bot, git, sparse } = workspace();
    sparse("included");
    sparse("omitted");
    writeFileSync(join(cwd, ".gitignore"), "!included\n");
    writeFileSync(join(cwd, "source.txt"), "before");
    const before = await snapshot(bot, cwd, "negated");
    expect(before).toMatch(/^[0-9a-f]{40}$/);
    expect(git("cat-file", "-s", `${before}:included`)).toBe(String(MAX_UNTRACKED_FILE_BYTES + 1));
    expect(excludedFromMessage(git("show", "-s", "--format=%b", before!)).map(({ path }) => path.toString())).toEqual(["omitted"]);
    expect(await snapshot(bot, cwd, "same")).toBe(before);
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    writeFileSync(join(cwd, "included"), "small");
    writeFileSync(join(cwd, "source.txt"), "after");
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual({ changed: ["included", "source.txt"], added: [], deleted: [] });
    expect(await putBack(bot, "turn", "undo", ["included", "source.txt"])).toEqual({ ok: true });
    expect(statSync(join(cwd, "included")).size).toBe(MAX_UNTRACKED_FILE_BYTES + 1);
    expect(await putBack(bot, "undo", "redo", ["included", "source.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "included"), "utf8")).toBe("small");
    expect(statSync(join(cwd, "omitted")).size).toBe(MAX_UNTRACKED_FILE_BYTES + 1);
    vi.resetModules();
    const fresh = await import("./checkpoints.ts");
    const stable = await fresh.snapshot(bot, cwd, "restart");
    expect(excludedFromMessage(git("show", "-s", "--format=%b", stable!)).map(({ path }) => path.toString())).toEqual(["omitted"]);
    expect(await fresh.snapshot(bot, cwd, "stable")).toBe(stable);
    await fresh.release(bot, cwd, "drain");
  });
});


it("reconciles an old omission when a new gitignore negation stages it", async () => {
  const { cwd, bot, sparse, git } = workspace();
  sparse("large");
  writeFileSync(join(cwd, "source.txt"), "before");
  const before = await snapshot(bot, cwd, "omitted");
  expect(await keep(bot, cwd, "turn", before!)).toBe(true);
  writeFileSync(join(cwd, ".gitignore"), "!large\n");
  writeFileSync(join(cwd, "source.txt"), "after");
  const diff = await diffWorkingTree(bot, cwd, before!);
  expect(diff).toEqual({ changed: ["source.txt"], added: [".gitignore"], deleted: [], truncated: 1 });
  expect(keepable(diff!, false)).toBe(false);
  const next = await snapshot(bot, cwd, "included");
  expect(excludedFromMessage(git("show", "-s", "--format=%b", next!))).toEqual([]);
  expect(git("cat-file", "-s", `${next}:large`)).toBe(String(MAX_UNTRACKED_FILE_BYTES + 1));
  expect(await snapshot(bot, cwd, "stable")).toBe(next);
  expect(await putBack(bot, "turn", "undo", ["large", "source.txt"])).toEqual({ ok: true });
  expect(statSync(join(cwd, "large")).size).toBe(MAX_UNTRACKED_FILE_BYTES + 1);
  expect(await putBack(bot, "undo", "redo", ["large", "source.txt"])).toEqual({ ok: true });
  expect(statSync(join(cwd, "large")).size).toBe(MAX_UNTRACKED_FILE_BYTES + 1);
  await release(bot, cwd, "drain");
});

it("excludes CACHEDIR.TAG descendants from size-omission metadata across restart until tag removal", async () => {
  const { cwd, bot, shadow, sparse, git } = workspace();
  mkdirSync(join(cwd, "cache"), { recursive: true });
  writeFileSync(join(cwd, "cache/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
  writeFileSync(join(cwd, "source.txt"), "before");
  const before = await snapshot(bot, cwd, "before");
  expect(before).toMatch(/^[0-9a-f]{40}$/);
  expect(await keep(bot, cwd, "turn", before!)).toBe(true);
  sparse("cache/blob");
  writeFileSync(join(cwd, "source.txt"), "after");
  const warmDiff = await diffWorkingTree(bot, cwd, before!);
  expect(warmDiff).toEqual({ changed: ["source.txt"], added: [], deleted: [] });
  expect(keepable(warmDiff!, false)).toBe(true);
  vi.resetModules();
  const fresh = await import("./checkpoints.ts");
  const coldDiff = await fresh.diffWorkingTree(bot, cwd, before!);
  expect(coldDiff).toEqual({ changed: ["source.txt"], added: [], deleted: [] });
  expect(keepable(coldDiff!, false)).toBe(true);
  const afterRestart = await fresh.snapshot(bot, cwd, "after-restart");
  expect(excludedFromMessage(git("show", "-s", "--format=%b", afterRestart!))).toEqual([]);
  const excludes = readFileSync(join(shadow, ".git/info/exclude"), "utf8");
  expect(excludes).toContain("/cache/\n");
  expect(excludes).not.toContain("/cache/blob\n");
  rmSync(join(cwd, "cache/CACHEDIR.TAG"));
  const untagged = await fresh.snapshot(bot, cwd, "untagged");
  expect(excludedFromMessage(git("show", "-s", "--format=%b", untagged!)).map(({ path }) => path.toString())).toEqual(["cache/blob"]);
  expect(readFileSync(join(shadow, ".git/info/exclude"), "utf8")).toContain("/cache/blob\n");
  await fresh.release(bot, cwd, "drain");
});

it("streams Checkpoint-Excluded commit metadata larger than 16 MiB without failing readHead or putBack", async () => {
  const { cwd, bot, shadow, git } = workspace();
  writeFileSync(join(cwd, "source.txt"), "before");
  const initial = await snapshot(bot, cwd, "initial");
  expect(initial).toMatch(/^[0-9a-f]{40}$/);
  const base = git("rev-list", "--max-parents=0", "HEAD");
  const tree = git("rev-parse", `${initial}^{tree}`);
  const entries = Array.from({ length: 85_000 }, (_, i) => ({
    path: Buffer.from(`dir-${String(i % 100).padStart(2, "0")}/oversized-artifact-${String(i).padStart(6, "0")}.bin`),
    fingerprint: "104857601:1700000000000000000:1700000000000000000:12345",
  }));
  const body = `large-meta${excludedMessage(entries)}`;
  expect(Buffer.byteLength(body)).toBeGreaterThan(16 * 1024 * 1024);
  const largeCommit = execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit-tree", tree, "-p", base, "-F", "-"], { cwd: shadow, input: body, encoding: "utf8" }).trim();
  git("update-ref", "HEAD", largeCommit);
  expect(await keep(bot, cwd, "large-turn", largeCommit)).toBe(true);
  writeFileSync(join(cwd, "source.txt"), "after");
  const diff = await diffWorkingTree(bot, cwd, largeCommit);
  expect(diff?.changed).toEqual(["source.txt"]);
  expect(diff?.truncated).toBe(entries.length);
  expect(await putBack(bot, "large-turn", "large-undo", ["source.txt"])).toEqual({ ok: true });
  expect(readFileSync(join(cwd, "source.txt"), "utf8")).toBe("before");
  const next = await snapshot(bot, cwd, "after-large");
  expect(next).toMatch(/^[0-9a-f]{40}$/);
  await release(bot, cwd, "drain");
});

it("matches cached directory ancestors by byte-exact trailing-slash lookup", () => {
  const inCache = insideDirSet([Buffer.from("cache/"), Buffer.from("a/b/")]);
  expect(inCache(Buffer.from("cache/blob"))).toBe(true);
  expect(inCache(Buffer.from("cache/nested/blob"))).toBe(true);
  expect(inCache(Buffer.concat([Buffer.from("a/b/raw-"), Buffer.from([0xff])]))).toBe(true);
  expect(inCache(Buffer.from("cache/"))).toBe(false);
  expect(inCache(Buffer.from("cache2/blob"))).toBe(false);
  expect(inCache(Buffer.from("blob"))).toBe(false);
});

it.skipIf(process.platform === "win32")("does not traverse a symlinked ancestor outside the workspace when rechecking remembered paths", async () => {
  const { cwd, bot, sparse, git } = workspace();
  const outside = mkdtempSync(join(tmpdir(), "omb-checkpoint-outside-"));
  scratch.push(outside);
  writeFileSync(join(outside, "big.bin"), "");
  truncateSync(join(outside, "big.bin"), MAX_UNTRACKED_FILE_BYTES + 1);
  sparse("sub/big.bin");
  writeFileSync(join(cwd, "source.txt"), "before");
  const first = await snapshot(bot, cwd, "before-link");
  expect(excludedFromMessage(git("show", "-s", "--format=%b", first!)).map(({ path }) => path.toString())).toEqual(["sub/big.bin"]);
  rmSync(join(cwd, "sub"), { recursive: true, force: true });
  symlinkSync(outside, join(cwd, "sub"));
  const second = await snapshot(bot, cwd, "after-link");
  expect(excludedFromMessage(git("show", "-s", "--format=%b", second!))).toEqual([]);
  await release(bot, cwd, "drain");
});
