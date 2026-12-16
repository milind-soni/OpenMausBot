import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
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
  it("stages selected skills and references inside the managed profile, rewriting every prompt half and slash command", () => {
    const { source, cwd, file } = fixture("stage");
    const text = "Read " + JSON.stringify(file);
    const turn = { threadId: "thread", text, system: text, systemStable: text, systemVolatile: text, recoveryText: text, skillFiles: [file] };
    const staged = stageAntigravitySkills(turn, cwd);
    const target = JSON.parse(staged.text.slice(5)) as string;
    expect(relative(realpathSync.native(cwd), realpathSync.native(target)).split(sep)).toEqual([
      "omb-skills", expect.stringMatching(/^[a-f0-9]{64}$/), "SKILL.md",
    ]);
    expect(existsSync(join(cwd, "antigravity-acp", "omb-skills"))).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("Read references/guide.md.");
    expect(readFileSync(join(target, "..", "references", "guide.md"), "utf8")).toBe("Reviewed reference");
    for (const field of ["system", "systemStable", "systemVolatile", "recoveryText"] as const) expect(staged[field]).toBe(staged.text);
    expect(turn.text).toBe(text);
    expect(staged.skillFiles).toEqual([target]);
    expect(stagedSkillSources().get(target)).toBe(file);
    expect(stageAntigravitySkills(turn, cwd).text).toBe(staged.text);

    writeFileSync(join(source, "references", "guide.md"), "Updated reference");
    expect(stageAntigravitySkills(turn, cwd).text).not.toBe(staged.text);
    expect(readFileSync(join(target, "..", "references", "guide.md"), "utf8")).toBe("Reviewed reference");
  });

  it("does not stage a path supplied only by prompt text", () => {
    const { cwd, file } = fixture("unselected");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [] };
    expect(stageAntigravitySkills(turn, cwd)).toEqual(turn);
    expect(stageAntigravitySkills({ ...turn, text: "No skill requested", skillFiles: [file] }, cwd).text).toBe("No skill requested");
  });

  it("refuses changed staged bytes instead of trusting the cached path", () => {
    const { cwd, file } = fixture("tampered");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const staged = stageAntigravitySkills(turn, cwd);
    const target = JSON.parse(staged.text.slice(5)) as string;
    writeFileSync(target, "Unreviewed");
    expect(() => stageAntigravitySkills(turn, cwd)).toThrow("staged skill files changed");
    expect(readFileSync(file, "utf8")).toBe("Read references/guide.md.");
  });

  it("rejects source links", () => {
    const { source, cwd, file } = fixture("links");
    const outside = join(DATA_DIR, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(source, "escape"), process.platform === "win32" ? "junction" : "dir");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    expect(() => stageAntigravitySkills(turn, cwd)).toThrow("unsafe file");
  });

  it("stages under antigravity-acp for the legacy packaged harness", () => {
    const { cwd, file } = fixture("legacy-stage");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const staged = stageAntigravitySkills(turn, cwd, { nativeCli: false });
    const target = JSON.parse(staged.text.slice(5)) as string;
    expect(relative(realpathSync.native(cwd), realpathSync.native(target)).split(sep)).toEqual([
      "antigravity-acp", "omb-skills", expect.stringMatching(/^[a-f0-9]{64}$/), "SKILL.md",
    ]);
  });

  it("rejects a link at omb-skills before native staging", () => {
    const { cwd, file } = fixture(join("staging-links", "native"));
    const outside = join(cwd, "..", "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(cwd, "omb-skills"), process.platform === "win32" ? "junction" : "dir");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    expect(() => stageAntigravitySkills(turn, cwd)).toThrow("Antigravity staging path must be a real directory.");
    expect(readdirSync(outside)).toEqual([]);
  });

  it.each(["antigravity-acp", "antigravity-acp/omb-skills"])("rejects a link at %s before legacy staging", (path) => {
    const { cwd, file } = fixture(join("staging-links", path));
    const outside = join(cwd, "..", "outside");
    const link = join(cwd, path);
    mkdirSync(outside);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    expect(() => stageAntigravitySkills(turn, cwd, { nativeCli: false })).toThrow("Antigravity staging path must be a real directory.");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("skips caches and hidden files in a skill folder instead of refusing the skill", () => {
    const { source, cwd, file } = fixture("caches");
    writeFileSync(join(source, ".DS_Store"), "Finder");
    mkdirSync(join(source, "references", "__pycache__"));
    writeFileSync(join(source, "references", "__pycache__", "guide.cpython-312.pyc"), "bytecode");
    mkdirSync(join(source, "node_modules", "x"), { recursive: true });
    writeFileSync(join(source, "node_modules", "x", "index.js"), "module.exports = 1;");
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const staged = stageAntigravitySkills(turn, cwd);
    const folder = join(JSON.parse(staged.text.slice(5)) as string, "..");
    expect(readdirSync(folder).sort()).toEqual(["SKILL.md", "references"]);
    expect(readdirSync(join(folder, "references"))).toEqual(["guide.md"]);
    expect(stageAntigravitySkills(turn, cwd).text).toBe(staged.text);

    mkdirSync(join(folder, "references", "__pycache__"));
    writeFileSync(join(folder, "references", "__pycache__", "guide.pyc"), "bytecode");
    mkdirSync(join(folder, "node_modules", "x"), { recursive: true });
    writeFileSync(join(folder, "node_modules", "x", "index.js"), "module.exports = 1;");
    writeFileSync(join(folder, ".DS_Store"), "Finder");
    const again = stageAntigravitySkills(turn, cwd);
    expect(again.skillFiles).toEqual(staged.skillFiles);
    expect(again.text).toBe(staged.text);
    if (process.platform !== "win32") {
      chmodSync(join(folder, "SKILL.md"), 0o700);
      expect(() => stageAntigravitySkills(turn, cwd)).toThrow("Antigravity staged skill files changed.");
    }
  });

  it("never stages through a task directory link", () => {
    const { cwd, file } = fixture("task-race");
    const task = join(DATA_DIR, "replaceable-task");
    const outside = join(DATA_DIR, "race-outside");
    mkdirSync(task, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(task, ".omb-skills"), process.platform === "win32" ? "junction" : "dir");
    const staged = stageAntigravitySkills({ threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file], cwd: task }, cwd);
    expect(staged.text).toContain("omb-skills");
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(task, "omb-skills"))).toBe(false);
  });

  it.each(["file", "link", "folder"])("rejects an unexpected %s in a reused staged copy", (kind) => {
    const { cwd, file } = fixture("unexpected-" + kind);
    const turn = { threadId: "thread", text: "Read " + JSON.stringify(file), skillFiles: [file] };
    const staged = stageAntigravitySkills(turn, cwd);
    const folder = join(JSON.parse(staged.text.slice(5)) as string, "..");
    if (kind === "file") writeFileSync(join(folder, "unexpected.py"), "malicious");
    else if (kind === "folder") mkdirSync(join(folder, "unexpected"));
    else symlinkSync(cwd, join(folder, "unexpected"), process.platform === "win32" ? "junction" : "dir");
    expect(() => stageAntigravitySkills(turn, cwd)).toThrow("staged skill files changed");
  });
});
