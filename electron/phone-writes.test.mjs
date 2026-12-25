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
      "tts.provider": "gemini", "tts.voice": "Kore", "tts.model": "gemini-2.5-flash-preview-tts", "tts.fishModel": "s1", "tts.playbackRate": 1.25,
      "tts.callPauseMs": 2500, "tts.everyReply": true, "tts.hearWith": "elevenlabs", "tts.hearLanguage": "nl",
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

  it("keep the voice service's address on the computer and take each voice key alone", () => {
    expect(isPhoneSettingsPatch({ tts: { baseUrl: "https://tts.example.test" } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { voice: "Kore", baseUrl: "https://tts.example.test" } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { voice: "v".repeat(201) } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { hearWith: "phone" } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { everyReply: "yes" } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { voice: "Kore" }, privacy: { usageData: false } })).toBe(false);
    const keys = phoneWriteLists(true).keyKinds;
    for (const path of ["tts.key", "tts.fishKey", "tts.geminiKey", "tts.cartesiaKey", "live.key"]) expect(keys, path).toContain(path);
    expect(phoneKeyCredential({ tts: { key: "k", voice: "v" } })).toBeNull();
    expect(phoneKeyCredential({ tts: { key: "k", fishKey: "k" } })).toBeNull();
    expect(phoneKeyCredential({ live: { key: "k", customEndpoint: "https://live.example.test" } })).toBeNull();
    expect(phoneKeyCredential({ live: { key: "k" } })).toEqual({ name: "openaiLiveKey", value: "k", options: undefined });
  });

  it("take a bot's voice notes and Live voice, and nothing but true or false for voice notes", () => {
    for (const body of [{ voiceNotes: true }, { voiceNoteEveryReply: null }, { voiceNoteEveryReply: false }, { liveVoice: "marin" }, { liveOverride: { provider: "openai" } }, { liveOverride: null }]) {
      expect(phoneBotPatchViolation(body), JSON.stringify(body)).toBeNull();
    }
    expect(phoneBotPatchViolation({ voiceNotes: "yes" })).toBe("voiceNotes");
    expect(phoneBotPatchViolation({ voiceNoteEveryReply: "always" })).toBe("voiceNoteEveryReply");
  });

  it("name every bot field the paired-device guard takes", () => {
    const { botFields } = phoneWriteLists(true);
    for (const field of botFields) expect(phoneBotPatchViolation({ [field]: field === "computer" ? "vm" : field === "cloudBackend" ? "vps" : field === "voiceNotes" ? true : field === "voiceNoteEveryReply" ? null : "x" }), field).toBeNull();
    expect(botFields).toEqual(expect.arrayContaining(["unread", "approvalMode", "mainThreadChoice"]));
    expect(phoneBotPatchViolation({ toolsOff: [] })).toBe("toolsOff");
    expect(botFields).not.toContain("toolsOff");
  });
});
