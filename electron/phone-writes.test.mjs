import { describe, expect, it } from "vitest";

import { CREDENTIAL_PATCH } from "./credential-patch.mjs";
import { isPhoneKeyPatch, isPhoneSettingsPatch, isPlainPhoneSettings, PHONE_CONFIG, PHONE_KEYS, phoneBotPatchViolation, phoneKeyCredential, phoneWriteLists } from "./phone-writes.mjs";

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
      "features.skillBurger": true, "features.threadTabs": false, "features.teamLayout": true, "features.suggestedReplies": true, "features.automationCanvas": true, "features.skillsLibrary": true, "features.promotions": false, "features.continueAfterLimit": true,
      "imageGen.primary": { provider: "openai", model: "gpt-image-2" }, "imageGen.fallback": null, "imageGen.provider": null, "imageGen.maxPerTurn": 3, "imageGen.complexity": "low",
      "videoGen.provider": "xai", "videoGen.model": "grok-imagine-video-1.5", "videoGen.maxPerTurn": 4, "videoGen.dailyUsd": 10,
      "profile.name": "Omar", "profile.email": "omar@example.com",
      everyBotRules: "Answer in British English.", "newBots.effort": "high",
      newBotDefaults: { profile: { approvalMode: "ask", computer: "vm" } },
      "rooms.turnTimeoutMinutes": 30, "mcp.callTimeoutMinutes": 10, "threads.maxConcurrentPerBot": 3,
      "cacheKeepWarm.enabled": true, "cacheKeepWarm.windowMinutes": 120, teammateSkills: "ask",
      "features.skillAuthoring": true, "features.skillReview": false, "features.skillReviewSteps": 12, "features.shareLearnedSkills": "ask", "features.roomMemoryCapture": true, "features.suggestions": "more", "features.appWatch": "on",
      "tts.provider": "gemini", "tts.voice": "Kore", "tts.model": "gemini-2.5-flash-preview-tts", "tts.fishModel": "s1", "tts.playbackRate": 1.25,
      "tts.callPauseMs": 2500, "tts.everyReply": true, "tts.hearWith": "elevenlabs", "tts.hearLanguage": "nl",
      "automaticRecovery.enabled": true, "automaticRecovery.backup": { instanceId: "codex", model: "gpt-5.5" },
      "decider.enabled": true, "decider.provider": "openrouter", "decider.openrouterModel": "google/gemini-3-flash", "decider.openrouterApi": "chat",
      "decider.workersAiAccountId": "0123456789abcdef0123456789abcdef", "decider.jobs": { meetingRouting: false },
      "opencodeGo.providerKeys": { VENICE_API_KEY: "k" },
      "hindsight.enabled": true, "hindsight.replaceMemory": false, "hindsight.bank": "shared",
      "threads.eventLogRetentionDays": 30, "threads.eventLogMaxBytes": null,
      attachmentsMaxBytes: 8 * 1024 ** 3, computerName: "Office PC",
    };
    const { configPaths } = phoneWriteLists(true);
    expect([...configPaths].sort()).toEqual(Object.keys(sample).sort());
    expect(phoneWriteLists(false).configPaths).toEqual(configPaths);
    for (const path of configPaths) expect(isPhoneSettingsPatch(nested(path, sample[path])), path).toBe(true);
  });

  it("never let New bot defaults start a bot on This computer, and keep a workspace setting in its own body", () => {
    expect(isPhoneSettingsPatch({ newBotDefaults: { profile: { computer: "local" } } })).toBe(false);
    expect(isPhoneSettingsPatch({ newBotDefaults: { profile: { computer: null }, skills: [] } })).toBe(true);
    for (const defaults of ["ask", { profile: "ask" }, { profile: {}, baseUrl: "https://llm.example.test/v1" }, { key: "k" }]) {
      expect(isPhoneSettingsPatch({ newBotDefaults: defaults }), JSON.stringify(defaults)).toBe(false);
    }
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

  it("keep the voice service's address on the computer and take each voice key alone", () => {
    expect(isPhoneSettingsPatch({ tts: { baseUrl: "https://tts.example.test" } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { voice: "Kore", baseUrl: "https://tts.example.test" } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { voice: "v".repeat(201) } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { hearWith: "phone" } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { everyReply: "yes" } })).toBe(false);
    expect(isPhoneSettingsPatch({ tts: { voice: "Kore" }, privacy: { usageData: false } })).toBe(false);
    const keys = phoneWriteLists(true).keyKinds;
    for (const path of ["tts.key", "tts.fishKey", "tts.geminiKey", "tts.cartesiaKey", "tts.murfKey", "live.key"]) expect(keys, path).toContain(path);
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
    const sample = { computer: "vm", cloudBackend: "vps", chiefOfStaff: true, memoryUpkeep: false, memoryLearnAboutMe: true, voiceNotes: true, voiceNoteEveryReply: false, mayCallPhone: true, taskRouting: true, taskRoutingTiers: { free: { instanceId: "claude", model: "claude-haiku-4-5" } } };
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

  it("takes each suggestions level, and Watch apps for me on or off, and no other value", () => {
    for (const suggestions of ["off", "fewer", "normal", "more"]) expect(isPhoneSettingsPatch({ features: { suggestions } })).toBe(true);
    for (const suggestions of ["lots", true, null]) expect(isPhoneSettingsPatch({ features: { suggestions } })).toBe(false);
    for (const appWatch of ["off", "on"]) expect(isPhoneSettingsPatch({ features: { appWatch } })).toBe(true);
    for (const appWatch of [true, "always", null]) expect(isPhoneSettingsPatch({ features: { appWatch } })).toBe(false);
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

describe("what a phone may save without an encrypted connection", () => {
  it("is every listed setting but the ones that hold a key", () => {
    // A new section belongs here only when a phone can read its value on the same connection anyway.
    expect(Object.keys(PHONE_CONFIG).filter((section) => !PHONE_CONFIG[section].secret).sort()).toEqual([
      "attachmentsMaxBytes", "automaticRecovery", "cacheKeepWarm", "computerName", "decider", "everyBotRules", "features", "hindsight", "imageGen",
      "mcp", "newBotDefaults", "newBots", "privacy", "profile", "rooms", "teammateSkills", "threads", "tts", "videoGen",
    ]);
    expect(isPlainPhoneSettings({ features: { threadTabs: true } })).toBe(true);
    expect(isPlainPhoneSettings({ features: { appWatch: "on" } })).toBe(false);
    expect(isPlainPhoneSettings({ features: { appWatch: "off", threadTabs: true } })).toBe(false);
    expect(isPlainPhoneSettings({ opencodeGo: { providerKeys: { A_API_KEY: "a" } } })).toBe(false);
  });

  it("is never a key, nor a setting with one beside it", () => {
    for (const path of Object.keys(PHONE_KEYS)) {
      const [section, field] = path.split(".");
      expect(isPlainPhoneSettings(nested(path, "k")), path).toBe(false);
      expect(isPlainPhoneSettings({ features: { threadTabs: true }, ...nested(path, "k") }), path).toBe(false);
      expect(isPlainPhoneSettings({ [section]: { enabled: true, [field]: "k" } }), path).toBe(false);
    }
  });
});
