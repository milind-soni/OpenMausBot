import { afterEach, describe, expect, it } from "vitest";

import { privacyStatus } from "../shared/privacy.ts";
import { boxEnvironment } from "./bot-box/env.ts";
import { bindPrivacy, carriedOptOut, currentPrivacy, ENGINE_TELEMETRY_OPT_OUT, usageDataOn, withEngineTelemetryChoice } from "./privacy.ts";

afterEach(() => bindPrivacy(() => ({})));

describe("the privacy switches in force", () => {
  it("are both on by default, and each follows config.json", () => {
    expect(privacyStatus(undefined, {})).toMatchObject({ usageData: true, dailyCheckin: true });
    expect(privacyStatus({ usageData: false }, {})).toMatchObject({ usageData: false, dailyCheckin: true });
    expect(privacyStatus({ dailyCheckin: false }, {})).toMatchObject({ usageData: true, dailyCheckin: false });
  });

  it("OMB_TELEMETRY=0 or DO_NOT_TRACK=1 forces usage data off for the server and says which, whatever config.json says", () => {
    expect(privacyStatus({ usageData: true }, { OMB_TELEMETRY: "0" })).toMatchObject({ usageData: false, usageDataForcedBy: "OMB_TELEMETRY", dailyCheckin: true });
    expect(privacyStatus({ usageData: true }, { OMB_TELEMETRY: "false" })).toMatchObject({ usageData: false, usageDataForcedBy: "OMB_TELEMETRY" });
    expect(privacyStatus(undefined, { DO_NOT_TRACK: "1" })).toMatchObject({ usageData: false, usageDataForcedBy: "DO_NOT_TRACK", dailyCheckin: true });
    for (const env of [{ OMB_TELEMETRY: "1" }, { DO_NOT_TRACK: "0" }, { DO_NOT_TRACK: "" }, { DO_NOT_TRACK: "false" }]) {
      expect(privacyStatus(undefined, env), JSON.stringify(env)).toMatchObject({ usageData: true, dailyCheckin: true });
    }
  });

  it("only OMB_DAILY_CHECKIN=0 turns the daily check-in off; DO_NOT_TRACK leaves it on", () => {
    expect(privacyStatus(undefined, { OMB_DAILY_CHECKIN: "0" })).toMatchObject({ usageData: true, dailyCheckin: false, dailyCheckinForcedBy: "OMB_DAILY_CHECKIN" });
    expect(privacyStatus(undefined, { DO_NOT_TRACK: "1", OMB_TELEMETRY: "0" }).dailyCheckin).toBe(true);
  });

  it("reads the live config on every use", () => {
    const cfg: { privacy?: { usageData?: boolean } } = {};
    bindPrivacy(() => cfg);
    expect(usageDataOn({})).toBe(true);
    cfg.privacy = { usageData: false };
    expect(usageDataOn({})).toBe(false);
    expect(currentPrivacy({})).toMatchObject({ usageData: false, dailyCheckin: true });
  });
});

describe("Off the grid", () => {
  it("is off by default, and on, holds both detailed switches off while keeping their own choices to come back", () => {
    expect(privacyStatus(undefined, {})).toMatchObject({ offTheGrid: false, usageData: true, dailyCheckin: true });
    const on = privacyStatus({ offTheGrid: true, usageData: true, dailyCheckin: false }, {});
    expect(on).toEqual({ offTheGrid: true, usageDataChoice: true, dailyCheckinChoice: false, usageData: false, dailyCheckin: false });
    // Turned off again, the detailed choices are back as they were.
    expect(privacyStatus({ offTheGrid: false, usageData: true, dailyCheckin: false }, {})).toMatchObject({ usageData: true, dailyCheckin: false });
  });

  it("OMB_OFF_THE_GRID=1 forces it on for the server and every page, whatever config.json says; DO_NOT_TRACK still means usage data only", () => {
    expect(privacyStatus({ offTheGrid: false }, { OMB_OFF_THE_GRID: "1" })).toMatchObject({ offTheGrid: true, offTheGridForcedBy: "OMB_OFF_THE_GRID", usageData: false, dailyCheckin: false });
    expect(privacyStatus(undefined, { OMB_OFF_THE_GRID: "0" })).toMatchObject({ offTheGrid: false, usageData: true });
    expect(privacyStatus(undefined, { DO_NOT_TRACK: "1" })).toMatchObject({ offTheGrid: false, usageData: false, dailyCheckin: true });
  });

  it("turns @devs off and gives the engines their opt-outs, through usage data", () => {
    const cfg: { privacy?: { offTheGrid?: boolean } } = { privacy: { offTheGrid: true } };
    bindPrivacy(() => cfg);
    expect(usageDataOn({})).toBe(false);
    expect(withEngineTelemetryChoice({ PATH: "/bin" })).toMatchObject(ENGINE_TELEMETRY_OPT_OUT);
    cfg.privacy = { offTheGrid: false };
    expect(usageDataOn({})).toBe(true);
  });
});

describe("an opt-out the desktop app kept before the server had a switch", () => {
  it("is kept by the desktop's server once, while the server has no choice of its own", () => {
    const off = { OMB_USAGE_DATA_OPTED_OUT: "1" };
    expect(carriedOptOut(undefined, off)).toEqual({ privacy: { usageData: false } });
    expect(carriedOptOut({ dailyCheckin: false }, off)).toEqual({ privacy: { dailyCheckin: false, usageData: false } });
    expect(carriedOptOut({ usageData: true }, off), "a choice the server kept stands").toBeNull();
    expect(carriedOptOut(undefined, {})).toBeNull();
  });
});

describe("the engines' own telemetry", () => {
  it("gets Gemini CLI's, Qwen Code's and Kimi CLI's documented opt-outs only while usage data is off, and nothing of Claude Code's", () => {
    expect(withEngineTelemetryChoice({ PATH: "/bin" }, true)).toEqual({ PATH: "/bin" });
    expect(withEngineTelemetryChoice({ PATH: "/bin" }, false)).toEqual({ PATH: "/bin", GEMINI_TELEMETRY_ENABLED: "false", QWEN_TELEMETRY_ENABLED: "false",
      QWEN_USAGE_STATISTICS_ENABLED: "false", KIMI_DISABLE_TELEMETRY: "1" });
    for (const claude of ["DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]) expect(ENGINE_TELEMETRY_OPT_OUT).not.toHaveProperty(claude);
  });

  it("reaches an engine inside the bot box", () => {
    expect(boxEnvironment({ ...ENGINE_TELEMETRY_OPT_OUT })).toEqual(ENGINE_TELEMETRY_OPT_OUT);
  });
});
