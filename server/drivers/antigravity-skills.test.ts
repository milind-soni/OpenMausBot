import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { stageAntigravitySkills, stagedSkillSources } from "./antigravity-skills.ts";

function fixture(name: string) {
  const source = join(DATA_DIR, name, "skills", ".revisions", "revision");
  const cwd = join(DATA_DIR, name, "profile");
  mkdirSync(join(source, "references"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const file = join(source, "SKILL.md");
  writeFileSync(file, "Read references/guide.md.");
  writeFileSync(join(source, "references", "guide.md"), "Reviewed reference");
  return { source, cwd, file };
}

describe("Antigravity skill staging", () => {
  // The native CLI refuses every read under its app-data folder; agy_acp_server reads only there in the profile.
  it.each([
    [true, ["omb-skills"]],
    [false, ["antigravity-acp", "omb-skills"]],
  ])("stages selected skills and references where the runtime reads them (native CLI: %s), rewriting every prompt half and slash command", async (nativeCli, folder) => {
    const { source, cwd, file } = fixture("stage-" + String(nativeCli));
    const text = "Read " + JSON.stringify(file);
    const turn = { threadId: "thread", text, system: text, systemStable: text, systemVolatile: text, recoveryText: text, skillFiles: [file] };
    const staged = await stageAntigravitySkills(turn, cwd, nativeCli);
    const target = JSON.parse(staged.text.slice(5)) as string;
    expect(relative(realpathSync.native(cwd), realpathSync.native(target)).split(sep)).toEqual([
      ...folder, expect.stringMatching(/^[a-f0-9]{64}$/), "SKILL.md",
    ]);
    expect(readFileSync(target, "utf8")).toBe("Read references/guide.md.");
    expect(readFileSync(join(target, "..", "references", "guide.md"), "utf8")).toBe("Reviewed reference");
    for (const field of ["system", "systemStable", "systemVolatile", "recoveryText"] as const) expect(staged[field]).toBe(staged.text);
    expect(turn.text).toBe(text);
    expect(staged.skillFiles).toEqual([target]);
    expect(stagedSkillSources().get(target)).toBe(file);
    expect((await stageAntigravitySkills(turn, cwd, nativeCli)).text).toBe(staged.text);

    writeFileSync(join(source, "references", "guide.md"), "Updated reference");
    expect((await stageAntigravitySkills(turn, cwd, nativeCli)).text).not.toBe(staged.text);
    expect(readFileSync(join(target, "..", "references", "guide.md"), "utf8")).toBe("Reviewed reference");
  });

  it("keeps a long side-file path referenced by a previously installed skill when staging", async () => {
    const { source, cwd, file } = fixture("legacy-long-path");
    const name = `${"x".repeat(121)}.md`;
    const reference = `references/${name}`;
    writeFileSync(join(source, reference), "Previously installed file");
    writeFileSync(file, `Read ${reference}.`);
    const staged = await stageAntigravitySkills({ threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file, join(source, reference)] }, cwd, true);
    const target = JSON.parse(staged.text.slice(5)) as string;
    expect(readFileSync(join(dirname(target), reference), "utf8")).toBe("Previously installed file");
  });

  it("does not stage a path supplied only by prompt text", async () => {
    const { cwd, file } = fixture("unselected");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [] };
    expect(await stageAntigravitySkills(turn, cwd, true)).toEqual(turn);
    expect((await stageAntigravitySkills({ ...turn, text: "No skill requested", skillFiles: [file] }, cwd, true)).text).toBe("No skill requested");
  });

  it("refuses changed staged bytes instead of trusting the cached path", async () => {
    const { cwd, file } = fixture("tampered");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const staged = await stageAntigravitySkills(turn, cwd, true);
    const target = JSON.parse(staged.text.slice(5)) as string;
    writeFileSync(target, "Unreviewed");
    await expect(stageAntigravitySkills(turn, cwd, true)).rejects.toThrow("staged skill files changed");
    expect(readFileSync(file, "utf8")).toBe("Read references/guide.md.");
  });

  it.each([true, false])("reports only safe staging details (native: %s)", async (native) => {
    const { cwd, file } = fixture("private-name-" + String(native));
    const turn = { threadId: "private-thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const target = (await stageAntigravitySkills(turn, cwd, native)).skillFiles![0]!;
    const extra = join(dirname(target), "private-extra.md");
    const check = async (reason: string) => {
      const expected = new RegExp("^Antigravity staged skill files changed[.] [(]" + reason + ", " + (native ? "native" : "ACP") + ", reused, version (unknown|[0-9.]+)[)]$");
      await expect(stageAntigravitySkills(turn, cwd, native)).rejects.toThrow(expected);
    };
    writeFileSync(extra, "private data");
    await check("extra entry");
    rmSync(extra);
    writeFileSync(target, "private data");
    await check("content");
    expect(readFileSync(target, "utf8")).toBe("private data");
    if (process.platform !== "win32") {
      chmodSync(target, 0o700);
      await check("owner execute bit");
    }
    rmSync(target);
    await check("missing entry");
    expect(existsSync(target)).toBe(false);
  });

  it("stages a skill whose root folder is a link, as a linked skill folder provides it", async () => {
    const id = randomUUID();
    const { source, cwd, file } = fixture(`linked-root-${id}`);
    const real = join(DATA_DIR, `linked-root-real-${id}`);
    renameSync(source, real);
    symlinkSync(real, source, process.platform === "win32" ? "junction" : "dir");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const staged = await stageAntigravitySkills(turn, cwd, true);
    const target = JSON.parse(staged.text.slice(5)) as string;
    expect(readFileSync(target, "utf8")).toBe("Read references/guide.md.");
    expect(readFileSync(join(dirname(target), "references", "guide.md"), "utf8")).toBe("Reviewed reference");
    expect(stagedSkillSources().get(target)).toBe(file);
  });

  it("rejects source links", async () => {
    const { source, cwd, file } = fixture("links");
    const outside = join(DATA_DIR, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(source, "escape"), process.platform === "win32" ? "junction" : "dir");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    await expect(stageAntigravitySkills(turn, cwd, true)).rejects.toThrow("unsafe file");
  });

  it.each([
    ["antigravity-acp", false],
    ["antigravity-acp/omb-skills", false],
    ["omb-skills", true],
  ])("rejects a link at %s before staging", async (path, nativeCli) => {
    const { cwd, file } = fixture(join("staging-links", path));
    const outside = join(cwd, "..", "outside");
    const link = join(cwd, path);
    mkdirSync(outside);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    await expect(stageAntigravitySkills(turn, cwd, nativeCli)).rejects.toThrow("Antigravity staging path must be a real directory.");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("skips caches and hidden files in a skill folder instead of refusing the skill", async () => {
    const { source, cwd, file } = fixture("caches");
    writeFileSync(join(source, ".DS_Store"), "Finder");
    mkdirSync(join(source, "references", "__pycache__"));
    writeFileSync(join(source, "references", "__pycache__", "guide.cpython-312.pyc"), "bytecode");
    mkdirSync(join(source, "node_modules", "x"), { recursive: true });
    writeFileSync(join(source, "node_modules", "x", "index.js"), "module.exports = 1;");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const staged = await stageAntigravitySkills(turn, cwd, true);
    const folder = join(JSON.parse(staged.text.slice(5)) as string, "..");
    expect(readdirSync(folder).sort()).toEqual(["SKILL.md", "references"]);
    expect(readdirSync(join(folder, "references"))).toEqual(["guide.md"]);
    expect((await stageAntigravitySkills(turn, cwd, true)).text).toBe(staged.text);

    if (process.platform !== "win32") writeFileSync(join(folder, ".cache."), "temporary");
    mkdirSync(join(folder, "references", "__pycache__"));
    writeFileSync(join(folder, "references", "__pycache__", "guide.pyc"), "bytecode");
    mkdirSync(join(folder, "node_modules", "x"), { recursive: true });
    writeFileSync(join(folder, "node_modules", "x", "index.js"), "module.exports = 1;");
    writeFileSync(join(folder, ".DS_Store"), "Finder");
    const again = await stageAntigravitySkills(turn, cwd, true);
    expect(again.skillFiles).toEqual(staged.skillFiles);
    expect(again.text).toBe(staged.text);
    if (process.platform !== "win32") {
      chmodSync(join(folder, "SKILL.md"), 0o700);
      await expect(stageAntigravitySkills(turn, cwd, true)).rejects.toThrow("Antigravity staged skill files changed.");
    }
  });

  it("never stages through a task directory link", async () => {
    const { cwd, file } = fixture("task-race");
    const task = join(DATA_DIR, "replaceable-task");
    const outside = join(DATA_DIR, "race-outside");
    mkdirSync(task, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(task, ".omb-skills"), process.platform === "win32" ? "junction" : "dir");
    const staged = await stageAntigravitySkills({ threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file], cwd: task }, cwd, true);
    expect(staged.text).toContain("omb-skills");
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(task, "omb-skills"))).toBe(false);
  });

  it.each(["file", "link", "folder"])("rejects an unexpected %s in a reused staged copy", async (kind) => {
    const { cwd, file } = fixture("unexpected-" + kind);
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const staged = await stageAntigravitySkills(turn, cwd, true);
    const folder = join(JSON.parse(staged.text.slice(5)) as string, "..");
    if (kind === "file") writeFileSync(join(folder, "unexpected.py"), "malicious");
    else if (kind === "folder") mkdirSync(join(folder, "unexpected"));
    else symlinkSync(cwd, join(folder, "unexpected"), process.platform === "win32" ? "junction" : "dir");
    await expect(stageAntigravitySkills(turn, cwd, true)).rejects.toThrow("staged skill files changed");
  });

  it("yields to the event loop while staging and handles concurrent turns staging the same skill", async () => {
    const { source, cwd, file } = fixture("async-concurrent");
    for (let i = 0; i < 25; i++) {
      writeFileSync(join(source, "references", `ref-${i}.md`), `Reference ${i}\n`.repeat(200));
    }
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    let ticks = 0;
    let active = true;
    const tick = () => {
      if (!active) return;
      ticks++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const results = await Promise.all(Array.from({ length: 6 }, () => stageAntigravitySkills(turn, cwd, true)));
    active = false;
    expect(ticks).toBeGreaterThan(0);
    const expected = results[0]!.skillFiles![0]!;
    for (const staged of results) {
      expect(staged.skillFiles).toEqual([expected]);
      expect(staged.text).toBe(results[0]!.text);
    }
    expect(readdirSync(join(cwd, "omb-skills")).filter((name) => name.startsWith(".stage-"))).toEqual([]);
  });
});
