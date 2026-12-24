import { describe, expect, it } from "vitest";
import { captionCues } from "./captions";

describe("short phrases for spoken decisions", () => {
  it("keeps the option letter with its label as the speaker reaches it", () => {
    const text = "Tango. What should I build first? A. Real-time alerts. B. A daily digest";
    const cue = captionCues(text);
    expect(cue(0)).toBe("Tango. What should I build first?");
    expect(cue(text.indexOf("B."))).toContain("B. A daily digest");
    expect(cue(text.indexOf("daily"))).toContain("B. A daily digest");
    expect(cue(text.length)).toBe(cue(text.indexOf("daily")));
  });

  it.each([
    "Wir brauchen die Freigabe für das Projekt. Haben wir sie schon bekommen?",
    "हमारी अगली मीटिंग कब होनी चाहिए। कल दोपहर ठीक रहेगा या शुक्रवार?",
    "来週のチームミーティングで共有する予定の調査結果を確認しました。先にどの結果を共有しましょうか？",
    "Our design team will be ready by the end of the week 🎨.   We can share it then.",
  ])("uses original word offsets without losing punctuation in %s", text => {
    const cue = captionCues(text);
    const phrases = [...new Set(Array.from({ length: text.length }, (_, i) => cue(i)))];
    expect(phrases.length).toBeGreaterThan(1);
    expect(phrases.join("").replace(/\s/gu, "")).toBe(text.replace(/\s/gu, ""));
    expect(phrases.some(phrase => /^\p{P}/u.test(phrase))).toBe(false);
  });
});
