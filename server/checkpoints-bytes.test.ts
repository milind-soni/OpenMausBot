import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { EOL, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { keep, putBack } from "./checkpoints-keep.ts";
import { CHECKPOINTS_DIR, diffWorkingTree, quiet, release, snapshot } from "./checkpoints.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const scratch: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  scratch.push(dir);
  return dir;
};

const home = temp("omb-bytes-home-");
const filterRan = join(home, "filter-ran");
const forward = (path: string) => path.replaceAll("\\", "/");
const FILTER = `"${forward(process.execPath)}" "${forward(join(home, "filter.cjs"))}"`;
const PERSONAL_CONFIG = `[core]
	autocrlf = true
	eol = crlf
	safecrlf = true
	attributesFile = ${forward(join(home, "personal-attributes"))}
[filter "shout"]
	clean = ${JSON.stringify(FILTER)}
	smudge = ${JSON.stringify(FILTER)}
	required = true
[filter "lfs"]
	process = ${JSON.stringify(FILTER)}
	clean = ${JSON.stringify(FILTER)}
	smudge = ${JSON.stringify(FILTER)}
	required = true
`;

beforeAll(() => {
  writeFileSync(join(home, "filter.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(filterRan)}, "");\nprocess.stdin.on("data", (part) => process.stdout.write(part.toString("latin1").toUpperCase(), "latin1"));\n`);
  writeFileSync(join(home, ".gitconfig"), PERSONAL_CONFIG);
  writeFileSync(join(home, "personal-attributes"), "*.personal text=auto\n");
  mkdirSync(join(home, ".config", "git"), { recursive: true });
  writeFileSync(join(home, ".config", "git", "attributes"), "*.default text=auto ident\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
});
const bots: string[] = [];
afterAll(async () => {
  vi.unstubAllEnvs();
  for (const bot of bots) await quiet(bot);
  for (const dir of scratch) await removeTempDir(dir);
});

function workspace(files: Record<string, string | Buffer>) {
  const cwd = temp("omb-bytes-ws-");
  const bot = `bytes-bot-${bots.length}`;
  bots.push(bot);
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), bytes);
  }
  const shadow = join(CHECKPOINTS_DIR, bot, createHash("sha256").update(realpathSync(cwd)).digest("hex").slice(0, 16));
  return { bot, cwd, shadow };
}

function shadowGit(shadow: string, cwd: string, ...args: string[]): Buffer {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const person = { GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@example.invalid", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@example.invalid" };
  return execFileSync("git", args, {
    cwd, stdio: ["ignore", "pipe", "ignore"],
    env: { ...env, ...person, HOME: shadow, USERPROFILE: shadow, XDG_CONFIG_HOME: shadow, GIT_DIR: join(shadow, ".git"), GIT_WORK_TREE: cwd, GIT_CONFIG_GLOBAL: join(shadow, "gitconfig"), GIT_CONFIG_SYSTEM: join(shadow, "gitconfig_empty") },
  });
}

const CRLF = "one\r\ntwo\r\n";
const MIXED = "one\r\ntwo\nthree\r\n";
const IDENT = "$Id: written by hand $\r\n";
const UTF16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("grüße\r\nzwei\r\n", "utf16le")]);

const CASES: [name: string, files: Record<string, string | Buffer>][] = [
  ["text", { ".gitattributes": "*.txt text\n", "a.txt": CRLF, "mixed.txt": MIXED }],
  ["text=auto", { ".gitattributes": "* text=auto\n", "a.txt": CRLF, "unix.txt": "one\ntwo\n", "mixed.txt": MIXED }],
  ["eol=lf", { ".gitattributes": "*.txt eol=lf\n", "a.txt": CRLF, "mixed.txt": MIXED }],
  ["eol=crlf", { ".gitattributes": "*.txt eol=crlf\n", "a.txt": "one\ntwo\n", "mixed.txt": MIXED }],
  ["the old crlf attribute", { ".gitattributes": "*.txt crlf\n", "a.txt": CRLF }],
  ["ident", { ".gitattributes": "*.txt ident\n", "a.txt": IDENT }],
  ["working-tree-encoding", { ".gitattributes": "*.txt text working-tree-encoding=UTF-16\n", "a.txt": UTF16 }],
  ["bytes that are not in the encoding the project names", { ".gitattributes": "*.txt text working-tree-encoding=UTF-16\n", "a.txt": "plain\r\n" }],
  ["a filter", { ".gitattributes": "*.txt filter=shout\n", "a.txt": "Mixed Case\r\n" }],
  ["Git LFS", { ".gitattributes": "*.dat filter=lfs diff=lfs merge=lfs -text\n", "a.dat": Buffer.from([0, 1, 13, 10, 97, 255]) }],
  ["a nested .gitattributes", { ".gitattributes": "* -text\n", "sub/.gitattributes": "* text eol=lf ident\n", "sub/deep/a.txt": CRLF + IDENT }],
  ["a macro", { ".gitattributes": "[attr]house text ident eol=lf\n*.txt house\n*.bin binary\n", "a.txt": CRLF + IDENT, "b.bin": CRLF }],
  ["the person's core.autocrlf, core.eol, core.safecrlf and core.attributesFile", { "a.personal": CRLF, "unix.personal": "one\ntwo\n" }],
  ["the person's default attributes file", { "a.default": CRLF + IDENT }],
];

describe("Put files back returns the bytes a file had", () => {
  it.each(CASES)("with %s", async (_name, files) => {
    const { bot, cwd, shadow } = workspace(files);
    const paths = Object.keys(files);
    const before = await snapshot(bot, cwd, "turn", undefined, { pin: "turn" });
    for (const path of paths) expect(shadowGit(shadow, cwd, "cat-file", "blob", `${before}:${path}`).equals(Buffer.from(files[path]!))).toBe(true);
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual({ changed: [], added: [], deleted: [] });

    const edited = paths.filter((path) => !path.endsWith(".gitattributes"));
    const after = Buffer.from("three\r\nfour\n$Id: later $\r\n");
    for (const path of edited) writeFileSync(join(cwd, path), after);
    expect((await diffWorkingTree(bot, cwd, before!))?.changed.sort()).toEqual(edited.sort());
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    await release(bot, cwd, "turn");

    expect(await putBack(bot, "turn", "undo", edited)).toEqual({ ok: true });
    for (const path of paths) expect(readFileSync(join(cwd, path)).equals(Buffer.from(files[path]!))).toBe(true);
    expect(await putBack(bot, "undo", "redo", edited)).toEqual({ ok: true });
    for (const path of edited) expect(readFileSync(join(cwd, path)).equals(after)).toBe(true);
    expect(existsSync(filterRan)).toBe(false);
  });

  it("when the turn changed only the line endings", async () => {
    const { bot, cwd } = workspace({ ".gitattributes": "* text=auto\n", "a.txt": CRLF });
    const before = await snapshot(bot, cwd, "turn");
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\n");
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual({ changed: ["a.txt"], added: [], deleted: [] });
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    expect(await putBack(bot, "turn", "undo", ["a.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe(CRLF);
  });

  it.skipIf(process.platform === "win32")("and its executable bit, and a link stays a link", async () => {
    const { bot, cwd } = workspace({ ".gitattributes": "* text=auto\n", "run.sh": "echo\r\n" });
    chmodSync(join(cwd, "run.sh"), 0o755);
    symlinkSync("run.sh", join(cwd, "link"));
    const before = await snapshot(bot, cwd, "turn");
    chmodSync(join(cwd, "run.sh"), 0o644);
    rmSync(join(cwd, "link"));
    symlinkSync("elsewhere", join(cwd, "link"));
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    expect(await putBack(bot, "turn", "undo", ["run.sh", "link"])).toEqual({ ok: true });
    expect(statSync(join(cwd, "run.sh")).mode & 0o111).toBe(0o111);
    expect(lstatSync(join(cwd, "link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(cwd, "link"))).toBe("run.sh");
  });
});

describe("a shadow made before it kept exact bytes", () => {
  /** The last snapshot, index and version kept under "old", all stored with the project's conversions. */
  function convertedShadow(files: Record<string, string | Buffer>) {
    const { bot, cwd, shadow } = workspace(files);
    mkdirSync(shadow, { recursive: true });
    writeFileSync(join(shadow, "gitconfig"), "[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n[gc]\n\tauto = 0\n");
    writeFileSync(join(shadow, "gitconfig_empty"), "");
    const git = (...args: string[]) => shadowGit(shadow, cwd, ...args).toString("utf8").trim();
    git("init", "--initial-branch=main", "--template=");
    git("commit", "--allow-empty", "-m", "checkpoint base");
    git("add", "-A");
    git("commit", "-m", "turn");
    const keptKey = createHash("sha256").update("old").digest("hex").slice(0, 16);
    git("update-ref", `refs/omb-keep/${Date.now()}-${keptKey}`, "HEAD");
    writeFileSync(join(shadow, "folder"), realpathSync(cwd));
    return { bot, cwd, shadow, git };
  }
  const PROJECT = {
    ".gitattributes": "* text=auto\n*.bat text eol=crlf\n*.u16 text eol=crlf working-tree-encoding=UTF-16LE-BOM\n",
    "a.txt": CRLF, "b.txt": CRLF, "run.bat": CRLF, "x.u16": UTF16, "lib/c.txt": CRLF,
  };

  it("stores every file again, so untouched files are neither listed as changed nor kept converted", async () => {
    const { bot, cwd, shadow, git } = convertedShadow(PROJECT);
    expect(git("cat-file", "-s", "HEAD:a.txt")).toBe("8");
    const before = await snapshot(bot, cwd, "first turn after the update");
    for (const [path, bytes] of Object.entries(PROJECT)) expect(shadowGit(shadow, cwd, "cat-file", "blob", `${before}:${path}`).equals(Buffer.from(bytes))).toBe(true);
    writeFileSync(join(cwd, "a.txt"), "changed\r\n");
    utimesSync(join(cwd, "b.txt"), new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    // A tracked path that became ignored makes the end-of-turn diff read the whole folder again.
    writeFileSync(join(cwd, ".gitignore"), "lib/\n");
    expect(await diffWorkingTree(bot, cwd, before!)).toEqual({ changed: ["a.txt"], added: [".gitignore"], deleted: ["lib/c.txt"] });
  });

  it("puts an older version back through the project's conversions, and leaves a file that differs only by them alone", async () => {
    const { bot, cwd } = convertedShadow(PROJECT);
    const untouched = statSync(join(cwd, "b.txt"), { bigint: true });
    for (const path of ["a.txt", "run.bat", "x.u16"]) writeFileSync(join(cwd, path), "changed since");
    writeFileSync(join(cwd, "added.txt"), CRLF);
    rmSync(join(cwd, "lib", "c.txt"));
    expect(await putBack(bot, "old", "undo", ["a.txt", "b.txt", "run.bat", "x.u16", "added.txt", "lib/c.txt"])).toEqual({ ok: true });
    expect(statSync(join(cwd, "b.txt"), { bigint: true })).toMatchObject({ mtimeNs: untouched.mtimeNs, ino: untouched.ino });
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe(CRLF);
    expect(readFileSync(join(cwd, "run.bat"), "utf8")).toBe(CRLF);
    expect(readFileSync(join(cwd, "x.u16")).equals(UTF16)).toBe(true);
    // The endings themselves were not stored: git writes the computer's own for text=auto.
    for (const path of ["a.txt", "lib/c.txt"]) expect(readFileSync(join(cwd, path), "utf8")).toBe(`one${EOL}two${EOL}`);
    expect(existsSync(join(cwd, "added.txt"))).toBe(false);
    expect(await putBack(bot, "undo", "redo", ["a.txt", "b.txt", "run.bat", "x.u16", "added.txt", "lib/c.txt"])).toEqual({ ok: true });
    for (const path of ["a.txt", "run.bat", "x.u16"]) expect(readFileSync(join(cwd, path), "utf8")).toBe("changed since");
    expect(readFileSync(join(cwd, "added.txt"), "utf8")).toBe(CRLF);
    expect(existsSync(join(cwd, "lib", "c.txt"))).toBe(false);
  });

  it("returns exact bytes from a version kept after it, even when its last snapshot already matched", async () => {
    const { bot, cwd, git } = convertedShadow({ ".gitattributes": "*.bat eol=crlf\n", "run.bat": "one\ntwo\n" });
    const before = await snapshot(bot, cwd, "turn");
    expect(before).toBe(git("rev-parse", "HEAD"));
    writeFileSync(join(cwd, "run.bat"), "changed");
    expect(await keep(bot, cwd, "new", before!)).toBe(true);
    expect(await putBack(bot, "new", "undo", ["run.bat"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "run.bat"), "utf8")).toBe("one\ntwo\n");
  });

  const attributes = (shadow: string) => join(shadow, ".git", "info", "attributes");
  const keptRef = (git: (...args: string[]) => string, key: string) => git("for-each-ref", "--format=%(refname)", "refs/omb-keep/").split("\n").find((ref) => ref.endsWith(createHash("sha256").update(key).digest("hex").slice(0, 16)))!;

  /** The folder has a version kept converted ("old") and one kept exactly ("new"), and `file` as its attributes. */
  async function withBothKept(file: (written: string) => string) {
    const made = convertedShadow({ ".gitattributes": "* text=auto\n", "a.txt": CRLF, "b.txt": CRLF });
    const before = await snapshot(made.bot, made.cwd, "turn", undefined, { pin: "turn" });
    expect(await keep(made.bot, made.cwd, "new", before!)).toBe(true);
    await release(made.bot, made.cwd, "turn");
    writeFileSync(attributes(made.shadow), file(readFileSync(attributes(made.shadow), "utf8")));
    return made;
  }
  async function putsBothBackAsKept({ bot, cwd }: { bot: string; cwd: string }) {
    writeFileSync(join(cwd, "a.txt"), "changed since");
    expect(await putBack(bot, "new", "undo-new", ["a.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe(CRLF);
    writeFileSync(join(cwd, "a.txt"), "changed since");
    expect(await putBack(bot, "old", "undo-old", ["a.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe(`one${EOL}two${EOL}`);
  }

  it("is known by its marker, so a rule that changed is replaced and only the versions already listed stay converted", async () => {
    const made = await withBothKept((written) => written.replace(/^.*\n/, "* -text\n"));
    const { bot, cwd, shadow, git } = made;
    const [converted, exact] = [keptRef(git, "old"), keptRef(git, "new")];
    writeFileSync(join(cwd, "b.txt"), "next turn");
    expect(await snapshot(bot, cwd, "next turn")).toMatch(/^[0-9a-f]{40}$/);
    const written = readFileSync(attributes(shadow), "utf8");
    expect(written).toBe(`* -text -ident -filter !working-tree-encoding\n# openmausbot: exact bytes\n# ${converted}\n`);
    expect(written).not.toContain(exact);
    await putsBothBackAsKept(made);
  });

  it("is known by the rule alone in a file written before the marker, which is left as it is", async () => {
    const made = await withBothKept((written) => written.replace("# openmausbot: exact bytes\n", ""));
    const { bot, cwd, shadow, git } = made;
    const before = readFileSync(attributes(shadow), "utf8");
    expect(before).toBe(`* -text -ident -filter !working-tree-encoding\n# ${keptRef(git, "old")}\n`);
    writeFileSync(join(cwd, "b.txt"), "next turn");
    expect(await snapshot(bot, cwd, "next turn")).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(attributes(shadow), "utf8")).toBe(before);
    await putsBothBackAsKept(made);
  });

  it.skipIf(process.getuid?.() === 0)("puts a converted version back beside what an earlier put-back left behind, and drops that later", async () => {
    const made = convertedShadow({ ".gitattributes": "* text=auto\n", "a.txt": CRLF });
    const { bot, cwd, shadow } = made;
    const leftovers = () => readdirSync(shadow).filter((name) => name.startsWith("converting"));
    const held = join(shadow, "converting-held");
    for (const dir of [join(shadow, "converting"), held]) {
      mkdirSync(join(dir, "refs"), { recursive: true });
      writeFileSync(join(dir, "HEAD"), "not a repository");
      writeFileSync(join(dir, "index.lock"), "");
    }
    // A folder that cannot be written keeps its files, as an open file does on Windows, where permissions do not stop a removal.
    const heldBack = process.platform !== "win32";
    if (heldBack) chmodSync(held, 0o500);
    writeFileSync(join(cwd, "a.txt"), "changed since");
    expect(await putBack(bot, "old", "undo", ["a.txt"])).toEqual({ ok: true });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe(`one${EOL}two${EOL}`);
    if (heldBack) {
      expect(leftovers()).toEqual(["converting-held"]);
      chmodSync(held, 0o700);
    }
    const before = await snapshot(bot, cwd, "turn");
    expect(await keep(bot, cwd, "turn", before!)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("is kept and put back also when its leftovers cannot be listed", async () => {
    const { bot, cwd, shadow } = convertedShadow({ ".gitattributes": "* text=auto\n", "a.txt": CRLF });
    const before = await snapshot(bot, cwd, "turn");
    chmodSync(shadow, 0o300);
    try {
      expect(await keep(bot, cwd, "turn", before!)).toBe(true);
      writeFileSync(join(cwd, "a.txt"), "changed since");
      expect(await putBack(bot, "old", "undo", ["a.txt"])).toEqual({ ok: true });
      expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe(`one${EOL}two${EOL}`);
    } finally {
      chmodSync(shadow, 0o700);
    }
  });
});
