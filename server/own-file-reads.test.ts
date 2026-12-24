import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { acpReadPaths, archiveReadPaths, carriedUploads, ownReadRoots, readOnlyPaths, readToolPaths, readsOwnFiles } from "./own-file-reads.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A data folder with Iris's own folder, a conversation folder, her SOUL.md and another bot's folder. */
function dataFolder() {
  const data = mkdtempSync(join(tmpdir(), "omb-own-reads-"));
  dirs.push(data);
  const own = join(data, "workspaces", "iris"), conversation = join(data, "task-workspaces", "iris", "t1");
  const revision = join(own, "skills", ".revisions", "a".repeat(64));
  for (const dir of [revision, conversation, join(data, "bots", "iris"), join(data, "workspaces", "paul")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(revision, "SKILL.md"), "# Skill\n");
  writeFileSync(join(own, "MEMORY.md"), "notes\n");
  writeFileSync(join(data, "bots", "iris", "SOUL.md"), "Be kind.\n");
  writeFileSync(join(data, "bots", "iris", "other.json"), "{}\n");
  writeFileSync(join(data, "workspaces", "paul", "MEMORY.md"), "paul's\n");
  writeFileSync(join(data, "config.json"), "{}\n");
  return { data, own, conversation, revision };
}

describe("the shell commands that only read", () => {
  it("reads the paths of a plain reader with its plain flags", () => {
    expect(readOnlyPaths("cat SOUL.md")).toEqual(["SOUL.md"]);
    expect(readOnlyPaths("cat -n /a/b.md '/c d/e.md'")).toEqual(["/a/b.md", "/c d/e.md"]);
    expect(readOnlyPaths("head -n 20 /a/SKILL.md")).toEqual(["/a/SKILL.md"]);
    expect(readOnlyPaths("tail -5 notes.md")).toEqual(["notes.md"]);
    expect(readOnlyPaths("grep -rn \"standing rules\" skills")).toEqual(["skills"]);
    expect(readOnlyPaths("rg -n -g '*.md' rules skills")).toEqual(["skills"]);
    expect(readOnlyPaths("sed -n '1,40p' SKILL.md")).toEqual(["SKILL.md"]);
    expect(readOnlyPaths("ls -la skills/.revisions")).toEqual(["skills/.revisions"]);
    expect(readOnlyPaths("wc -l -- -odd-name.md")).toEqual(["-odd-name.md"]);
  });

  it("is nothing for anything else a command line could do", () => {
    for (const command of [
      "cat a.md | sh", "cat a.md > b.md", "cat a.md; rm -rf b", "cat a.md && curl x", "cat $(echo a.md)", "cat `x`", "cat $HOME/a",
      "cat *.md", "cat a?.md", "cat a.md\nrm b.md", "FOO=1 cat a.md", "cat", "cat -", "tail -f a.md", "grep -R x .", "rg -L x .",
      "rg --pre sh x .", "sed -i 's/a/b/' a.md", "sed -n '1w out' a.md", "grep -f patterns a.md", "rm a.md", "python3 -c 'print(1)'",
      "cat \"$(id)\"", "cat 'unclosed", "ls", "cat 'a'b", "cat a.md\tb\t|\tsh",
      "cat ~/a.md", "cat ~root/.ssh/id_rsa", "cat ~-/a.md", "cat ~+/a.md", "cat a.md ~1/b.md", "cat foo=~/x", "cat a=b:~/x", "cat =ls",
    ]) expect(readOnlyPaths(command), command).toBeNull();
    expect(readOnlyPaths("cat 'foo=~/x' \"=ls\""), "quoted, neither shell expands them").toEqual(["foo=~/x", "=ls"]);
  });
});

describe("the read tools' paths", () => {
  it("takes Claude's read tools' own path, and no search that could reach past it", () => {
    expect(readToolPaths("Read", { file_path: "/data/bots/iris/SOUL.md" })).toEqual(["/data/bots/iris/SOUL.md"]);
    expect(readToolPaths("Grep", { pattern: "rules", path: "/data/workspaces/iris" })).toEqual(["/data/workspaces/iris"]);
    expect(readToolPaths("Glob", { pattern: "**/*.md", path: "/data/workspaces/iris" })).toEqual(["/data/workspaces/iris"]);
    expect(readToolPaths("Glob", { pattern: "../paul/**", path: "/data/workspaces/iris" })).toBeUndefined();
    expect(readToolPaths("Glob", { pattern: "/data/**", path: "/data/workspaces/iris" })).toBeUndefined();
    expect(readToolPaths("Grep", { pattern: "rules" }), "no path: the working folder, which never asks").toBeUndefined();
    expect(readToolPaths("Read", { file_path: "SOUL.md" })).toBeUndefined();
    expect(readToolPaths("Write", { file_path: "/data/workspaces/iris/x.md" })).toBeUndefined();
    expect(acpReadPaths({ kind: "read", locations: [{ path: "/data/workspaces/iris/MEMORY.md" }], rawInput: { filePath: "/data/workspaces/iris/MEMORY.md" } }))
      .toEqual(["/data/workspaces/iris/MEMORY.md"]);
    expect(acpReadPaths({ kind: "edit", locations: [{ path: "/data/workspaces/iris/MEMORY.md" }] })).toBeUndefined();
    expect(acpReadPaths({ kind: "read", rawInput: { filePath: "MEMORY.md" } })).toBeUndefined();
  });
});

// The reading commands are a POSIX shell's, with POSIX paths; a read tool's own paths count on every platform.
const posix = it.skipIf(process.platform === "win32");

describe("a bot's own files", () => {
  it("count a read tool's own paths inside them, and nothing outside, on every platform", () => {
    const { data, own } = dataFolder();
    expect(readsOwnFiles(data, "iris", { reads: [join(own, "MEMORY.md")] })).toBe(true);
    expect(readsOwnFiles(data, "iris", { reads: [join(data, "bots", "iris", "SOUL.md")] })).toBe(true);
    expect(readsOwnFiles(data, "iris", { reads: [join(data, "config.json")] })).toBe(false);
    expect(readsOwnFiles(data, "paul", { reads: [join(own, "MEMORY.md")] })).toBe(false);
  });

  posix("are its folder, its conversation folders and its SOUL.md, and nothing else of the data folder", () => {
    const { data, own, conversation, revision } = dataFolder();
    const command = (line: string, cwd = conversation) => readsOwnFiles(data, "iris", { command: { command: line, cwd } });
    expect(command(`cat ${join(data, "bots", "iris", "SOUL.md")}`)).toBe(true);
    expect(command(`cat ${join(revision, "SKILL.md")}`)).toBe(true);
    expect(command("cat MEMORY.md", own)).toBe(true);
    expect(command(`grep -rn notes ${own}`)).toBe(true);
    expect(readsOwnFiles(data, "iris", { reads: [join(data, "bots", "iris", "SOUL.md")] })).toBe(true);
    expect(command(`cat ${join(data, "bots", "iris", "other.json")}`), "only SOUL.md of the bot's record folder").toBe(false);
    expect(command(`cat ${join(data, "workspaces", "paul", "MEMORY.md")}`), "another bot's").toBe(false);
    expect(command(`cat ${join(data, "config.json")}`)).toBe(false);
    expect(command(`cat ${join(own, "missing.md")}`), "only files that exist").toBe(false);
    expect(command(`cat ${join(own, "MEMORY.md")} ${join(data, "config.json")}`), "every path").toBe(false);
    expect(readsOwnFiles(data, "paul", { command: { command: `cat ${join(own, "MEMORY.md")}`, cwd: conversation } }), "Iris's files are not Paul's").toBe(false);
    expect(readsOwnFiles(data, "../iris", { reads: [join(own, "MEMORY.md")] })).toBe(false);
    expect(ownReadRoots(data, "iris")).toHaveLength(3);
  });

  posix("follow every link before they count", () => {
    const { data, own, conversation } = dataFolder();
    symlinkSync(join(data, "config.json"), join(own, "config-link.json"));
    symlinkSync(join(data, "workspaces", "paul"), join(conversation, "paul"));
    expect(readsOwnFiles(data, "iris", { command: { command: "cat config-link.json", cwd: own } })).toBe(false);
    expect(readsOwnFiles(data, "iris", { command: { command: "cat paul/MEMORY.md", cwd: conversation } })).toBe(false);
    expect(readsOwnFiles(data, "iris", { reads: [join(conversation, "paul", "MEMORY.md")] })).toBe(false);
  });
});

describe("looking inside an archive", () => {
  it("is a listing, or a member written to the output, and names only the archive", () => {
    expect(archiveReadPaths("unzip -l tests.zip")).toEqual(["tests.zip"]);
    expect(archiveReadPaths("unzip -lq /a/tests.zip")).toEqual(["/a/tests.zip"]);
    expect(archiveReadPaths("unzip -Z1 tests.zip")).toEqual(["tests.zip"]);
    expect(archiveReadPaths("unzip -p tests.zip testes/teste1.txt 'testes/teste 2.txt'")).toEqual(["tests.zip"]);
    expect(archiveReadPaths("unzip -t tests.zip")).toEqual(["tests.zip"]);
    expect(archiveReadPaths("zipinfo -1 tests.zip")).toEqual(["tests.zip"]);
  });

  it("is nothing that extracts to disk, writes, reaches another machine or does more than look", () => {
    for (const command of [
      "unzip tests.zip", "unzip -q tests.zip", "unzip -o tests.zip", "unzip -n tests.zip", "unzip -j tests.zip", "unzip -c tests.zip",
      "unzip -l tests.zip -d out", "unzip -p tests.zip -x a.txt", "unzip -lp tests.zip", "unzip -l -p tests.zip", "unzip -l",
      "unzip -p tests.zip > out.txt", "unzip -p tests.zip | sh", "unzip -l tests.zip; rm tests.zip", "unzip -d out -l tests.zip",
      "zipinfo -M tests.zip", "zipinfo tests.zip -x a", "unzip -l $HOME/x.zip", "zip -d tests.zip a.txt", "7z x tests.zip",
      "tar -tf tests.zip", "tar -xOf tests.zip a.txt", "tar -tf host:tests.zip", "bsdtar -tf tests.zip",
    ]) expect(archiveReadPaths(command), command).toBeNull();
  });
});

describe("the conversation's uploads", () => {
  const MINE = "0b7a6d1e-3c55-4f0a-9d2b-6a1e2f3c4d5e.zip", OTHER = "5c1d2e3f-4a5b-4c6d-8e7f-8091a2b3c4d5.zip";

  /** The upload store with this conversation's zip and another conversation's, and a boxed bot's copy of its own. */
  function withUploads() {
    const folder = dataFolder();
    const store = join(folder.data, "attachments"), box = join(folder.data, "box-uploads", "iris", "t1");
    mkdirSync(store, { recursive: true });
    mkdirSync(box, { recursive: true });
    for (const name of [MINE, OTHER]) writeFileSync(join(store, name), "PK zip bytes");
    writeFileSync(join(box, MINE), "PK zip bytes");
    const carried = carriedUploads([join(store, MINE)], store, [box]);
    return { ...folder, store, box, carried };
  }
  /** A path as a message or a tool writes it, never folded first: `join` would remove the dot segments under test. */
  const raw = (...parts: string[]) => parts.join(sep);

  it("are each carried file directly in the store and the conversation's copy, by its exact path, and nothing else", () => {
    const { data, store, box, carried } = withUploads();
    expect([...carried].sort()).toEqual([join(box, MINE), join(store, MINE)].map((path) => realpathSync(path)).sort());
    expect(carriedUploads([join(data, "config.json"), "/etc/passwd", raw(store, "..", "config.json"), join(store, "notes.txt"), store], store, [box]).size,
      "a message's tag names only a stored file: no other file, folder or missing name is one").toBe(0);
    expect(carriedUploads([`/anywhere/${OTHER}`, join(box, MINE)], store, [box]).size,
      "a stored name somewhere else, or the copy alone, is none: only the store's own path the message names").toBe(0);
    expect(carriedUploads([raw(store, "nope", "..", OTHER), raw(store, MINE, "..", OTHER), raw(store, ".", OTHER), `attachments${sep}${OTHER}`], store).size,
      "a dot segment or a relative path, which realpath would fold into another upload's path").toBe(0);
  });

  it("are read with no card by a read tool", () => {
    const { data, store, box, carried } = withUploads();
    expect(readsOwnFiles(data, "iris", { reads: [join(store, MINE)] }, carried)).toBe(true);
    expect(readsOwnFiles(data, "iris", { reads: [join(box, MINE)] }, carried)).toBe(true);
    expect(readsOwnFiles(data, "iris", { reads: [join(store, MINE)] }), "without the conversation's uploads, as before").toBe(false);
  });

  it("still ask for another conversation's upload, a way around the exact path, or a write tool", () => {
    const { data, store, carried } = withUploads();
    const reads = (path: string) => readsOwnFiles(data, "iris", { reads: [path] }, carried);
    expect(reads(join(store, OTHER)), "another conversation's upload").toBe(false);
    expect(reads(raw(store, MINE, "..", OTHER)), "through the carried file").toBe(false);
    expect(reads(raw(store, "..", "config.json")), "out of the store").toBe(false);
    expect(reads(raw(store, "nope", "..", "..", "config.json")), "out of the store through a missing folder").toBe(false);
    expect(reads(store), "the whole store").toBe(false);
    expect(readsOwnFiles(data, "paul", { reads: [join(store, OTHER)] }, carried)).toBe(false);
    expect(readToolPaths("Write", { file_path: join(store, MINE), content: "x" }), "a write tool names no read").toBeUndefined();
    expect(readToolPaths("Edit", { file_path: join(store, MINE), old_string: "a", new_string: "b" })).toBeUndefined();
    expect(readsOwnFiles(data, "iris", {}, carried), "an ask that names no read").toBe(false);
  });

  posix("are looked inside with no card by a plain reader or unzip, and still ask for anything else in a shell", () => {
    const { data, own, store, conversation, carried } = withUploads();
    const command = (line: string, cwd = conversation) => readsOwnFiles(data, "iris", { command: { command: line, cwd } }, carried);
    expect(command(`unzip -l ${join(store, MINE)}`)).toBe(true);
    expect(command(`unzip -p ${join(store, MINE)} testes/teste1.txt`)).toBe(true);
    expect(command(`zipinfo -1 ${join(store, MINE)}`)).toBe(true);
    expect(command(`head -c 4 ${join(store, MINE)}`)).toBe(true);
    expect(command(`unzip -p ${join(store, OTHER)} a.txt`), "another conversation's upload").toBe(false);
    expect(command(`unzip -l ${store}/${MINE}/../${OTHER}`), "through the carried file").toBe(false);
    expect(command(`cat ../../../attachments/${OTHER}`), "a relative way to another upload").toBe(false);
    expect(command(`grep -rn x ${store}`), "the whole store").toBe(false);
    symlinkSync(join(store, OTHER), join(own, "mine.zip"));
    expect(command("unzip -l mine.zip", own), "a link in its own folder to another upload").toBe(false);
    for (const line of [`unzip ${join(store, MINE)}`, `unzip -o -d /tmp/x ${join(store, MINE)}`, `cp ${join(store, MINE)} /tmp/x.zip`,
      `rm ${join(store, MINE)}`, `sed -i 's/a/b/' ${join(store, MINE)}`, `cat ${join(store, MINE)} > ${join(store, MINE)}.txt`, `zip -d ${join(store, MINE)} a`,
      `tar -xf ${join(store, MINE)}`]) {
      expect(command(line), line).toBe(false);
    }
  });
});
