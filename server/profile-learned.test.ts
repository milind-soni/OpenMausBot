// Whose records gate a fact on its way into an About me. The forgotten passages and the removed-fact identities in
// profile-learned.json are the server's one profile's: they must not reach a person's own About me, which has no way of
// its own to lift them.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAboutMe } from "./about-me.ts";
import { DATA_DIR } from "./config.ts";
import { passageMatcher } from "./memory-entries.ts";
import { botMemoryUpdate, type PreferenceTarget } from "./memory-forget.ts";
import { isForgotten, listLearnedFacts, planLearned, rememberForgotten, removeLearned } from "./profile-learned.ts";

const profile = join(DATA_DIR, "profile-learned.json");
const CELLO = "Plays cello on Tuesdays";
const MEMBER_LAYER = "scout--member-p_jo00000000000000000000";
const from = { botId: MEMBER_LAYER, botName: "Scout" };

beforeEach(() => { rmSync(profile, { force: true }); });
afterEach(() => { rmSync(profile, { force: true }); });

function aboutMe() {
  const server = { text: "" };
  const member = { text: "" };
  const applyTo = (store: { text: string }) => (plan: (current: string) => { next: string; count: number } | null) => {
    const planned = plan(store.text);
    if (!planned) return 0;
    store.text = planned.next;
    return planned.count;
  };
  const facts = createAboutMe({
    read: () => server.text, write: (text) => { server.text = text; }, changed: vi.fn(), today: () => "2026-12-11",
    person: (layer, plan) => (layer === MEMBER_LAYER ? applyTo(member)(plan) : null),
  });
  return { facts, server, member };
}

describe("the server's forgotten passages and a person's own About me", () => {
  it("lets a member save a fact the owner had forgotten, into their own About me and nowhere else", () => {
    rememberForgotten("cello", passageMatcher("cello")!);
    const { facts, server, member } = aboutMe();
    expect(facts.learn(from, [CELLO], { ownProfile: true }), "their own About me is not the profile that record is about").toBe(1);
    expect(member.text).toContain(CELLO);
    expect(server.text, "and the owner's one About me took none of it").toBe("");
    expect(isForgotten("cello"), "the owner's record is left exactly as it was").toBe(true);
  });

  it("still gates the server's one About me, which is the profile those records are about", () => {
    rememberForgotten("cello", passageMatcher("cello")!);
    const { facts, server } = aboutMe();
    expect(facts.learn({ botId: "scout", botName: "Scout" }, [CELLO]), "the owner forgot it; only saying it again lifts that").toBe(0);
    expect(server.text).toBe("");
    expect(facts.learn({ botId: "scout", botName: "Scout" }, [CELLO], { ownProfile: true }),
      "and the flag cannot lift it on the server's own profile either").toBe(0);
    expect(server.text).toBe("");
  });

  it("drops a fact removed from the server's profile only for the server's profile", () => {
    const { facts, server, member } = aboutMe();
    expect(facts.learn({ botId: "scout", botName: "Scout" }, [CELLO])).toBe(1);
    const learned = listLearnedFacts()[0]!;
    expect(removeLearned(learned.id, server.text, (text) => { server.text = text; })).not.toBeNull();
    expect(planLearned({ botId: "scout", botName: "Scout" }, [CELLO], server.text, "2026-12-11"),
      "the owner took it out of their own profile, so no bot puts it back there").toEqual([]);
    expect(planLearned(from, [CELLO], "", "2026-12-11", undefined, true),
      "and that removal says nothing about a person's own About me").toHaveLength(1);
    expect(facts.learn(from, [CELLO], { ownProfile: true })).toBe(1);
    expect(member.text).toContain(CELLO);
  });
});

describe("a preference stated in a member's own conversation", () => {
  const target = (facts: ReturnType<typeof aboutMe>["facts"], scoped: boolean): PreferenceTarget =>
    scoped
      ? { person: "Jo", scoped: true, save: (text) => facts.learn(from, [text], { ownProfile: true }) }
      : { save: (text) => facts.learn({ botId: "scout", botName: "Scout" }, [text]) };

  it("is saved and reported as saved, even where the owner had forgotten the same thing", () => {
    rememberForgotten("cello", passageMatcher("cello")!);
    const { facts, member, server } = aboutMe();
    expect(botMemoryUpdate(MEMBER_LAYER, { action: "prefer", text: CELLO },
      { source: "chat", aboutMe: null, prefer: target(facts, true) })).toEqual({ ok: true, preference: "saved", person: "Jo" });
    expect(member.text).toContain(CELLO);
    expect(server.text).toBe("");
    expect(isForgotten("cello"), "and the owner's record is still the owner's").toBe(true);
  });

  it("lifts the record only for the owner's own save, which is what that record belongs to", () => {
    rememberForgotten("cello", passageMatcher("cello")!);
    const { facts, server } = aboutMe();
    expect(botMemoryUpdate("scout", { action: "prefer", text: CELLO },
      { source: "chat", aboutMe: null, prefer: target(facts, false) })).toEqual({ ok: true, preference: "saved" });
    expect(server.text).toContain(CELLO);
    expect(isForgotten("cello")).toBe(false);
  });
});
