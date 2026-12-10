import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mayDenyAskUser, settingsDenyFiles, unusableBuiltIns } from "./claude-unusable-tools.ts";

let root = "";
let home = "";
let project = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-ask-rules-"));
  home = join(root, "home");
  project = join(root, "work", "project");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(project, ".claude"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const turn = () => ({ isolated: true, listsTools: false, guest: false, askUser: true, cwd: project, env: { HOME: home }, managed: [join(root, "managed-settings.json")] });

describe("unusableBuiltIns", () => {
  it("leaves out AskUserQuestion beside ask_user", () => {
    expect(unusableBuiltIns(turn())).toContain("AskUserQuestion");
  });

  it("keeps AskUserQuestion when the instance's own disallowedTools may cover ask_user, so a turn keeps one question tool", () => {
    for (const rule of ["mcp__ogb", "mcp__ogb__*", "mcp__ogb__ask_user", "mcp__ogb__ask_*", "mcp__*", "*", "mcp__*__ask_user", "Bash,mcp__ogb__ask_user", "Read mcp__ogb", "mcp__ogb__ask_user(*)", "mcp__ogb__ask_user(anything at all)"]) {
      expect(unusableBuiltIns({ ...turn(), configured: [rule] }), rule).not.toContain("AskUserQuestion");
    }
    for (const rule of ["Bash", "mcp__agents__*", "mcp__ogbx__ask_user", "Bash(rm:*)", "mcp__ogb__other", "Bash(echo * suffix)", "Bash(echo *), Read"]) {
      expect(unusableBuiltIns({ ...turn(), configured: [rule] }), rule).toContain("AskUserQuestion");
    }
  });

  it("reads a rule's specifier as one piece, as the CLI splits a list only outside parentheses", () => {
    expect(mayDenyAskUser(["Bash(echo * suffix)"])).toBe(false);
    expect(mayDenyAskUser(["Bash(echo *) mcp__ogb__ask_user(x)"])).toBe(true);
    expect(mayDenyAskUser(["mcp__ogb__ask_user(unclosed"])).toBe(true);
    expect(mayDenyAskUser(["!mcp__ogb__ask_user"])).toBe(true);
  });

  it("keeps AskUserQuestion when any settings layer the turn could read denies ask_user", () => {
    for (const file of [join(project, ".claude", "settings.json"), join(project, ".claude", "settings.local.json"), join(root, "work", ".claude", "settings.json"), join(home, ".claude", "settings.json"), join(root, "managed-settings.json")]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, JSON.stringify({ permissions: { deny: ["mcp__ogb__ask_user"] } }));
      expect(unusableBuiltIns(turn()), file).not.toContain("AskUserQuestion");
      rmSync(file);
    }
    mkdirSync(join(root, "managed-settings.d"));
    writeFileSync(join(root, "managed-settings.d", "10-team.json"), JSON.stringify({ permissions: { deny: ["mcp__ogb"] } }));
    expect(unusableBuiltIns(turn())).not.toContain("AskUserQuestion");
    rmSync(join(root, "managed-settings.d"), { recursive: true });
    writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(echo * suffix)"], allow: ["mcp__ogb__ask_user"] } }));
    expect(unusableBuiltIns(turn())).toContain("AskUserQuestion");
  });

  it("keeps AskUserQuestion when a settings file exists but cannot be read", () => {
    writeFileSync(join(project, ".claude", "settings.json"), "{ not json");
    expect(unusableBuiltIns(turn())).not.toContain("AskUserQuestion");
  });

  it("lists the launch folder's project files, each folder above, the person's own and the managed policy", () => {
    const files = settingsDenyFiles(project, { HOME: home }, ["/etc/claude-code/managed-settings.json"]);
    expect(files).toContain(join(project, ".claude", "settings.local.json"));
    expect(files).toContain(join(root, ".claude", "settings.json"));
    expect(files).toContain(join(home, ".claude", "settings.json"));
    expect(files).toContain("/etc/claude-code/managed-settings.json");
  });
});
