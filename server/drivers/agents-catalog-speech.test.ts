import { expect, it } from "vitest";

import type { AppConfig } from "../config.ts";
import { speechReady } from "../tts/index.ts";
import { availableTools } from "./agents-catalog.ts";
import type { CatalogProfile } from "./agents-catalog-profile.ts";

const PROFILE: CatalogProfile = { skillAuthoring: false, sharedComputers: false, voiceNotes: false, cloudHome: false, chief: false, botId: "bot" };
const voiceTools = (profile: Partial<CatalogProfile>) => availableTools({ ...PROFILE, ...profile }).map((tool) => tool.name).filter((name) => name === "generate_speech" || name === "send_voice_note");

it("offers generate_speech whenever a voice can speak, and send_voice_note only with the bot's voice notes", () => {
  expect(voiceTools({ speech: true })).toEqual(["generate_speech"]);
  expect(voiceTools({ speech: true, voiceNotes: true }).sort()).toEqual(["generate_speech", "send_voice_note"]);
  expect(voiceTools({ voiceNotes: true })).toEqual(["send_voice_note"]);
  expect(voiceTools({})).toEqual([]);
});

it("can speak with no voice chosen on a computer with voices of its own, and not where none can", () => {
  const unchosen = { tts: { provider: "system" } } as AppConfig;
  expect(speechReady(unchosen, undefined, "darwin")).toBe(true);
  expect(speechReady({} as AppConfig, undefined, "darwin")).toBe(true);
  expect(speechReady(unchosen, undefined, "linux")).toBe(false);
  expect(speechReady({} as AppConfig, undefined, "linux")).toBe(false);
  expect(speechReady({ tts: { key: "el-secret", voice: "v" } } as AppConfig, undefined, "linux")).toBe(true);
});
