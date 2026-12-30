import { describe, expect, it } from "vitest";
import { HEAR_LANGUAGES, isInsecureRemoteSttKey, languageOptions } from "./VoiceHearingSetting";

describe("languageOptions", () => {
  it("offers the listed languages once each", () => {
    const codes = languageOptions("es").map((option) => option.code);
    expect(codes).toHaveLength(HEAR_LANGUAGES.length);
    expect(codes.filter((code) => code === "es")).toHaveLength(1);
  });

  it("adds a saved language the list does not offer, so the picker shows it", () => {
    expect(languageOptions("cy").map((option) => option.code)).toContain("cy");
    expect(languageOptions("spa").map((option) => option.code)).toContain("spa");
  });

  it("adds nothing for automatic detection", () => {
    expect(languageOptions("")).toHaveLength(HEAR_LANGUAGES.length);
  });
});

describe("isInsecureRemoteSttKey", () => {
  it("warns for keyed non-loopback http:// addresses only", () => {
    expect(isInsecureRemoteSttKey("http://192.168.1.50:5124", true)).toBe(true);
    expect(isInsecureRemoteSttKey("http://stt.example.com/v1", true)).toBe(true);
    expect(isInsecureRemoteSttKey("http://192.168.1.50:5124", false)).toBe(false);
    expect(isInsecureRemoteSttKey("http://127.0.0.1:5124", true)).toBe(false);
    expect(isInsecureRemoteSttKey("http://localhost:5124", true)).toBe(false);
    expect(isInsecureRemoteSttKey("http://[::1]:5124", true)).toBe(false);
    expect(isInsecureRemoteSttKey("https://stt.example.com/v1", true)).toBe(false);
  });
});
