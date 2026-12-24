// The per-person hook About me asks first (host/cloud-team-host.ts learnAbout): a number means that person's own took
// the facts, null means the layer is nobody's, so the server's one About me takes them.
import { describe, expect, it, vi } from "vitest";

import { createAboutMe } from "./about-me.ts";

function aboutMe(person?: (layer: string, plan: (current: string) => { next: string; count: number } | null) => number | "full" | null) {
  let text = "Line one.";
  const write = vi.fn((next: string) => { text = next; });
  const changed = vi.fn();
  const facts = createAboutMe({ read: () => text, write, changed, today: () => "2026-12-09", ...(person ? { person } : {}) });
  return { facts, write, changed, read: () => text };
}

const scout = { botId: "scout", botName: "Scout" };

describe("the About me a learned fact lands in", () => {
  it("with no per-person hook: the one About me, as on a desktop", () => {
    const { facts, write, changed, read } = aboutMe();
    expect(facts.learn(scout, ["Lives in Pune"])).toBe(1);
    expect(read()).toBe("Line one.\n- 2026-12-09 · learned by Scout · Lives in Pune");
    expect(write).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
  });

  it("a hook that answers a number owns the facts: the one About me is left alone", () => {
    const person = vi.fn(() => 2);
    const { facts, write, changed, read } = aboutMe(person);
    expect(facts.learn(scout, ["Lives in Pune"])).toBe(2);
    expect(person).toHaveBeenCalledWith("scout", expect.any(Function));
    expect(write).not.toHaveBeenCalled();
    expect(changed, "their own settings screens are told, so a reload shows the fact").toHaveBeenCalledOnce();
    expect(read()).toBe("Line one.");
  });

  it("a hook that kept nothing tells nobody: no frame for a zero and none for a forget that removed nothing", () => {
    const learned = aboutMe(() => 0);
    expect(learned.facts.learn(scout, ["Lives in Pune"])).toBe(0);
    expect(learned.changed).not.toHaveBeenCalled();
    expect(learned.facts.forget("scout", (text) => text.includes("Pune"))).toEqual([]);
    expect(learned.changed).not.toHaveBeenCalled();
  });

  it("a forget the hook owns tells their own settings screens when it removed a line", () => {
    const owning = aboutMe((_layer, plan) => plan("- 2026-12-09 · learned by Scout · Lives in Pune")?.count ?? 0);
    expect(owning.facts.forget("scout", (text) => text.includes("Pune"))).toEqual(["Lives in Pune"]);
    expect(owning.changed).toHaveBeenCalledOnce();
    expect(owning.write, "the one About me is never touched for a layer the hook owns").not.toHaveBeenCalled();
  });

  it("a hook that answers full kept nothing: the one About me is left alone and nobody is told", () => {
    const { facts, write, changed, read } = aboutMe(() => "full");
    expect(facts.learn(scout, ["Lives in Pune"])).toBe("full");
    expect(write).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(read()).toBe("Line one.");
  });

  it("a hook that answers null declines: the one About me takes the facts", () => {
    const { facts, read } = aboutMe(() => null);
    expect(facts.learn(scout, ["Lives in Pune"])).toBe(1);
    expect(read()).toBe("Line one.\n- 2026-12-09 · learned by Scout · Lives in Pune");
  });

  it("forget asks the same way: a declining hook forgets from the one About me", () => {
    const declining = aboutMe(() => null);
    declining.facts.learn(scout, ["Lives in Pune"]);
    expect(declining.facts.forget("scout", (text) => text.includes("Pune"))).toEqual(["Lives in Pune"]);
    expect(declining.read()).toBe("Line one.");

    const owning = aboutMe(() => 0);
    owning.facts.learn(scout, ["Lives in Pune"]);
    expect(owning.facts.forget("scout", (text) => text.includes("Pune")), "the hook's own About me, which this fake keeps none of").toEqual([]);
    expect(owning.read(), "the one About me is never touched for a layer the hook owns").toBe("Line one.");
  });
});
