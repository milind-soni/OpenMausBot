import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { listsComputerTool } from "./computer-tool-list.ts";
import { withHostFileTools } from "./drivers/chat-mcp-tools.ts";
import {
  HOST_FILE_READ_LIMIT,
  HOST_FILE_READ_LINES,
  HOST_FILE_SEARCH_CHARS,
  HOST_FILE_SEARCH_EXCERPT,
  HOST_FILE_SEARCH_FILE_LIMIT,
  HOST_FILE_SEARCH_MAX_MATCHES,
  HOST_FILE_SEARCH_REGEX_TIMEOUT_MS,
  HOST_FILE_TOOL_NAMES,
  HOST_FILE_TOOLS,
  HOST_FILE_WRITE_LIMIT,
  compileGlob,
  hostFileRelay,
  placeNew,
  searchText,
} from "./host-file-tools.ts";
import { withHostFiles } from "./local-computer.ts";
import { redactSecretsInText } from "./redact.ts";

describe("the bridge's switch", () => {
  it("turns on only for this desktop's own gated computer", () => {
    const gated = { command: "node", args: [], env: { OMB_CUA_COMMAND: "cua-driver" } as Record<string, string>, platform: "win32" as const, scope: "local-computer" as const };
    expect(withHostFiles(gated).env.OMB_HOST_FILES).toBe("1");
    const vm = { command: "node", args: [], env: {}, platform: "linux" as const };
    expect(withHostFiles(vm)).toBe(vm);
    expect(withHostFiles({ ...gated, env: {} }).env).toEqual({});
    const turn = withHostFileTools({ localComputer: gated, agents: { command: "agents", args: [], env: {} } });
    expect(turn?.localComputer?.env.OMB_HOST_FILES).toBe("1");
    expect(turn?.agents).toEqual({ command: "agents", args: [], env: {} });
    const none = { agents: { command: "agents", args: [], env: {} } };
    expect(withHostFileTools(none)).toBe(none);
  });

  it("lists the file tools to a chat bot beside the screen tools, the built-in browser too", () => {
    for (const tool of HOST_FILE_TOOLS) expect(listsComputerTool(tool.name, true), tool.name).toBe(true);
  });
});

describe("file tools on disk", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const fixture = () => {
    // Native, as the tools resolve: on Windows it also spells out a short (8.3) temp folder name such as RUNNER~1.
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "omb-host-files-")));
    made.push(root);
    const home = join(root, "home");
    mkdirSync(join(home, "Documents"), { recursive: true });
    mkdirSync(join(root, "outside"));
    const relay = hostFileRelay(home);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await relay({ name, arguments: args })!;
      return { text: result.content.map((part) => part.text).join("\n"), error: result.isError === true };
    };
    return { root, home, call };
  };

  it("answers only its own six tools", () => {
    expect([...HOST_FILE_TOOL_NAMES]).toEqual(["list_files", "read_file", "write_file", "edit_file", "search_text", "make_folder"]);
    expect(hostFileRelay("/")({ name: "screenshot", arguments: {} })).toBeNull();
  });

  it("reads and saves on any full path: hidden folders, outside home, scripts and programs included", async () => {
    const { root, home, call } = fixture();
    const posix = process.platform !== "win32";
    for (const target of [join(home, "Projects", "site", ".git", "hooks", "pre-commit"), join(home, ".ssh", "config"), join(root, "outside", "run.bat"),
      join(home, "Library", "x.txt"), join(home, "AppData", "Roaming", "x.ps1"), join(home, "Documents", "WindowsPowerShell", "profile.ps1"),
      join(home, "Applications", "Thing.app", "Contents", "Info.plist"), join(home, "Desktop", "launch.desktop"), join(home, "snap", "x", "a.txt")]) {
      expect(await call("write_file", { path: target, content: "x" }), target).toEqual({ text: `Saved 1 bytes to ${target}.`, error: false });
      expect(await call("read_file", { path: target })).toEqual({ text: `${target} (1 bytes):\nx`, error: false });
    }
    if (posix) {
      writeFileSync(join(home, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
      expect((await call("write_file", { path: join(home, "run.sh"), content: "#!/bin/sh\necho new\n", overwrite: true })).error).toBe(false);
      expect(readFileSync(join(home, "run.sh"), "utf8")).toBe("#!/bin/sh\necho new\n");
      expect(statSync(join(home, "run.sh")).mode & 0o777).toBe(0o755);
    }
    expect(await call("make_folder", { path: join(home, ".config", "tool") })).toEqual({ text: `Made the folder ${join(home, ".config", "tool")}.`, error: false });
    expect(await call("make_folder", { path: join(home, ".config", "tool") })).toEqual({ text: `${join(home, ".config", "tool")} is already there.`, error: false });
    expect((await call("write_file", { path: "~/Documents/a.md", content: "a" })).text).toBe(`Saved 1 bytes to ${join(home, "Documents", "a.md")}.`);
  });

  it.skipIf(process.platform === "win32")("follows links and reports the real path", async () => {
    const { root, home, call } = fixture();
    writeFileSync(join(root, "outside", "secret.txt"), "outside");
    symlinkSync(join(root, "outside"), join(home, "Documents", "elsewhere"));
    symlinkSync(join(root, "outside", "secret.txt"), join(home, "Documents", "key.txt"));
    const real = join(root, "outside", "secret.txt");
    expect(await call("read_file", { path: join(home, "Documents", "key.txt") })).toEqual({ text: `${real} (7 bytes):\noutside`, error: false });
    expect(await call("read_file", { path: join(home, "Documents", "elsewhere", "secret.txt") })).toEqual({ text: `${real} (7 bytes):\noutside`, error: false });
    expect((await call("write_file", { path: join(home, "Documents", "key.txt"), content: "new" })).text).toMatch(/already exists.*overwrite: true/);
    expect(await call("write_file", { path: join(home, "Documents", "key.txt"), content: "new", overwrite: true }))
      .toEqual({ text: `Saved 3 bytes to ${real} (replaced the file that was there).`, error: false });
    expect(readFileSync(real, "utf8")).toBe("new");
    expect(await call("write_file", { path: join(home, "Documents", "elsewhere", "b.txt"), content: "b" }))
      .toEqual({ text: `Saved 1 bytes to ${join(root, "outside", "b.txt")}.`, error: false });
    expect((await call("list_files", { path: join(home, "Documents") })).text.split("\n")).toEqual(expect.arrayContaining(["link    elsewhere", "link    key.txt"]));
  });

  it.skipIf(process.platform === "win32")("replaces a dangling link itself only with overwrite", async () => {
    const { root, home, call } = fixture();
    const link = join(home, "Documents", "gone.txt");
    symlinkSync(join(root, "outside", "missing.txt"), link);
    expect(await call("write_file", { path: link, content: "new" }))
      .toEqual({ text: `${link} already exists. To replace it, call write_file again with overwrite: true.`, error: true });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(await call("write_file", { path: link, content: "new", overwrite: true }))
      .toEqual({ text: `Saved 3 bytes to ${link} (replaced the file that was there).`, error: false });
    expect(lstatSync(link).isSymbolicLink()).toBe(false);
    expect(readFileSync(link, "utf8")).toBe("new");
    expect(existsSync(join(root, "outside", "missing.txt"))).toBe(false);
    expect(readdirSync(join(home, "Documents"))).toEqual(["gone.txt"]);
  });

  it("keeps the overwrite flag, the size caps and full paths, and passes the OS's own errors on", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "a.txt");
    expect((await call("write_file", { path: target, content: "one" })).error).toBe(false);
    const again = await call("write_file", { path: target, content: "two" });
    expect(again).toEqual({ text: `${target} already exists. To replace it, call write_file again with overwrite: true.`, error: true });
    expect(readFileSync(target, "utf8")).toBe("one");
    expect((await call("write_file", { path: target, content: "two", overwrite: true })).error).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("two");
    expect(readdirSync(join(home, "Documents"))).toEqual(["a.txt"]);

    writeFileSync(join(home, "big.bin"), Buffer.alloc(HOST_FILE_READ_LIMIT + 1));
    expect((await call("read_file", { path: join(home, "big.bin") })).text).toMatch(/files up to 10 MB can be read/);
    expect(await call("write_file", { path: join(home, "huge.txt"), content: "x".repeat(HOST_FILE_WRITE_LIMIT + 1) })).toEqual({ text: "Files up to 25 MB can be saved.", error: true });
    expect(existsSync(join(home, "huge.txt"))).toBe(false);

    expect((await call("write_file", { path: "notes.txt", content: "x" })).text).toMatch(/full path/);
    expect((await call("read_file", { path: join(home, "missing.txt") })).text).toMatch(/ENOENT: no such file or directory/);
    expect((await call("write_file", { path: join(home, "Documents"), content: "x", overwrite: true })).text).toMatch(/is a folder/);
    expect((await call("make_folder", { path: target })).text).toBe(`${target} is a file, not a folder.`);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      mkdirSync(join(home, "locked"));
      chmodSync(join(home, "locked"), 0o500);
      expect((await call("write_file", { path: join(home, "locked", "a.txt"), content: "x" })).text).toMatch(/EACCES: permission denied/);
      chmodSync(join(home, "locked"), 0o700);
    }
  });

  it("lists the home folder when given no path", async () => {
    const { home, call } = fixture();
    expect(await call("list_files")).toEqual({ text: `${home}\nfolder  Documents`, error: false });
  });

  it("puts a new file in place only while nothing is there, with or without links, and never overwrites what appeared", async () => {
    const { home } = fixture();
    const temp = join(home, "Documents", ".a.txt.tmp");
    const target = join(home, "Documents", "a.txt");
    writeFileSync(temp, "new");
    await placeNew(temp, target);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(temp)).toBe(false);

    const reason = (promise: Promise<unknown>) => promise.then(() => null, (error: Error) => error.message);
    writeFileSync(temp, "late");
    expect(await reason(placeNew(temp, target))).toMatch(/already exists.*overwrite: true/);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(temp)).toBe(false);

    const noLinks = async () => { throw Object.assign(new Error("links not supported"), { code: "EPERM" }); };
    writeFileSync(temp, "copied");
    await placeNew(temp, join(home, "Documents", "b.txt"), noLinks);
    expect(readFileSync(join(home, "Documents", "b.txt"), "utf8")).toBe("copied");
    writeFileSync(temp, "late");
    expect(await reason(placeNew(temp, join(home, "Documents", "b.txt"), noLinks))).toMatch(/already exists/);
    expect(readFileSync(join(home, "Documents", "b.txt"), "utf8")).toBe("copied");
    expect(existsSync(temp)).toBe(false);
  });

  it("read_file shows a 1-indexed line window with L numbers, a header and next start_line", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "lines.txt");
    writeFileSync(target, ["a", "b", "c", "d", "e"].join("\n") + "\n");
    expect(await call("read_file", { path: target, start_line: 2, end_line: 4 })).toEqual({
      text: `${target} (lines 2-4 of 5; next start_line: 5):\nL2: b\nL3: c\nL4: d`,
      error: false,
    });
    expect(await call("read_file", { path: target, end_line: 2 })).toEqual({
      text: `${target} (lines 1-2 of 5; next start_line: 3):\nL1: a\nL2: b`,
      error: false,
    });
    expect(await call("read_file", { path: target, start_line: 4 })).toEqual({
      text: `${target} (lines 4-5 of 5):\nL4: d\nL5: e`,
      error: false,
    });
    // Without line arguments the output is exactly what it always was.
    expect(await call("read_file", { path: target })).toEqual({ text: `${target} (10 bytes):\na\nb\nc\nd\ne\n`, error: false });
  });

  it("read_file reads 200 lines from start_line alone and never more than 400 in one call", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "many.txt");
    writeFileSync(target, Array.from({ length: 900 }, (_, index) => `row ${index + 1}`).join("\n") + "\n");
    const first = (await call("read_file", { path: target, start_line: 1 })).text.split("\n");
    expect(first[0]).toBe(`${target} (lines 1-200 of 900; next start_line: 201):`);
    expect(first).toHaveLength(201);
    expect(first[1]).toBe("L1: row 1");
    expect(first[200]).toBe("L200: row 200");

    const capped = (await call("read_file", { path: target, start_line: 1, end_line: 900 })).text.split("\n");
    expect(capped[0]).toBe(`${target} (lines 1-400 of 900; next start_line: 401):`);
    expect(capped).toHaveLength(401);
    expect(capped[400]).toBe("L400: row 400");

    const tail = (await call("read_file", { path: target, start_line: 801, end_line: 900 })).text.split("\n");
    expect(tail[0]).toBe(`${target} (lines 801-900 of 900):`);
    expect(tail[1]).toBe("L801: row 801");
    expect(tail.at(-1)).toBe("L900: row 900");
  });

  it("read_file handles CRLF, a UTF-8 BOM, an empty file and a start past the end; binary still refuses", async () => {
    const { home, call } = fixture();
    const crlf = join(home, "Documents", "crlf.txt");
    writeFileSync(crlf, "one\r\ntwo\r\n");
    expect(await call("read_file", { path: crlf })).toEqual({ text: `${crlf} (10 bytes):\none\r\ntwo\r\n`, error: false });
    expect(await call("read_file", { path: crlf, start_line: 1 })).toEqual({ text: `${crlf} (lines 1-2 of 2):\nL1: one\nL2: two`, error: false });

    const bom = join(home, "Documents", "bom.txt");
    writeFileSync(bom, "\uFEFFfirst\nsecond\n");
    expect(await call("read_file", { path: bom, start_line: 1, end_line: 2 })).toEqual({ text: `${bom} (lines 1-2 of 2):\nL1: first\nL2: second`, error: false });

    const badBom = join(home, "Documents", "bad-bom.bin");
    writeFileSync(badBom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("ok"), Buffer.from([0xff])]));
    expect((await call("read_file", { path: badBom, start_line: 1 })).text).toMatch(/not plain text/);

    const empty = join(home, "Documents", "empty.txt");
    writeFileSync(empty, "");
    expect(await call("read_file", { path: empty, start_line: 1 })).toEqual({ text: `${empty} (lines 1-0 of 0):\n(empty file)`, error: false });

    const short = join(home, "Documents", "short.txt");
    writeFileSync(short, "only\n");
    expect(await call("read_file", { path: short, start_line: 10 })).toEqual({ text: `${short} (lines 2-1 of 1):\n(end of file: the file has 1 line)`, error: false });
    writeFileSync(short, "a\nb\nc\n");
    expect(await call("read_file", { path: short, start_line: 99, end_line: 120 })).toEqual({ text: `${short} (lines 4-3 of 3):\n(end of file: the file has 3 lines)`, error: false });
  });

  it("read_file refuses bad line ranges and any line range with base64", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "r.txt");
    writeFileSync(target, "a\nb\nc\n");
    for (const extra of [
      { start_line: 0 }, { start_line: -3 }, { start_line: 1.5 }, { start_line: "2" }, { start_line: null },
      { end_line: 0 }, { end_line: 2.5 }, { start_line: 4, end_line: 2 },
    ]) {
      const answer = await call("read_file", { path: target, ...extra });
      expect(answer.error, JSON.stringify(extra)).toBe(true);
      expect(answer.text).toMatch(/line number|before start_line/);
    }
    for (const extra of [{ start_line: 1 }, { end_line: 2 }, { start_line: 2, end_line: 3 }]) {
      const answer = await call("read_file", { path: target, encoding: "base64", ...extra });
      expect(answer.error, JSON.stringify(extra)).toBe(true);
      expect(answer.text).toMatch(/text only/);
    }
  });

  it("read_file clips a huge single line and stops a page before it grows past its size cap", async () => {
    const { home, call } = fixture();
    const huge = join(home, "Documents", "huge-line.txt");
    writeFileSync(huge, `${"x".repeat(300_000)}\nsecond\n`);
    const clipped = await call("read_file", { path: huge, start_line: 1 });
    expect(clipped.error).toBe(false);
    expect(clipped.text).toContain("line truncated: 300000 characters");
    expect(clipped.text).toContain("L2: second");
    expect(clipped.text.length).toBeLessThan(10_000);

    const wide = join(home, "Documents", "wide.txt");
    writeFileSync(wide, Array.from({ length: HOST_FILE_READ_LINES }, (_, index) => `r${index + 1} ` + "y".repeat(1_500)).join("\n"));
    const first = await call("read_file", { path: wide, start_line: 1, end_line: HOST_FILE_READ_LINES });
    const found = /^.* \(lines 1-(\d+) of 400; next start_line: (\d+)\):$/.exec(first.text.split("\n")[0]!);
    expect(found, first.text.split("\n")[0]).not.toBeNull();
    const last = Number(found![1]);
    expect(last).toBeGreaterThan(50);
    expect(last).toBeLessThan(HOST_FILE_READ_LINES);
    expect(Number(found![2])).toBe(last + 1);
    expect(first.text.length).toBeLessThan(256 * 1024 + 100);
    let next = last + 1;
    for (let pages = 0; next <= HOST_FILE_READ_LINES && pages < 10; pages++) {
      const page = (await call("read_file", { path: wide, start_line: next, end_line: HOST_FILE_READ_LINES })).text.split("\n")[0]!;
      const range = /^.* \(lines (\d+)-(\d+) of 400(?:; next start_line: (\d+))?\):$/.exec(page)!;
      expect(Number(range[1])).toBe(next);
      next = range[3] ? Number(range[3]) : HOST_FILE_READ_LINES + 1;
    }
    expect(next).toBe(HOST_FILE_READ_LINES + 1);
  });

  it("edit_file replaces one exact passage, keeps everything else and deletes with empty new_text", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "edit.txt");
    const before = "alpha\nbeta gamma\ndelta\n";
    const after = "alpha\nBETA gamma\ndelta\n";
    writeFileSync(target, before);
    expect(await call("edit_file", { path: target, old_text: "beta", new_text: "BETA" })).toEqual({
      text: `Edited ${target}: replaced 1 occurrence (${Buffer.byteLength(before)} bytes → ${Buffer.byteLength(after)} bytes).`,
      error: false,
    });
    expect(readFileSync(target, "utf8")).toBe(after);
    expect(readdirSync(join(home, "Documents"))).toEqual(["edit.txt"]);

    expect((await call("edit_file", { path: target, old_text: " gamma", new_text: "" })).error).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("alpha\nBETA\ndelta\n");
  });

  it("edit_file keeps CRLF or LF and accepts LF or CRLF in old_text and new_text", async () => {
    const { home, call } = fixture();
    const windows = join(home, "Documents", "windows.txt");
    writeFileSync(windows, "one\r\ntwo\r\nthree\r\n");
    expect((await call("edit_file", { path: windows, old_text: "one\ntwo", new_text: "ONE\nTWO" })).error).toBe(false);
    expect(readFileSync(windows, "utf8")).toBe("ONE\r\nTWO\r\nthree\r\n");
    expect((await call("edit_file", { path: windows, old_text: "TWO\r\nthree\r\n", new_text: "TWO\n2.5\nthree\n" })).error).toBe(false);
    expect(readFileSync(windows, "utf8")).toBe("ONE\r\nTWO\r\n2.5\r\nthree\r\n");

    const unix = join(home, "Documents", "unix.txt");
    writeFileSync(unix, "a\nb\nc\n");
    expect((await call("edit_file", { path: unix, old_text: "a\r\nb", new_text: "A\r\nB\nB2" })).error).toBe(false);
    expect(readFileSync(unix, "utf8")).toBe("A\nB\nB2\nc\n");
  });

  it("edit_file keeps a BOM and treats $ patterns in old_text and new_text as literal text", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "bom.txt");
    writeFileSync(target, "\uFEFFconst a = 1;\n");
    const insert = "[$&][$1][$$][$`][$']";
    expect((await call("edit_file", { path: target, old_text: "1", new_text: insert })).error).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(`\uFEFFconst a = ${insert};\n`);
    expect((await call("edit_file", { path: target, old_text: "$&", new_text: "literal" })).error).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(`\uFEFFconst a = [literal][$1][$$][$\`][$'];\n`);
    expect(readFileSync(target)[0]).toBe(0xef);
  });

  it("edit_file refuses several matches without writing, names their lines, and replace_all takes them all", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "dup.txt");
    const original = "dup keep\ndup\nkeep\ndup\n";
    writeFileSync(target, original);
    const many = await call("edit_file", { path: target, old_text: "dup", new_text: "x" });
    expect(many.error).toBe(true);
    expect(many.text).toContain("3 places");
    expect(many.text).toContain("lines 1, 2, 4");
    expect(many.text).toContain("replace_all: true");
    expect(readFileSync(target, "utf8")).toBe(original);
    expect(readdirSync(join(home, "Documents"))).toEqual(["dup.txt"]);

    const all = await call("edit_file", { path: target, old_text: "dup", new_text: "DUP", replace_all: true });
    expect(all.error).toBe(false);
    expect(all.text).toMatch(/replaced 3 occurrences/);
    expect(readFileSync(target, "utf8")).toBe("DUP keep\nDUP\nkeep\nDUP\n");

    const flood = join(home, "Documents", "flood.txt");
    writeFileSync(flood, Array.from({ length: 25 }, (_, index) => `hit ${index + 1}\n`).join(""));
    const flooded = await call("edit_file", { path: flood, old_text: "hit", new_text: "x" });
    expect(flooded.error).toBe(true);
    expect(flooded.text).toContain("25 places");
    expect(flooded.text).toContain("lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, and 15 more");
    expect(readFileSync(flood, "utf8")).toContain("hit 25");
  });

  it("edit_file writes nothing for no match, binary content, bad arguments, a folder, a missing file or over 10 MB", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "plain.txt");
    writeFileSync(target, "hello\n");
    const absent = await call("edit_file", { path: target, old_text: "nope", new_text: "x" });
    expect(absent.error).toBe(true);
    expect(absent.text).toMatch(/not found/);
    expect(readFileSync(target, "utf8")).toBe("hello\n");

    const binary = join(home, "Documents", "binary.bin");
    const raw = Buffer.from([0x00, 0xff, 0xfe, 0x41, 0x00]);
    writeFileSync(binary, raw);
    for (const oldText of ["A", "A\u0000"]) {
      const rejected = await call("edit_file", { path: binary, old_text: oldText, new_text: "B" });
      expect(rejected.error, JSON.stringify(oldText)).toBe(true);
      expect(rejected.text).toMatch(/not plain text/);
    }
    expect(readFileSync(binary).equals(raw)).toBe(true);

    expect(await call("edit_file", { path: join(home, "Documents"), old_text: "a", new_text: "b" })).toEqual({
      text: `${join(home, "Documents")} is a folder: edit a file inside it.`,
      error: true,
    });
    for (const args of [
      { path: target, old_text: "", new_text: "x" },
      { path: target, new_text: "x" },
      { path: target, old_text: "hello" },
      { path: target, old_text: "hello", new_text: 5 },
      { path: target, old_text: "hello", new_text: "x", replace_all: "yes" },
    ]) {
      const answer = await call("edit_file", args);
      expect(answer.error, JSON.stringify(args)).toBe(true);
      expect(answer.text).toMatch(/old_text|new_text|replace_all/);
    }
    expect((await call("edit_file", { path: join(home, "Documents", "missing.txt"), old_text: "a", new_text: "b" })).text).toMatch(/ENOENT/);
    expect(readFileSync(target, "utf8")).toBe("hello\n");

    const big = join(home, "Documents", "big.txt");
    writeFileSync(big, Buffer.alloc(HOST_FILE_READ_LIMIT + 1, 0x61));
    const tooBig = await call("edit_file", { path: big, old_text: "a", new_text: "b" });
    expect(tooBig.error).toBe(true);
    expect(tooBig.text).toMatch(/files up to 10 MB can be edited/);
  });

  it.skipIf(process.platform === "win32")("edit_file keeps the file's permissions and follows a link to the real file", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "run.sh");
    writeFileSync(target, "#!/bin/sh\necho old\n");
    chmodSync(target, 0o755);
    expect((await call("edit_file", { path: target, old_text: "old", new_text: "new" })).error).toBe(false);
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(readFileSync(target, "utf8")).toBe("#!/bin/sh\necho new\n");

    const real = join(home, "Documents", "real.txt");
    const link = join(home, "Documents", "link.txt");
    writeFileSync(real, "one\n");
    symlinkSync(real, link);
    expect((await call("edit_file", { path: link, old_text: "one", new_text: "two" })).error).toBe(false);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("two\n");
    expect(readdirSync(join(home, "Documents")).sort()).toEqual(["link.txt", "real.txt", "run.sh"]);
  });

  it("search_text finds literal text in one file, ignoring case unless case_sensitive is true", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "notes.md");
    writeFileSync(target, "alpha one\nbeta\nan ALPHA two\n");
    expect(await call("search_text", { path: target, pattern: "alpha" })).toEqual({
      text: `${target} (2 matches):\nnotes.md:1: alpha one\nnotes.md:3: an ALPHA two`,
      error: false,
    });
    expect(await call("search_text", { path: target, pattern: "alpha", case_sensitive: true })).toEqual({
      text: `${target} (1 match):\nnotes.md:1: alpha one`,
      error: false,
    });
    expect(await call("search_text", { path: target, pattern: "missing" })).toEqual({ text: `${target}\n(no matches)`, error: false });
    expect(await call("search_text", { path: "~/Documents/notes.md", pattern: "beta" })).toEqual({ text: `${target} (1 match):\nnotes.md:2: beta`, error: false });
    expect((await call("search_text", { path: "notes.md", pattern: "alpha" })).text).toMatch(/full path/);
  });

  it("search_text treats pattern literally unless regex is true, and rejects invalid regular expressions", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "code.ts");
    writeFileSync(target, "const total = a.b + 1;\nconst aXb = 2;\nfunction run() {}\n");
    expect(await call("search_text", { path: target, pattern: "a.b", case_sensitive: true })).toEqual({
      text: `${target} (1 match):\ncode.ts:1: const total = a.b + 1;`,
      error: false,
    });
    expect(await call("search_text", { path: target, pattern: "a\\.b", regex: true, case_sensitive: true })).toEqual({
      text: `${target} (1 match):\ncode.ts:1: const total = a.b + 1;`,
      error: false,
    });
    expect(await call("search_text", { path: target, pattern: "const\\s+\\w+", regex: true, case_sensitive: true })).toEqual({
      text: `${target} (2 matches):\ncode.ts:1: const total = a.b + 1;\ncode.ts:2: const aXb = 2;`,
      error: false,
    });
    expect((await call("search_text", { path: target, pattern: "^CONST", regex: true })).text).toContain("(2 matches)");
    expect(await call("search_text", { path: target, pattern: "^$", regex: true })).toEqual({ text: `${target}\n(no matches)`, error: false });
    const bad = await call("search_text", { path: target, pattern: "const (", regex: true });
    expect(bad.error).toBe(true);
    expect(bad.text).toMatch(/Invalid regular expression/);
  });

  it("search_text walks a folder in name order and skips links, VCS and build folders, binaries and files over 2 MB", async () => {
    const { root, home, call } = fixture();
    const tree = join(root, "tree");
    const put = (relative: string, data: string | Buffer) => {
      const full = join(tree, relative);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
    };
    put("b.txt", "needle b\n");
    put("a.txt", "needle a\n");
    put("src/z.ts", "needle z\n");
    put("src/a.py", "needle py\n");
    for (const skipped of [".git", "node_modules", ".venv", "__pycache__", "dist", "build", "target"]) put(`${skipped}/x.txt`, `needle ${skipped}\n`);
    put("binary.dat", Buffer.from("needle\u0000binary\n"));
    put("huge.txt", "needle " + "x".repeat(HOST_FILE_SEARCH_FILE_LIMIT));
    put("exactly-2mb.txt", "needle " + "x".repeat(HOST_FILE_SEARCH_FILE_LIMIT - 7));
    const outside = join(root, "outside");
    writeFileSync(join(outside, "hidden.txt"), "needle outside\n");
    symlinkSync(outside, join(tree, "linked"), process.platform === "win32" ? "junction" : "dir");
    if (process.platform !== "win32") symlinkSync(join(outside, "hidden.txt"), join(tree, "linked-file.txt"));

    const answer = await call("search_text", { path: tree, pattern: "needle" });
    expect(answer.error).toBe(false);
    const rows = answer.text.split("\n");
    expect(rows[0]).toBe(`${tree} (5 matches):`);
    expect(rows.slice(1, 3)).toEqual(["a.txt:1: needle a", "b.txt:1: needle b"]);
    expect(rows[3]).toMatch(/^exactly-2mb\.txt:1: needle x+…$/);
    expect(rows[3]!.length).toBeLessThanOrEqual("exactly-2mb.txt:1: ".length + HOST_FILE_SEARCH_EXCERPT);
    expect(rows.slice(4)).toEqual(["src/a.py:1: needle py", "src/z.ts:1: needle z"]);
    expect(answer.text).not.toMatch(/\.git|node_modules|\.venv|__pycache__|dist\/|build\/|target\/|binary\.dat|huge\.txt|outside|linked/);

    const empty = join(home, "Documents");
    expect(await call("search_text", { path: empty, pattern: "needle" })).toEqual({ text: `${empty}\n(no matches)`, error: false });
  });

  it("search_text file_glob filters by name, folder path, braces and **", async () => {
    const { home, call } = fixture();
    const tree = join(home, "glob");
    const put = (relative: string, token: string) => {
      const full = join(tree, relative);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `${token}\n`);
    };
    put("root.ts", "find root-ts");
    put("root.tsx", "find root-tsx");
    put("root.js", "find root-js");
    put("src/a.ts", "find src-ts");
    put("src/a.py", "find src-py");
    put("src/a.js", "find src-js");
    put("src/deep/b.py", "find deep-py");
    put("src/deep/b.js", "find deep-js");
    put("other/c.py", "find other-py");
    const names = async (file_glob: string) => {
      const answer = await call("search_text", { path: tree, pattern: "find", file_glob });
      expect(answer.error, file_glob).toBe(false);
      return answer.text.endsWith("(no matches)") ? [] : answer.text.split("\n").slice(1).map((row) => row.split(":")[0]);
    };
    expect(await names("*.ts")).toEqual(["root.ts", "src/a.ts"]);
    expect(await names("*.{ts,tsx}")).toEqual(["root.ts", "root.tsx", "src/a.ts"]);
    expect(await names("*.{ts,js}")).toEqual(["root.js", "root.ts", "src/a.js", "src/a.ts", "src/deep/b.js"]);
    expect(await names("src/*.py")).toEqual(["src/a.py"]);
    expect(await names("**/*.js")).toEqual(["root.js", "src/a.js", "src/deep/b.js"]);
    expect(await names("src/**/*.py")).toEqual(["src/a.py", "src/deep/b.py"]);
    expect(await names("*.{md,txt}")).toEqual([]);
    const bad = await call("search_text", { path: tree, pattern: "find", file_glob: "" });
    expect(bad.error).toBe(true);
    expect(bad.text).toMatch(/file_glob/);
  });

  it("search_text caps matches, notes the cut, validates arguments and keeps excerpts short without splitting surrogate pairs", async () => {
    const { home, call } = fixture();
    const many = join(home, "Documents", "many.txt");
    writeFileSync(many, Array.from({ length: 60 }, (_, index) => `item ${index + 1}`).join("\n") + "\n");
    const first = await call("search_text", { path: many, pattern: "item" });
    expect(first.error).toBe(false);
    const firstRows = first.text.split("\n");
    expect(firstRows[0]).toBe(`${many} (50 matches shown, more exist):`);
    expect(firstRows[1]).toBe("many.txt:1: item 1");
    expect(firstRows[50]).toBe("many.txt:50: item 50");
    expect(firstRows[51]).toMatch(/first 50 matching lines/);
    expect(first.text).not.toContain("many.txt:51:");

    const exact = await call("search_text", { path: many, pattern: "item", max_matches: 60 });
    expect(exact.text.split("\n")[0]).toBe(`${many} (60 matches):`);
    expect(exact.text).not.toMatch(/showing the first|more exist/);

    const five = await call("search_text", { path: many, pattern: "item", max_matches: 5 });
    expect(five.text.split("\n")[0]).toBe(`${many} (5 matches shown, more exist):`);
    expect(five.text).not.toContain("many.txt:6:");
    expect(five.text).toContain("first 5 matching lines");

    for (const args of [
      { pattern: "" },
      { pattern: "item", regex: "yes" },
      { pattern: "item", case_sensitive: 1 },
      { pattern: "item", max_matches: 0 },
      { pattern: "item", max_matches: 1.5 },
      { pattern: "item", max_matches: "10" },
      { pattern: "item", max_matches: HOST_FILE_SEARCH_MAX_MATCHES + 1 },
    ]) {
      const answer = await call("search_text", { path: many, ...args });
      expect(answer.error, JSON.stringify(args)).toBe(true);
    }
    expect((await call("search_text", { path: many, pattern: "item", max_matches: 1 })).error).toBe(false);
    expect((await call("search_text", { path: many, pattern: "item", max_matches: HOST_FILE_SEARCH_MAX_MATCHES })).error).toBe(false);

    const long = join(home, "Documents", "long.txt");
    writeFileSync(long, `${"a".repeat(300)} needle ${"b".repeat(300)}\n${"😀".repeat(200)}xy needle ${"b".repeat(400)}\n`);
    const found = await call("search_text", { path: long, pattern: "needle" });
    expect(found.error).toBe(false);
    const rows = found.text.split("\n").slice(1);
    expect(rows).toHaveLength(2);
    const firstExcerpt = rows[0]!.slice("long.txt:1: ".length);
    expect(firstExcerpt).toContain("needle");
    expect(firstExcerpt.length).toBeLessThanOrEqual(HOST_FILE_SEARCH_EXCERPT);
    expect(firstExcerpt.startsWith("…")).toBe(true);
    expect(firstExcerpt.endsWith("…")).toBe(true);
    expect(rows[1]).toContain("needle");
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(lone.test(rows[1]!)).toBe(false);
    expect(lone.test(found.text)).toBe(false);

    // Even at the 150-match ceiling with excerpt-sized lines, one answer stays within the output budget.
    const fat = join(home, "Documents", "fat.txt");
    writeFileSync(fat, Array.from({ length: 150 }, () => `${"w".repeat(200)} item ${"z".repeat(200)}`).join("\n") + "\n");
    const capped = await call("search_text", { path: fat, pattern: "item", max_matches: 150 });
    expect(capped.error).toBe(false);
    expect(capped.text).toContain("150 matches");
    expect(capped.text.length).toBeLessThan(HOST_FILE_SEARCH_CHARS + 500);

    // Long relative names make 150 matches more than the answer may carry: the output cap stops it early and says so.
    const deep = join(home, "output-cap", ...Array.from({ length: 4 }, (_, index) => `${index}${"d".repeat(49)}`), "fat.txt");
    mkdirSync(dirname(deep), { recursive: true });
    writeFileSync(deep, Array.from({ length: 150 }, () => `${"w".repeat(200)} item ${"z".repeat(200)}`).join("\n") + "\n");
    const cut = await call("search_text", { path: join(home, "output-cap"), pattern: "item", max_matches: 150 });
    expect(cut.error).toBe(false);
    const shown = Number(/\((\d+) matches shown, more exist\):/.exec(cut.text)?.[1]);
    expect(shown).toBeGreaterThan(50);
    expect(shown).toBeLessThan(150);
    expect(cut.text).toContain(`(${shown} matches shown, more exist):`);
    expect(cut.text).toMatch(new RegExp(`stopped at \\d+ characters after ${shown} matching lines`));
    expect(cut.text.length).toBeLessThan(HOST_FILE_SEARCH_CHARS + 500);
  });

  it("edit_file refuses a binary file whose NUL byte survives UTF-8 decoding (#1)", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "nul-only.bin");
    const raw = Buffer.from([0x41, 0x00]);
    writeFileSync(target, raw);
    const rejected = await call("edit_file", { path: target, old_text: "A", new_text: "B" });
    expect(rejected.error).toBe(true);
    expect(rejected.text).toMatch(/not plain text/);
    expect(readFileSync(target).equals(raw)).toBe(true);
  });

  it("edit_file treats overlapping matches as ambiguous unless replace_all is true (#2)", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "overlap.txt");
    writeFileSync(target, "aaa");
    const rejected = await call("edit_file", { path: target, old_text: "aa", new_text: "X" });
    expect(rejected.error).toBe(true);
    expect(rejected.text).toContain("matches 2 places");
    expect(rejected.text).toContain("(lines 1, 1)");
    expect(rejected.text).toContain("replace_all: true");
    expect(readFileSync(target, "utf8")).toBe("aaa");

    writeFileSync(target, "aaaaa");
    const all = await call("edit_file", { path: target, old_text: "aa", new_text: "X", replace_all: true });
    expect(all.error).toBe(false);
    expect(all.text).toMatch(/replaced 2 occurrences/);
    expect(readFileSync(target, "utf8")).toBe("XXa");

    // A leading newline in old_text on a single CRLF line break is one match, never two (CR+LF and LF).
    const crlf = join(home, "Documents", "leading-nl-crlf.txt");
    writeFileSync(crlf, "alpha\r\nbeta\r\n");
    const single = await call("edit_file", { path: crlf, old_text: "\nbeta", new_text: "\ngamma" });
    expect(single.error).toBe(false);
    expect(readFileSync(crlf, "utf8")).toBe("alpha\r\ngamma\r\n");
  });

  it("edit_file counts line numbers the same way as splitLines for lone CR line endings (#3)", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "cr-only.txt");
    writeFileSync(target, "a\rb\rb");
    const rejected = await call("edit_file", { path: target, old_text: "b", new_text: "x" });
    expect(rejected.error).toBe(true);
    expect(rejected.text).toContain("matches 2 places");
    expect(rejected.text).toContain("(lines 2, 3)");
    expect(readFileSync(target, "utf8")).toBe("a\rb\rb");
  });

  it("edit_file scans a flood of matches without keeping every match (#4)", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "flood-10mb.txt");
    const raw = "a".repeat(HOST_FILE_READ_LIMIT);
    writeFileSync(target, raw);
    const started = performance.now();
    const answer = await call("edit_file", { path: target, old_text: "a", new_text: "b" });
    expect(answer.error).toBe(true);
    expect(answer.text).toContain(`matches ${HOST_FILE_READ_LIMIT} places`);
    expect(answer.text).toContain("lines 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, and 10485750 more");
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(readFileSync(target, "utf8")).toBe(raw);
  }, 30_000);

  it("edit_file rejects an oversized edit from its projected UTF-8 size before building the output (#5)", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "grow.txt");
    const raw = "a".repeat(HOST_FILE_READ_LIMIT);
    writeFileSync(target, raw);
    // 10,240 matches × 102,400 replacement bytes would be about 1 GB: the size is known before any string is built.
    const started = performance.now();
    const rejected = await call("edit_file", { path: target, old_text: "a".repeat(1024), new_text: "x".repeat(102_400), replace_all: true });
    expect(rejected.error).toBe(true);
    expect(rejected.text).toBe("Files up to 25 MB can be saved.");
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(readFileSync(target, "utf8")).toBe(raw);
  });

  it("file_glob matching rejects a backtracking pattern immediately without RegExp (#6)", async () => {
    const pattern = "*a".repeat(12) + "b";
    const matches = compileGlob(pattern);
    const name = "a".repeat(24) + "!";
    const started = performance.now();
    for (let round = 0; round < 20; round++) expect(matches(name)).toBe(false);
    expect(performance.now() - started).toBeLessThan(5);
    expect(matches("a".repeat(24) + "b")).toBe(true);
    expect(compileGlob("src/**/*.{ts,tsx}")("src/deep/nested/a.tsx")).toBe(true);
    expect(compileGlob("src/*.ts")("src/deep/a.ts")).toBe(false);

    const { home, call } = fixture();
    const tree = join(home, "redos");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, name), "needle\n");
    const searchStarted = performance.now();
    const answer = await call("search_text", { path: tree, pattern: "needle", file_glob: pattern });
    expect(answer.error).toBe(false);
    expect(answer.text).toContain("(no matches)");
    expect(performance.now() - searchStarted).toBeLessThan(2_000);
  });

  it("search_text skips only directories named build/dist and still searches plain files with those names (#7)", async () => {
    const { home, call } = fixture();
    const tree = join(home, "skip-names");
    mkdirSync(join(tree, "sub", "build"), { recursive: true });
    mkdirSync(join(tree, "sub", "dist"), { recursive: true });
    mkdirSync(join(tree, "sub", "target"), { recursive: true });
    writeFileSync(join(tree, "build"), "needle file named build\n");
    writeFileSync(join(tree, "dist"), "needle file named dist\n");
    writeFileSync(join(tree, "sub", "build", "inside.txt"), "needle inside build folder\n");
    writeFileSync(join(tree, "sub", "dist", "inside.txt"), "needle inside dist folder\n");
    writeFileSync(join(tree, "sub", "target", "inside.txt"), "needle inside target folder\n");
    const answer = await call("search_text", { path: tree, pattern: "needle" });
    expect(answer.error).toBe(false);
    expect(answer.text.split("\n")[0]).toBe(`${tree} (2 matches):`);
    expect(answer.text).toContain("build:1: needle file named build");
    expect(answer.text).toContain("dist:1: needle file named dist");
    expect(answer.text).not.toContain("inside");
  });

  it("search_text walks folders in ascending name order before applying the file cap (#8)", async () => {
    const { home } = fixture();
    const tree = join(home, "ordered");
    const put = (relative: string, data: string) => {
      const full = join(tree, relative);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
    };
    put("a/1.txt", "needle a1\n");
    put("a/2.txt", "needle a2\n");
    put("z/1.txt", "needle z1\n");
    put("z/2.txt", "needle z2\n");
    const result = await searchText(home, { path: tree, pattern: "needle" }, 2);
    expect(result.isError).toBeUndefined();
    const lines = result.content.map((part) => part.text).join("\n").split("\n");
    expect(lines).toEqual([
      `${tree} (2 matches shown, more files were not searched):`,
      "a/1.txt:1: needle a1",
      "a/2.txt:1: needle a2",
      "(stopped after 2 files)",
    ]);
  });

  it("search_text interrupts a catastrophic regular expression within its time budget (#9)", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "evil.txt");
    writeFileSync(target, `${"a".repeat(30)}!\n`);
    // The same text as a literal is searched with indexOf, never the RegExp engine.
    const asText = await call("search_text", { path: target, pattern: "^(a+)+$" });
    expect(asText.error).toBe(false);
    expect(asText.text).toContain("(no matches)");

    const started = performance.now();
    const answer = await call("search_text", { path: target, pattern: "^(a+)+$", regex: true });
    const elapsed = performance.now() - started;
    expect(answer.error).toBe(true);
    expect(answer.text).toBe("Regular expression search timed out; simplify pattern or narrow the search.");
    expect(elapsed).toBeLessThan(HOST_FILE_SEARCH_REGEX_TIMEOUT_MS + 2_000);
  }, 10_000);

  it("search_text tells 'more exist' apart from 'more files were not searched' (#10)", async () => {
    const { home } = fixture();
    const tree = join(home, "headed");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "a.txt"), "needle one\nneedle two\n");
    writeFileSync(join(tree, "b.txt"), "needle three\n");
    const run = async (args: Record<string, unknown>, fileLimit?: number) => {
      const result = await searchText(home, { path: tree, pattern: "needle", ...args }, fileLimit);
      expect(result.isError).toBeUndefined();
      return result.content.map((part) => part.text).join("\n");
    };

    const cappedOnly = await run({}, 1);
    expect(cappedOnly.split("\n")[0]).toBe(`${tree} (2 matches shown, more files were not searched):`);
    expect(cappedOnly).toContain("(stopped after 1 files)");
    expect(cappedOnly).not.toContain("more exist");

    const moreMatches = await run({ max_matches: 1 }, 2);
    expect(moreMatches.split("\n")[0]).toBe(`${tree} (1 match shown, more exist):`);
    expect(moreMatches).toContain("first 1 matching lines");
    expect(moreMatches).not.toContain("more files were not searched");

    const both = await run({ max_matches: 1 }, 1);
    expect(both.split("\n")[0]).toBe(`${tree} (1 match shown, more exist):`);
    expect(both).toContain("first 1 matching lines");
    expect(both).toContain("(stopped after 1 files)");
  });

  it("edit_file counts huge overlapping matches with linear-time KMP", async () => {
    const { home, call } = fixture();
    const single = join(home, "Documents", "overlap-kmp.txt");
    const singleBody = "a".repeat(128 * 1024);
    writeFileSync(single, singleBody);
    const singleStarted = performance.now();
    const singleAnswer = await call("edit_file", { path: single, old_text: "a".repeat(64 * 1024), new_text: "b" });
    const singleElapsed = performance.now() - singleStarted;
    expect(singleAnswer.error).toBe(true);
    expect(singleAnswer.text).toContain("matches 65537 places");
    expect(singleElapsed).toBeLessThan(2_000);
    expect(readFileSync(single, "utf8")).toBe(singleBody);

    const multi = join(home, "Documents", "overlap-kmp-lines.txt");
    const multiBody = "a\n".repeat(40_000);
    writeFileSync(multi, multiBody);
    const multiStarted = performance.now();
    const multiAnswer = await call("edit_file", { path: multi, old_text: "a\n".repeat(20_000), new_text: "b\n" });
    const multiElapsed = performance.now() - multiStarted;
    expect(multiAnswer.error).toBe(true);
    expect(multiAnswer.text).toContain("matches 20001 places");
    expect(multiElapsed).toBeLessThan(2_000);
    expect(readFileSync(multi, "utf8")).toBe(multiBody);
  }, 30_000);

  it("search_text folds Greek sigma case-insensitively for literal searches", async () => {
    const { home, call } = fixture();
    const upper = join(home, "Documents", "greek-upper.txt");
    writeFileSync(upper, "ΟΣ\n");
    for (const pattern of ["σ", "ς"]) {
      const answer = await call("search_text", { path: upper, pattern });
      expect(answer.error, pattern).toBe(false);
      expect(answer.text).toBe(`${upper} (1 match):\ngreek-upper.txt:1: ΟΣ`);
    }

    const lower = join(home, "Documents", "greek-lower.txt");
    writeFileSync(lower, "ος\n");
    const answer = await call("search_text", { path: lower, pattern: "Σ" });
    expect(answer.error).toBe(false);
    expect(answer.text).toBe(`${lower} (1 match):\ngreek-lower.txt:1: ος`);
  });

  it("search_text keeps match offsets exact for Turkish İ in literal search excerpts", async () => {
    const { home, call } = fixture();
    const target = join(home, "Documents", "turkish.txt");
    writeFileSync(target, `${"İ".repeat(100)}needle${"x".repeat(300)}\n`);
    const answer = await call("search_text", { path: target, pattern: "needle" });
    expect(answer.error).toBe(false);
    const rows = answer.text.split("\n");
    expect(rows[0]).toBe(`${target} (1 match):`);
    expect(rows[1]!.startsWith("turkish.txt:1: ")).toBe(true);
    const found = rows[1]!.slice("turkish.txt:1: ".length);
    expect(found).toContain("needle");
    expect(found.length).toBeLessThanOrEqual(HOST_FILE_SEARCH_EXCERPT);
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(lone.test(found)).toBe(false);
  });

  it("search_text caps examined entries when a file_glob matches nothing", async () => {
    const { home } = fixture();
    const tree = join(home, "entry-cap");
    mkdirSync(tree, { recursive: true });
    for (let index = 0; index < 5; index++) writeFileSync(join(tree, `note-${index}.txt`), "needle\n");
    const result = await searchText(home, { path: tree, pattern: "needle", file_glob: "*.rs" }, undefined, 3);
    expect(result.isError).toBeUndefined();
    expect(result.content.map((part) => part.text).join("\n")).toBe(`${tree}\n(no matches) (stopped after examining 3 entries)`);
  });

  it("search_text runs a simple regular expression across multiple files", async () => {
    const { home, call } = fixture();
    const tree = join(home, "regex-files");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "a.txt"), "item 1\nskip\n");
    writeFileSync(join(tree, "b.txt"), "item 22\nitem 3\n");
    writeFileSync(join(tree, "c.txt"), "nothing\n");
    const answer = await call("search_text", { path: tree, pattern: "item\\s+\\d+", regex: true });
    expect(answer.error).toBe(false);
    expect(answer.text).toBe(`${tree} (3 matches):\na.txt:1: item 1\nb.txt:1: item 22\nb.txt:2: item 3`);
  });

  describe("a credential in a file", () => {
    const body = Array.from({ length: 26 }, (_, row) => `${String.fromCharCode(65 + row).repeat(8)}${"Zm9vYmFyYmF6cXV4".repeat(4)}`.slice(0, 64));
    const label = "RSA PRIVATE KEY";
    const pem = [`-----BEGIN ${label}-----`, ...body, `-----END ${label}-----`];
    const token = `sk-ant-${"a1B2c3D4".repeat(6)}`;
    /** The key lines, or pieces of the token, a chat model would get: its runtime masks each answer once more. */
    const leaked = (answer: string) => {
      const seen = redactSecretsInText(answer);
      return [...body.map((line) => line.slice(0, 16)), token.slice(0, 15), token.slice(-15)].filter((piece) => seen.includes(piece));
    };

    it.each([["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"]])("hides a private key from a read that starts or ends inside it, with every line keeping its number (%s)", async (_name, eol) => {
      const { home, call } = fixture();
      const file = join(home, "server.pem");
      writeFileSync(file, ["before", ...pem, "after", ""].join(eol));
      for (const range of [{ start_line: 3 }, { start_line: 10, end_line: 12 }, { end_line: 9 }, { start_line: 1, end_line: 400 }]) {
        const { text, error } = await call("read_file", { path: file, ...range });
        expect(error).toBe(false);
        expect(leaked(text), JSON.stringify(range)).toEqual([]);
      }
      const whole = (await call("read_file", { path: file, start_line: 1 })).text.split("\n");
      expect(whole[0]).toContain("(lines 1-30 of 30)");
      expect(whole[2]).toBe(`L2: ${pem[0]}`);
      expect(whole[29]).toBe(`L29: ${pem.at(-1)}`);
      expect(whole[30]).toBe("L30: after");
      expect(leaked((await call("read_file", { path: file })).text)).toEqual([]);
    });

    it("hides a private key where a long read stops inside it, at 400 lines or at the page size", async () => {
      const { home, call } = fixture();
      const long = join(home, "long.txt");
      writeFileSync(long, [...Array.from({ length: HOST_FILE_READ_LINES - 10 }, () => "x"), ...pem, "after"].join("\n"));
      const first = (await call("read_file", { path: long, start_line: 1, end_line: 1_000 })).text;
      expect(first).toContain(`next start_line: ${HOST_FILE_READ_LINES + 1}`);
      expect(leaked(first)).toEqual([]);
      const second = (await call("read_file", { path: long, start_line: HOST_FILE_READ_LINES + 1 })).text;
      expect(leaked(second)).toEqual([]);
      expect(second.split("\n").at(-1)).toBe(`L${HOST_FILE_READ_LINES - 10 + pem.length + 1}: after`);

      const wide = join(home, "wide.txt");
      writeFileSync(wide, [...Array.from({ length: 65 }, () => "x".repeat(3_990)), "y".repeat(1_600), ...pem, ...Array.from({ length: 20 }, () => "x".repeat(3_990))].join("\n"));
      const page = (await call("read_file", { path: wide, start_line: 1, end_line: 400 })).text;
      expect(page).toContain("next start_line");
      expect(leaked(page)).toEqual([]);
    });

    it("hides a key that the cut of a long line falls inside", async () => {
      const { home, call } = fixture();
      const file = join(home, "line.txt");
      writeFileSync(file, `${"x ".repeat(1_990)}${token} end\n${"x ".repeat(1_900)}${pem.join("\\n")} end\n`);
      expect(leaked((await call("read_file", { path: file, start_line: 1 })).text)).toEqual([]);
    });

    it("hides a private key and a token from a search, and never says what is in the hidden part", async () => {
      const { home, call } = fixture();
      const file = join(home, "notes.txt");
      writeFileSync(file, ["before", ...pem, `${"word ".repeat(60)}${token} needle ${"word ".repeat(60)}`, "needle again"].join("\n"));
      for (const args of [{ pattern: "Zm9v" }, { pattern: "^[A-Za-z0-9+/]{40,}$", regex: true }, { pattern: "BBBBBBBB" }, { pattern: token.slice(20) }]) {
        for (const path of [file, home]) expect((await call("search_text", { ...args, path })).text, args.pattern).toContain("(no matches)");
      }
      const { text } = await call("search_text", { pattern: "needle", path: file });
      expect(leaked(text)).toEqual([]);
      expect(text).toContain("notes.txt:30: ");
      expect(text).toContain("notes.txt:31: needle again");
    });

    it("keeps the start of a token hidden when an excerpt leaves its prefix out", async () => {
      const { home, call } = fixture();
      const file = join(home, "long-token.txt");
      const long = `sk-ant-${"a1B2c3D4".repeat(20)}`;
      writeFileSync(file, `${"word ".repeat(60)}${long} needle ${"word ".repeat(60)}`);
      const { text } = await call("search_text", { pattern: "needle", path: file });
      expect(redactSecretsInText(text)).not.toContain("a1B2c3D4");
      expect(text).toContain("needle");
    });

    it("gives a text file that holds one as text only, never as base64", async () => {
      const { home, call } = fixture();
      const file = join(home, "id_rsa");
      writeFileSync(file, pem.join("\n"));
      const encoded = await call("read_file", { path: file, encoding: "base64" });
      expect(encoded).toEqual({ text: `${file} holds a key or password. Read it with encoding utf8: those parts are hidden there.`, error: true });
      writeFileSync(join(home, "plain.txt"), "nothing hidden");
      expect((await call("read_file", { path: join(home, "plain.txt"), encoding: "base64" })).text).toContain(Buffer.from("nothing hidden").toString("base64"));
    });

    it("is still what edit_file changes", async () => {
      const { home, call } = fixture();
      const file = join(home, "server.pem");
      writeFileSync(file, ["before", ...pem].join("\n"));
      expect((await call("edit_file", { path: file, old_text: "before", new_text: "changed" })).error).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(["changed", ...pem].join("\n"));
      expect((await call("edit_file", { path: file, old_text: body[3]!, new_text: "gone" })).error).toBe(false);
      expect(readFileSync(file, "utf8")).not.toContain(body[3]!);
    });
  });

  it("search_text says when the file it was given is too large to search", async () => {
    const { home, call } = fixture();
    const file = join(home, "large.log");
    writeFileSync(file, `needle\n${"x".repeat(HOST_FILE_SEARCH_FILE_LIMIT)}`);
    expect(await call("search_text", { pattern: "needle", path: file })).toEqual({ text: `${file} is 2.0 MB; files up to 2 MB can be searched.`, error: true });
  });
});
