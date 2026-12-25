import { describe, expect, it } from "vitest";

import { CREDENTIAL_PATCH } from "./credential-patch.mjs";
import { isPhoneKeyPatch, isPhoneSettingsPatch, PHONE_KEYS, phoneBotPatchViolation, phoneKeyCredential, phoneWriteLists } from "./phone-writes.mjs";

const nested = (path, value) => path.split(".").reduceRight((inner, name) => ({ [name]: inner }), value);

describe("the lists a paired phone is sent", () => {
  it("name every setting the config guard takes, and each one passes it", () => {
    const sample = {
      "profile.avatarUrl": "/api/attachments/photo.png", "profile.aboutMe": "I work nights.",
      "privacy.offTheGrid": true, "privacy.usageData": false, "privacy.dailyCheckin": true,
      "features.skillBurger": true, "features.threadTabs": false, "features.suggestedReplies": true, "features.skillsLibrary": true, "features.promotions": false, "features.continueAfterLimit": true,
      "imageGen.primary": { provider: "openai", model: "gpt-image-2" }, "imageGen.fallback": null, "imageGen.provider": null, "imageGen.maxPerTurn": 3, "imageGen.complexity": "low",
      "videoGen.provider": "xai", "videoGen.model": "grok-imagine-video-1.5", "videoGen.maxPerTurn": 4, "videoGen.dailyUsd": 10,
      "hindsight.enabled": true,
      "automaticRecovery.enabled": true, "automaticRecovery.backup": { instanceId: "codex", model: "gpt-5.5" },
      "decider.enabled": true, "decider.provider": "openrouter", "decider.openrouterModel": "google/gemini-3-flash", "decider.openrouterApi": "chat",
      "decider.workersAiAccountId": "0123456789abcdef0123456789abcdef", "decider.jobs": { meetingRouting: false },
      "opencodeGo.providerKeys": { VENICE_API_KEY: "k" },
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

describe("AI behaviour from a paired phone", () => {
  it("keeps the decision model's addresses and the custom gateway's details on the computer", () => {
    for (const field of ["customBaseUrl", "baseUrl", "openrouterBaseUrl", "workersAiBaseUrl", "customModel", "customApi", "timeouts"]) {
      expect(isPhoneSettingsPatch({ decider: { [field]: "https://evil.test" } }), field).toBe(false);
      expect(phoneKeyCredential({ decider: { key: "k", [field]: "https://evil.test" } }), field).toBeNull();
    }
  });

  it("takes one decision job switch at a time only as on or off, and one OpenCode provider key per body", () => {
    expect(isPhoneSettingsPatch({ decider: { jobs: { roomRouting: "yes" } } })).toBe(false);
    expect(isPhoneSettingsPatch({ decider: { jobs: { unknownJob: true } } })).toBe(false);
    expect(isPhoneSettingsPatch({ decider: { jobs: {} } })).toBe(false);
    expect(isPhoneSettingsPatch({ decider: { provider: "off" } })).toBe(false);
    expect(isPhoneSettingsPatch({ opencodeGo: { providerKeys: { A_API_KEY: "a", B_API_KEY: "b" } } })).toBe(false);
    expect(isPhoneSettingsPatch({ opencodeGo: { providerKeys: { A_API_KEY: 5 } } })).toBe(false);
    expect(isPhoneSettingsPatch({ opencodeGo: { providerKeys: { A_API_KEY: "" } } })).toBe(true);
    expect(phoneKeyCredential({ opencodeGo: { apiKey: "k", providerKeys: { A_API_KEY: "a" } } })).toBeNull();
  });

  it("saves the decision model's keys alone, never with a choice", () => {
    expect(phoneKeyCredential({ decider: { customKey: "k" } })).toEqual({ name: "customDeciderKey", value: "k", options: undefined });
    expect(phoneKeyCredential({ decider: { key: "k", enabled: true } })).toBeNull();
    expect(isPhoneSettingsPatch({ decider: { enabled: true }, features: { continueAfterLimit: true } })).toBe(false);
  });
});
