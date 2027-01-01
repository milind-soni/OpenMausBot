import { beforeEach, describe, expect, it, vi } from "vitest";

import { withoutMentionedLines } from "./about-me.ts";
import { passageMatcher } from "./memory-entries.ts";
import { botMemoryUpdate, ownersOwnAsk, withoutMentions } from "./memory-forget.ts";
import { clearForgotten } from "./profile-learned.ts";

vi.mock("./profile-learned.ts", () => ({ clearForgotten: vi.fn(), rememberForgotten: vi.fn() }));

const mentions = (passage: string) => passageMatcher(passage)!;

describe("passageMatcher", () => {
  it("matches whole words however the note was typed, and refuses a passage too short to name anything", () => {
    expect(mentions("IST")("The person is in India (IST)")).toBe(true);
    expect(mentions("IST")("The person sees a dentist on Fridays")).toBe(false);
    expect(mentions("short answers")("The person prefers SHORT   answers.")).toBe(true);
    expect(mentions("I'm vegetarian")("I’m vegetarian")).toBe(true);
    expect(passageMatcher("ab")).toBeNull();
    expect(passageMatcher(" - ")).toBeNull();
  });
});

describe("withoutMentions", () => {
  it("drops a dated entry by its fact, never by the chat it came from", () => {
    const notes = [
      '- 2026-10-27 · from chat "Remember: short answers" (noticed) · The person is in India (IST)',
      '- 2026-10-27 · from chat "Remember: short answers" (noticed) · The person prefers short answers',
      "- 2026-10-01 · ~~The person likes long answers~~ · superseded 2026-10-27",
    ].join("\n");
    expect(withoutMentions(notes, mentions("short answers"))).toEqual({
      text: '- 2026-10-27 · from chat "Remember: short answers" (noticed) · The person is in India (IST)\n- 2026-10-01 · ~~The person likes long answers~~ · superseded 2026-10-27',
      removed: ["The person prefers short answers"],
    });
    expect(withoutMentions(notes, mentions("long answers")).removed).toEqual(["The person likes long answers"]);
  });

  it("keeps a topic's frontmatter and headings, and drops a hand-written line that mentions it", () => {
    const topic = "---\ntitle: work\naliases: [IST, hours]\n---\n# Hours\n- Works in IST, 10 to 7\n- Ships on Thursdays\n";
    expect(withoutMentions(topic, mentions("IST"))).toEqual({
      text: "---\ntitle: work\naliases: [IST, hours]\n---\n# Hours\n- Ships on Thursdays\n",
      removed: ["Works in IST, 10 to 7"],
    });
  });
});

describe("withoutMentionedLines", () => {
  it("drops About me lines, learned or written, by their fact and never by the bot that learned them", () => {
    const aboutMe = "I live in Pune.\nI like short answers.\n- 2026-10-27 · learned by Short Answers Bot · The person is in India (IST)\n- 2026-10-27 · learned by Scout · The person prefers short answers";
    expect(withoutMentionedLines(aboutMe, mentions("short answers"))).toEqual({
      text: "I live in Pune.\n- 2026-10-27 · learned by Short Answers Bot · The person is in India (IST)",
      removed: ["I like short answers.", "The person prefers short answers"],
    });
  });
});

describe("ownersOwnAsk", () => {
  it("is true only when the person's own words started the turn", () => {
    const noSender = (sender: unknown) => !sender;
    expect(ownersOwnAsk([{ role: "user", kind: "text" }, { role: "bot", kind: "text" }], noSender)).toBe(true);
    expect(ownersOwnAsk([{ role: "user", kind: "text", sender: { name: "Asha" } }], noSender)).toBe(false);
    expect(ownersOwnAsk([{ role: "user", kind: "text", peerAsk: true }], noSender)).toBe(false);
    expect(ownersOwnAsk([{ role: "bot", kind: "text" }], noSender)).toBe(false);
  });
});

describe("a preference saved into one person's own About me", () => {
  beforeEach(() => { vi.mocked(clearForgotten).mockClear(); });

  it("leaves the server's forgotten records alone: they are the owner's, not theirs to lift", () => {
    const answer = botMemoryUpdate("scout--member-p_jo00000000000000000000", { action: "prefer", text: "Replies in German" },
      { source: "test", aboutMe: null, prefer: { person: "Jo", scoped: true, save: () => 1 } });
    expect(answer).toEqual({ ok: true, preference: "saved", person: "Jo" });
    expect(clearForgotten).not.toHaveBeenCalled();
  });

  it("says their About me is full, apart from a preference already in it", () => {
    expect(botMemoryUpdate("scout--member-p_jo00000000000000000000", { action: "prefer", text: "Replies in German" },
      { source: "test", aboutMe: null, prefer: { person: "Jo", scoped: true, save: () => "full" } })).toEqual({ ok: true, preference: "full", person: "Jo" });
    expect(botMemoryUpdate("scout--member-p_jo00000000000000000000", { action: "prefer", text: "Replies in German" },
      { source: "test", aboutMe: null, prefer: { person: "Jo", scoped: true, save: () => 0 } })).toEqual({ ok: true, preference: "known", person: "Jo" });
  });

  it("restores suppression for the server's one About me, which is the owner's own", () => {
    const answer = botMemoryUpdate("scout", { action: "prefer", text: "Replies in German" },
      { source: "test", aboutMe: null, prefer: { save: () => 1 } });
    expect(answer).toEqual({ ok: true, preference: "saved" });
    expect(clearForgotten).toHaveBeenCalledWith("Replies in German");
  });
});
