import { describe, expect, it } from "vitest";

import { CREDENTIAL_PATCH } from "./credential-patch.mjs";
import { isPhoneKeyPatch, isPhoneSettingsPatch, PHONE_KEYS, phoneBotPatchViolation, phoneKeyCredential, phoneWriteLists } from "./phone-writes.mjs";

const nested = (path, value) => path.split(".").reduceRight((inner, name) => ({ [name]: inner }), value);

describe("the lists a paired phone is sent", () => {
  it("name every setting the config guard takes, and each one passes it", () => {
    const sample = {
      "profile.avatarUrl": "/api/attachments/photo.png", "profile.aboutMe": "I work nights.",
      "privacy.offTheGrid": true, "privacy.usageData": false, "privacy.dailyCheckin": true,
      "features.skillBurger": true, "features.threadTabs": false, "features.teamLayout": true, "features.suggestedReplies": true, "features.skillsLibrary": true, "features.promotions": false,
      "imageGen.primary": { provider: "openai", model: "gpt-image-2" }, "imageGen.fallback": null, "imageGen.provider": null, "imageGen.maxPerTurn": 3, "imageGen.complexity": "low",
      "videoGen.provider": "xai", "videoGen.model": "grok-imagine-video-1.5", "videoGen.maxPerTurn": 4, "videoGen.dailyUsd": 10,
      "hindsight.enabled": true,
      "profile.name": "Omar", "profile.email": "omar@example.com",
      everyBotRules: "Answer in British English.", "newBots.effort": "high",
      newBotDefaults: { profile: { approvalMode: "ask", computer: "vm" } },
      "rooms.turnTimeoutMinutes": 30, "mcp.callTimeoutMinutes": 10, "threads.maxConcurrentPerBot": 3,
      "cacheKeepWarm.enabled": true, "cacheKeepWarm.windowMinutes": 120, teammateSkills: "ask",
      "features.skillAuthoring": true, "features.skillReview": false, "features.skillReviewSteps": 12, "features.shareLearnedSkills": "ask", "features.roomMemoryCapture": true,
    };
    const { configPaths } = phoneWriteLists(true);
    expect([...configPaths].sort()).toEqual(Object.keys(sample).sort());
    expect(phoneWriteLists(false).configPaths).toEqual(configPaths);
    for (const path of configPaths) expect(isPhoneSettingsPatch(nested(path, sample[path])), path).toBe(true);
  });

  it("never let New bot defaults start a bot on This computer, and keep a workspace setting in its own body", () => {
    expect(isPhoneSettingsPatch({ newBotDefaults: { profile: { computer: "local" } } })).toBe(false);
    expect(isPhoneSettingsPatch({ newBotDefaults: { profile: { computer: null }, skills: [] } })).toBe(true);
    expect(isPhoneSettingsPatch({ newBotDefaults: "ask" })).toBe(false);
    expect(isPhoneSettingsPatch({ teammateSkills: null })).toBe(true);
    expect(isPhoneSettingsPatch({ teammateSkills: "always" })).toBe(false);
    expect(isPhoneSettingsPatch({ everyBotRules: 5 })).toBe(false);
    expect(isPhoneSettingsPatch({ everyBotRules: "x", rooms: { turnTimeoutMinutes: 5 } })).toBe(true);
    expect(isPhoneSettingsPatch({ everyBotRules: "x", privacy: { usageData: true } })).toBe(false);
    expect(isPhoneSettingsPatch({ cacheKeepWarm: { enabled: "yes" } })).toBe(false);
    expect(isPhoneSettingsPatch({ threads: { eventLogMaxBytes: 1 } })).toBe(false);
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
    const sample = { computer: "vm", cloudBackend: "vps", chiefOfStaff: true, memoryUpkeep: false, memoryLearnAboutMe: true };
    for (const field of botFields) expect(phoneBotPatchViolation({ [field]: sample[field] ?? "x" }), field).toBeNull();
    expect(botFields).toEqual(expect.arrayContaining(["unread", "approvalMode", "mainThreadChoice"]));
    expect(phoneBotPatchViolation({ soul: "x" })).toBe("soul");
    expect(botFields).not.toContain("soul");
  });

  it("name every access and permission a bot's panel sets, and take Chief of Staff only as true or false", () => {
    expect(phoneWriteLists(true).botFields).toEqual(expect.arrayContaining([
      "connectorTools", "toolsOff", "phoneApps", "browserProfile", "teamFilesEdit", "vpsAlias", "autoStartVps", "outbound",
      "chiefOfStaff", "managedSections", "acknowledgePeerScope", "imageModelSelection",
    ]));
    expect(phoneBotPatchViolation({ chiefOfStaff: false })).toBeNull();
    expect(phoneBotPatchViolation({ chiefOfStaff: "yes" })).toBe("chiefOfStaff");
    expect(phoneBotPatchViolation({ toolsOff: ["pages"], outbound: { policy: "allow" } })).toBeNull();
    expect(phoneBotPatchViolation({ computer: "local" })).toBe("computer");
  });

  it("name a bot's memory upkeep and the learned-skill switches, each only with the values the desktop sets", () => {
    expect(phoneBotPatchViolation({ memoryUpkeep: false, memoryLearnAboutMe: false })).toBeNull();
    expect(phoneBotPatchViolation({ memoryUpkeep: "off" })).toBe("memoryUpkeep");
    expect(isPhoneSettingsPatch({ features: { shareLearnedSkills: "auto", skillAuthoring: false } })).toBe(true);
    expect(isPhoneSettingsPatch({ features: { shareLearnedSkills: "always" } })).toBe(false);
    expect(isPhoneSettingsPatch({ features: { roomMemoryCapture: 1 } })).toBe(false);
    expect(isPhoneSettingsPatch({ features: { autoRecall: false } })).toBe(false);
  });
});
