import { describe, expect, it } from "vitest";

import { CREDENTIAL_PATCH } from "./credential-patch.mjs";
import { isPhoneKeyPatch, isPhoneSettingsPatch, PHONE_KEYS, phoneBotPatchViolation, phoneKeyCredential, phoneWriteLists } from "./phone-writes.mjs";

const nested = (path, value) => path.split(".").reduceRight((inner, name) => ({ [name]: inner }), value);

describe("the lists a paired phone is sent", () => {
  it("name every setting the config guard takes, and each one passes it", () => {
    const sample = {
      "profile.avatarUrl": "/api/attachments/photo.png", "profile.aboutMe": "I work nights.",
      "privacy.offTheGrid": true, "privacy.usageData": false, "privacy.dailyCheckin": true,
      "features.skillBurger": true, "features.threadTabs": false, "features.suggestedReplies": true, "features.skillsLibrary": true, "features.promotions": false,
      "imageGen.primary": { provider: "openai", model: "gpt-image-2" }, "imageGen.fallback": null, "imageGen.provider": null, "imageGen.maxPerTurn": 3, "imageGen.complexity": "low",
      "videoGen.provider": "xai", "videoGen.model": "grok-imagine-video-1.5", "videoGen.maxPerTurn": 4, "videoGen.dailyUsd": 10,
      "hindsight.enabled": true,
      "browserEngine.egress": { proxy: "socks5://10.0.0.2:1080" },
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

it("takes the browser proxy only as an unauthenticated socks5 address, or empty to clear it", () => {
  expect(isPhoneSettingsPatch({ browserEngine: { egress: { proxy: "socks5://10.0.0.2:1080" } } })).toBe(true);
  expect(isPhoneSettingsPatch({ browserEngine: { egress: { proxy: "" } } })).toBe(true);
  for (const proxy of ["socks5://user:pass@10.0.0.2:1080", "http://10.0.0.2:8080", "socks5://host", 5]) expect(isPhoneSettingsPatch({ browserEngine: { egress: { proxy } } })).toBe(false);
  expect(isPhoneSettingsPatch({ browserEngine: { engine: "chrome" } })).toBe(false);
  expect(isPhoneSettingsPatch({ browserEngine: { egress: { proxy: "" } }, privacy: { usageData: true } })).toBe(false);
});
