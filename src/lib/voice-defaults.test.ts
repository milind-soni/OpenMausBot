import { describe, expect, it } from "vitest";
import {
  botsWithOwnLiveVoice, botsWithOwnReadAloudVoice, defaultVoiceName, liveDefaultVoice, livePicksVoice, liveVoiceShortName, nameList,
} from "./voice-defaults";

describe("voice defaults", () => {
  it("counts a bot as keeping its own read-aloud voice only when it has one", () => {
    const bots = [{ name: "Atlas", voice: "alloy" }, { name: "Pepper", voice: "" }, { name: "Salt", voice: "  " }, { name: "Echo" }];
    expect(botsWithOwnReadAloudVoice(bots).map((bot) => bot.name)).toEqual(["Atlas"]);
  });

  it("counts a bot's own Live call voice only when the current service can use it", () => {
    const bots = [{ name: "Atlas", liveVoice: "cedar" }, { name: "Pepper", liveVoice: "Kore" }, { name: "Salt", liveVoice: "" }, { name: "Echo" }];
    expect(botsWithOwnLiveVoice(bots, false).map((bot) => bot.name)).toEqual(["Atlas"]);
    expect(botsWithOwnLiveVoice(bots, true).map((bot) => bot.name)).toEqual(["Pepper"]);
  });

  it("reads the Live call default from the voice of the service in use", () => {
    expect(liveDefaultVoice({ provider: "openai", voice: "cedar" })).toMatchObject({ voice: "cedar", gemini: false });
    expect(liveDefaultVoice({ voice: "" }).voice).toBe("marin");
    const gemini = liveDefaultVoice({ provider: "gemini", voice: "cedar", geminiVoice: "Kore" });
    expect(gemini).toMatchObject({ voice: "Kore", gemini: true });
    expect(gemini.options.some((option) => option.id === "Kore")).toBe(true);
    expect(liveDefaultVoice({ provider: "gemini", voice: "cedar" }).voice).toBe("Puck");
  });

  it("has no Live call voice to pick when the call speaks in its agent's or Codex's voice", () => {
    expect(livePicksVoice(undefined)).toBe(true);
    expect(livePicksVoice("openai")).toBe(true);
    expect(livePicksVoice("gemini")).toBe(true);
    expect(livePicksVoice("fish")).toBe(false);
    expect(livePicksVoice("elevenlabs")).toBe(false);
    expect(livePicksVoice("codex")).toBe(false);
  });

  it("names the default by its voice when the list has it, else by the service", () => {
    const voices = [{ id: "v1", label: "Rachel" }];
    expect(defaultVoiceName("v1", voices, "ElevenLabs")).toBe("Rachel");
    expect(defaultVoiceName("v2", voices, "ElevenLabs")).toBe("ElevenLabs");
  });

  it("shortens a Live call voice label to its name", () => {
    expect(liveVoiceShortName("Marin (default)")).toBe("Marin");
    expect(liveVoiceShortName("Gleam — North American, feminine")).toBe("Gleam");
    expect(liveVoiceShortName("Puck — upbeat (default)")).toBe("Puck");
    expect(liveVoiceShortName("Cedar")).toBe("Cedar");
  });

  it("lists a few names and counts the rest", () => {
    expect(nameList([])).toEqual({ shown: "", more: 0 });
    expect(nameList(["A", "B"])).toEqual({ shown: "A, B", more: 0 });
    expect(nameList(["A", "B", "C", "D", "E"])).toEqual({ shown: "A, B, C", more: 2 });
  });
});
