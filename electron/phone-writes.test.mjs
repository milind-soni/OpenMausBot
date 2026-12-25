import { describe, expect, it } from "vitest";

import { CREDENTIAL_PATCH } from "./credential-patch.mjs";
import { isPhoneKeyPatch, isPhoneSettingsPatch, PHONE_KEYS, phoneBotPatchViolation, phoneKeyCredential, phoneWriteLists } from "./phone-writes.mjs";

import { MAX_THREAD_EVENT_LOG_BYTES, MIN_THREAD_EVENT_LOG_BYTES } from "../server/config.ts";
import { MAX_ATTACHMENTS_MAX_BYTES, MIN_ATTACHMENTS_MAX_BYTES } from "../server/config-switches.ts";

const nested = (path, value) => path.split(".").reduceRight((inner, name) => ({ [name]: inner }), value);

describe("a phone's data settings", () => {
  it("take exactly the desktop schema's bounds, or null for the default", () => {
    const bounds = { "threads.eventLogRetentionDays": [1, 3650], "threads.eventLogMaxBytes": [MIN_THREAD_EVENT_LOG_BYTES, MAX_THREAD_EVENT_LOG_BYTES], attachmentsMaxBytes: [MIN_ATTACHMENTS_MAX_BYTES, MAX_ATTACHMENTS_MAX_BYTES] };
    for (const [path, [min, max]] of Object.entries(bounds)) {
      for (const value of [min, max, null]) expect(isPhoneSettingsPatch(nested(path, value)), `${path} ${value}`).toBe(true);
      for (const value of [min - 1, max + 1, min + 0.5, String(min), true]) expect(isPhoneSettingsPatch(nested(path, value)), `${path} ${value}`).toBe(false);
    }
  });

  it("take a computer name the desktop's schema keeps, and nothing else at the top of the config", () => {
    expect(isPhoneSettingsPatch({ computerName: "" })).toBe(true);
    expect(isPhoneSettingsPatch({ computerName: ` ${"n".repeat(63)} ` })).toBe(true);
    expect(isPhoneSettingsPatch({ computerName: "n".repeat(64) })).toBe(false);
    expect(isPhoneSettingsPatch({ computerName: null })).toBe(false);
    expect(isPhoneSettingsPatch({ threads: { maxConcurrentPerBot: 2 } })).toBe(false);
    expect(isPhoneSettingsPatch({ maxTurnToolCalls: 100 })).toBe(false);
    expect(isPhoneSettingsPatch({ hindsight: { bank: "everyone" } })).toBe(false);
  });

  it("keep one set per body", () => {
    expect(isPhoneSettingsPatch({ threads: { eventLogRetentionDays: 30 }, attachmentsMaxBytes: null })).toBe(true);
    expect(isPhoneSettingsPatch({ attachmentsMaxBytes: null, computerName: "PC" })).toBe(false);
    expect(isPhoneSettingsPatch({ hindsight: { bank: "shared" }, threads: { eventLogRetentionDays: 30 } })).toBe(false);
  });
});

describe("the lists a paired phone is sent", () => {
  it("name every setting the config guard takes, and each one passes it", () => {
    const sample = {
      "profile.avatarUrl": "/api/attachments/photo.png", "profile.aboutMe": "I work nights.",
      "privacy.offTheGrid": true, "privacy.usageData": false, "privacy.dailyCheckin": true,
      "features.skillBurger": true, "features.threadTabs": false, "features.suggestedReplies": true, "features.skillsLibrary": true, "features.promotions": false,
      "imageGen.primary": { provider: "openai", model: "gpt-image-2" }, "imageGen.fallback": null, "imageGen.provider": null, "imageGen.maxPerTurn": 3, "imageGen.complexity": "low",
      "videoGen.provider": "xai", "videoGen.model": "grok-imagine-video-1.5", "videoGen.maxPerTurn": 4, "videoGen.dailyUsd": 10,
      "hindsight.enabled": true, "hindsight.replaceMemory": false, "hindsight.bank": "shared",
      "threads.eventLogRetentionDays": 30, "threads.eventLogMaxBytes": null,
      attachmentsMaxBytes: 8 * 1024 ** 3, computerName: "Office PC",
    };
    const { configPaths } = phoneWriteLists(true);
    expect(configPaths).toEqual(Object.keys(sample));
    expect(phoneWriteLists(false).configPaths).toEqual(configPaths);
    for (const path of configPaths) expect(isPhoneSettingsPatch(nested(path, sample[path])), path).toBe(true);
  });

  it("name the keys the desktop's store saves, or the ones the harness takes when there is no desktop", () => {
    const desktop = phoneWriteLists(true).keyKinds, harness = phoneWriteLists(false).keyKinds;
    for (const path of Object.keys(PHONE_KEYS)) {
      const credential = phoneKeyCredential(nested(path, "k"));
      expect(credential !== null, path).toBe(desktop.includes(path));
      expect(isPhoneKeyPatch(nested(path, "k")), path).toBe(harness.includes(path));
      if (credential) expect(CREDENTIAL_PATCH[credential.name]("k"), path).toEqual(nested(path, "k"));
    }
    expect(desktop).toContain("hindsight.key");
    expect(harness).not.toContain("hindsight.key");
    expect(harness.filter((path) => !desktop.includes(path))).toEqual([]);
  });

  it("name every bot field the paired-device guard takes", () => {
    const { botFields } = phoneWriteLists(true);
    for (const field of botFields) expect(phoneBotPatchViolation({ [field]: field === "computer" ? "vm" : field === "cloudBackend" ? "vps" : "x" }), field).toBeNull();
    expect(botFields).toEqual(expect.arrayContaining(["unread", "approvalMode", "mainThreadChoice"]));
    expect(phoneBotPatchViolation({ toolsOff: [] })).toBe("toolsOff");
    expect(botFields).not.toContain("toolsOff");
  });
});
