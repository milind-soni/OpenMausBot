import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, loadConfig, parseConfigPatch, parseStoredConfig, saveConfig } from "./config.ts";
import { maxTurnToolCalls, meetingsSignedIn, teammateSkillsMode } from "./config-switches.ts";
import { liveMaxTurnToolCalls, liveMeetingsSignedIn, liveTeammateSkillsMode } from "./config-switches-live.ts";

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

describe("meetingsSignedIn", () => {
  it("is off unless true, with one line for anything else", () => {
    const warn = vi.fn();
    for (const raw of [undefined, null, false]) expect(meetingsSignedIn(raw, warn)).toBe(false);
    expect(meetingsSignedIn(true, warn)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(meetingsSignedIn("true", warn)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("is saved, read back live and put back to off by null", () => {
    write({});
    expect(() => parseConfigPatch({ meetingsSignedIn: "yes" })).toThrow("meetingsSignedIn");
    saveConfig({ meetingsSignedIn: true });
    expect(liveMeetingsSignedIn()).toBe(true);
    saveConfig({ meetingsSignedIn: null } as never);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({});
    expect(liveMeetingsSignedIn()).toBe(false);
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
