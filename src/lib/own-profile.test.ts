import { describe, expect, it } from "vitest";
import { otherSpeaker } from "./own-profile";

describe("whose line a person sees", () => {
  const ada = { role: "user", sender: { name: "Ada Lovelace", id: "p_ada" } };
  it("names another person's line on a team, and not the viewer's own by default", () => {
    expect(otherSpeaker(ada, "p_bob")).toBe("Ada Lovelace");
    expect(otherSpeaker(ada, "p_ada")).toBeNull();
  });
  it("names nothing where one person uses the server, nor a bot's or an unsigned line", () => {
    expect(otherSpeaker(ada, null)).toBeNull();
    expect(otherSpeaker({ role: "bot", sender: ada.sender }, "p_bob")).toBeNull();
    expect(otherSpeaker({ role: "user" }, "p_bob")).toBeNull();
    expect(otherSpeaker({ role: "user", sender: { name: "Someone" } }, "p_bob")).toBeNull();
  });
  it("names both people in a shared chat, including the viewer and duplicate names", () => {
    expect(otherSpeaker(ada, "p_ada", { sharedChat: true })).toBe("Ada Lovelace");
    expect(otherSpeaker(ada, "p_bob", { sharedChat: true })).toBe("Ada Lovelace");
    expect(otherSpeaker({ role: "user", sender: { ...ada.sender, id: "p_other" } }, "p_bob", { sharedChat: true })).toBe("Ada Lovelace");
  });
  it("trims long names and leaves blank or unattributed shared-chat lines unlabelled", () => {
    const longName = `  ${"Ada ".repeat(80)}  `;
    expect(otherSpeaker({ role: "user", sender: { name: longName, id: "p_ada" } }, "p_ada", { sharedChat: true })).toBe(longName.trim());
    expect(otherSpeaker({ role: "user", sender: { name: "   ", id: "p_ada" } }, "p_ada", { sharedChat: true })).toBeNull();
    expect(otherSpeaker({ role: "user" }, "p_ada", { sharedChat: true })).toBeNull();
    expect(otherSpeaker({ role: "user", sender: { name: "Legacy" } }, "p_ada", { sharedChat: true })).toBeNull();
  });
});
