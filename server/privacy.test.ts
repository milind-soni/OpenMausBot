import { afterEach, describe, expect, it } from "vitest";

import { privacyStatus } from "../shared/privacy.ts";
import { boxEnvironment } from "./bot-box/env.ts";
import { bindPrivacy, carriedOptOut, currentPrivacy, ENGINE_TELEMETRY_OPT_OUT, usageDataOn, withEngineTelemetryChoice } from "./privacy.ts";

afterEach(() => bindPrivacy(() => ({})));

describe("the privacy switches in force", () => {
  it("are both on by default, and each follows config.json", () => {
    expect(privacyStatus(undefined, {})).toEqual({ usageData: true, dailyCheckin: true });
    expect(privacyStatus({ usageData: false }, {})).toEqual({ usageData: false, dailyCheckin: true });
    expect(privacyStatus({ dailyCheckin: false }, {})).toEqual({ usageData: true, dailyCheckin: false });
  });

  it("OMB_TELEMETRY=0 or DO_NOT_TRACK=1 forces usage data off for the server and says which, whatever config.json says", () => {
    expect(privacyStatus({ usageData: true }, { OMB_TELEMETRY: "0" })).toEqual({ usageData: false, usageDataForcedBy: "OMB_TELEMETRY", dailyCheckin: true });
    expect(privacyStatus({ usageData: true }, { OMB_TELEMETRY: "false" })).toMatchObject({ usageData: false, usageDataForcedBy: "OMB_TELEMETRY" });
    expect(privacyStatus(undefined, { DO_NOT_TRACK: "1" })).toEqual({ usageData: false, usageDataForcedBy: "DO_NOT_TRACK", dailyCheckin: true });
    for (const env of [{ OMB_TELEMETRY: "1" }, { DO_NOT_TRACK: "0" }, { DO_NOT_TRACK: "" }, { DO_NOT_TRACK: "false" }]) {
      expect(privacyStatus(undefined, env), JSON.stringify(env)).toEqual({ usageData: true, dailyCheckin: true });
    }
  });

  it("only OMB_DAILY_CHECKIN=0 turns the daily check-in off; DO_NOT_TRACK leaves it on", () => {
    expect(privacyStatus(undefined, { OMB_DAILY_CHECKIN: "0" })).toEqual({ usageData: true, dailyCheckin: false, dailyCheckinForcedBy: "OMB_DAILY_CHECKIN" });
    expect(privacyStatus(undefined, { DO_NOT_TRACK: "1", OMB_TELEMETRY: "0" }).dailyCheckin).toBe(true);
  });

  it("reads the live config on every use", () => {
    const cfg: { privacy?: { usageData?: boolean } } = {};
    bindPrivacy(() => cfg);
    expect(usageDataOn({})).toBe(true);
    cfg.privacy = { usageData: false };
    expect(usageDataOn({})).toBe(false);
    expect(currentPrivacy({})).toEqual({ usageData: false, dailyCheckin: true });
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
  it("gets the documented opt-outs only while usage data is off, never the variable that also stops Claude Code's updates", () => {
    expect(withEngineTelemetryChoice({ PATH: "/bin" }, true)).toEqual({ PATH: "/bin" });
    const off = withEngineTelemetryChoice({ PATH: "/bin" }, false);
    expect(off).toMatchObject({ DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", GEMINI_TELEMETRY_ENABLED: "false", QWEN_TELEMETRY_ENABLED: "false",
      QWEN_USAGE_STATISTICS_ENABLED: "false", KIMI_DISABLE_TELEMETRY: "1" });
    expect(off).not.toHaveProperty("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC");
  });

  it("reaches an engine inside the bot box", () => {
    expect(boxEnvironment({ ...ENGINE_TELEMETRY_OPT_OUT })).toEqual(ENGINE_TELEMETRY_OPT_OUT);
  });
});
