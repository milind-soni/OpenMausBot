import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, loadConfig, parseConfigPatch, parseStoredConfig, saveConfig } from "./config.ts";
import { botsEnableImportedSkills, maxTurnToolCalls, teammateSkillsMode } from "./config-switches.ts";
import { liveBotsEnableImportedSkills, liveMaxTurnToolCalls, liveTeammateSkillsMode } from "./config-switches-live.ts";

const path = join(DATA_DIR, "config.json");
afterEach(() => {
  rmSync(path, { force: true });
  vi.restoreAllMocks();
});
const write = (config: Record<string, unknown>) => {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(path, JSON.stringify(config));
};

describe("teammateSkills", () => {
  it("defaults to apply and reads apply, ask and off", () => {
    expect(teammateSkillsMode(undefined)).toBe("apply");
    expect(teammateSkillsMode(null)).toBe("apply");
    for (const mode of ["apply", "ask", "off"] as const) expect(teammateSkillsMode(mode)).toBe(mode);
    expect(teammateSkillsMode(" Ask ")).toBe("ask");
  });

  it("leaves apply for anything else, with one line", () => {
    const warn = vi.fn();
    expect(teammateSkillsMode("never", warn)).toBe("apply");
    expect(teammateSkillsMode(true, warn)).toBe("apply");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]![0]).toContain("teammateSkills");
  });
});

describe("botsEnableImportedSkills", () => {
  it("is off unless set to true, and anything else leaves it off with one line", () => {
    const warn = vi.fn();
    expect(botsEnableImportedSkills(undefined, warn)).toBe(false);
    expect(botsEnableImportedSkills(null, warn)).toBe(false);
    expect(botsEnableImportedSkills(false, warn)).toBe(false);
    expect(botsEnableImportedSkills(true, warn)).toBe(true);
    expect(botsEnableImportedSkills("true", warn)).toBe(false);
    expect(botsEnableImportedSkills(1, warn)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]![0]).toContain("botsEnableImportedSkills");
  });

  it("saves, reads back live, and null turns it off again", () => {
    write({ everyBotRules: "be brief" });
    expect(liveBotsEnableImportedSkills()).toBe(false);
    expect(() => parseConfigPatch({ botsEnableImportedSkills: "yes" })).toThrow("botsEnableImportedSkills");
    saveConfig(parseConfigPatch({ botsEnableImportedSkills: true }));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ everyBotRules: "be brief", botsEnableImportedSkills: true });
    expect(liveBotsEnableImportedSkills()).toBe(true);
    saveConfig({ botsEnableImportedSkills: null } as never);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ everyBotRules: "be brief" });
    expect(liveBotsEnableImportedSkills()).toBe(false);
  });
});

describe("maxTurnToolCalls", () => {
  it("defaults to 200 and honours a value in range", () => {
    expect(maxTurnToolCalls(undefined)).toBe(200);
    expect(maxTurnToolCalls(60)).toBe(60);
    expect(maxTurnToolCalls(10)).toBe(10);
    expect(maxTurnToolCalls(1000)).toBe(1000);
  });

  it("holds a number outside 10-1000 to the nearest end and leaves 200 for anything else, with one line each", () => {
    const warn = vi.fn();
    expect(maxTurnToolCalls(5000, warn)).toBe(1000);
    expect(maxTurnToolCalls(3, warn)).toBe(10);
    expect(maxTurnToolCalls(-1, warn)).toBe(10);
    expect(maxTurnToolCalls(59.6, warn)).toBe(60);
    expect(maxTurnToolCalls("60", warn)).toBe(200);
    expect(maxTurnToolCalls(Number.NaN, warn)).toBe(200);
    expect(maxTurnToolCalls({}, warn)).toBe(200);
    expect(warn).toHaveBeenCalledTimes(7);
  });
});

describe("in config.json", () => {
  it("a bad stored value never sets the rest of the file aside", () => {
    expect(parseStoredConfig({ maxTurnToolCalls: 5000, teammateSkills: "sometimes", everyBotRules: "be brief" })).toMatchObject({ everyBotRules: "be brief" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    write({ maxTurnToolCalls: 5000, teammateSkills: "sometimes", everyBotRules: "be brief" });
    expect(loadConfig().everyBotRules).toBe("be brief");
    expect(liveMaxTurnToolCalls()).toBe(1000);
    expect(liveTeammateSkillsMode()).toBe("apply");
    liveMaxTurnToolCalls();
    liveTeammateSkillsMode();
    expect(warn.mock.calls.filter(([line]) => String(line).includes("maxTurnToolCalls"))).toHaveLength(1);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("teammateSkills"))).toHaveLength(1);
  });

  it("is checked strictly when saved through PUT /api/config", () => {
    expect(parseConfigPatch({ teammateSkills: "ask", maxTurnToolCalls: 60 })).toEqual({ teammateSkills: "ask", maxTurnToolCalls: 60 });
    expect(parseConfigPatch({ teammateSkills: null, maxTurnToolCalls: null })).toEqual({ teammateSkills: null, maxTurnToolCalls: null });
    for (const value of ["sometimes", "", 1]) expect(() => parseConfigPatch({ teammateSkills: value })).toThrow("teammateSkills");
    for (const value of [5, 1001, 60.5, "60"]) expect(() => parseConfigPatch({ maxTurnToolCalls: value })).toThrow("maxTurnToolCalls");
  });

  it("saves, reads back live, and null puts the default back", () => {
    write({ everyBotRules: "be brief" });
    expect(liveTeammateSkillsMode()).toBe("apply");
    expect(liveMaxTurnToolCalls()).toBe(200);
    saveConfig({ teammateSkills: "off", maxTurnToolCalls: 60 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ everyBotRules: "be brief", teammateSkills: "off", maxTurnToolCalls: 60 });
    expect(liveTeammateSkillsMode()).toBe("off");
    expect(liveMaxTurnToolCalls()).toBe(60);
    saveConfig({ teammateSkills: null, maxTurnToolCalls: null } as never);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ everyBotRules: "be brief" });
    expect(liveTeammateSkillsMode()).toBe("apply");
    expect(liveMaxTurnToolCalls()).toBe(200);
  });
});
