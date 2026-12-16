import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_UNTRACKED_FILE_BYTES, checkpointExcludes } from "./checkpoints-excludes.ts";
import { CHECKPOINTS_DIR, diffWorkingTree, release, snapshot } from "./checkpoints.ts";
import { isKept, keep, putBack } from "./checkpoints-keep.ts";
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
  it("uses a strict 100 MiB boundary and tolerates missing files", () => {
    const { cwd, sparse } = workspace();
    sparse("at-limit", MAX_UNTRACKED_FILE_BYTES);
    sparse("above-limit");
    expect(checkpointExcludes(cwd, "", "at-limit\0above-limit\0missing\0")).toEqual(["above-limit"]);
  });

  it("excludes extensionless blobs on first and later captures and reconsiders shrinking files", async () => {
    const { cwd, bot, shadow, git, sparse } = workspace();
    writeFileSync(join(cwd, "source.txt"), "source");
    sparse("models/blobs/sha256-first");
    const first = await snapshot(bot, cwd, "first");
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(git("ls-tree", "-r", "--name-only", first!)).toBe("source.txt");
    sparse("models/blobs/sha256-later");
    expect(await snapshot(bot, cwd, "later")).toBe(first);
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
