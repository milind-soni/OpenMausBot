import { describe, expect, it } from "vitest";

import type { RequestAuth } from "./request-auth.ts";
import { createSideConversations, sideActor, SIDE_CONVERSATION_IDLE_MS, type SideConversation } from "./side-conversations.ts";

const owner = { botId: "bot-1", threadId: "thread-1", actor: "loopback" };

describe("side conversations", () => {
  it("start with a question and its answer, and take follow-ups at the same anchor", () => {
    const sides = createSideConversations();
    const side = sides.add(undefined, owner, "anchor-1", "What is X?", "X is a thing.") as SideConversation;
    expect(side).toMatchObject({ ...owner, anchorId: "anchor-1", turns: [{ role: "user", text: "What is X?" }, { role: "bot", text: "X is a thing." }] });
    sides.add(side.id, owner, "anchor-2", "And Y?", "Y too.");
    expect(sides.get(side.id, owner)).toMatchObject({ anchorId: "anchor-1", turns: expect.arrayContaining([{ role: "user", text: "And Y?" }]) });
    expect(sides.get(side.id, owner)!.turns).toHaveLength(4);
  });

  it("belong to the person, bot and chat that started them", () => {
    const sides = createSideConversations();
    const side = sides.add(undefined, owner, "a", "q", "a") as SideConversation;
    for (const other of [{ ...owner, actor: "session:someone-else" }, { ...owner, botId: "bot-2" }, { ...owner, threadId: "thread-2" }]) {
      expect(sides.get(side.id, other)).toBeNull();
      expect(sides.add(side.id, other, "a", "q", "a")).toBe("gone");
      expect(sides.drop(side.id, other)).toBe(false);
    }
    expect(sides.drop(side.id, owner)).toBe(true);
    expect(sides.get(side.id, owner)).toBeNull();
  });

  it("end after an hour untouched", () => {
    let now = 1_000;
    const sides = createSideConversations(() => now);
    const side = sides.add(undefined, owner, "a", "q", "a") as SideConversation;
    now += SIDE_CONVERSATION_IDLE_MS - 1;
    expect(sides.get(side.id, owner)).not.toBeNull();
    sides.add(side.id, owner, "a", "q2", "a2");
    now += SIDE_CONVERSATION_IDLE_MS + 1;
    expect(sides.get(side.id, owner)).toBeNull();
  });

  it("hold a bounded number of exchanges", () => {
    const sides = createSideConversations();
    const side = sides.add(undefined, owner, "a", "q", "a") as SideConversation;
    for (let index = 1; index < 20; index++) expect(sides.add(side.id, owner, "a", `q${index}`, `a${index}`)).not.toBeNull();
    expect(sides.add(side.id, owner, "a", "one more", "no")).toBe("full");
  });

  it("are told apart by session, not shared between people on one server", () => {
    const key = (auth: RequestAuth & { kind: "session" }) => auth.session.id;
    const session = (id: string) => ({ kind: "session", via: "cookie", scopes: ["client"], session: { id } }) as unknown as RequestAuth;
    expect(sideActor(session("s1"), key)).toBe("session:s1");
    expect(sideActor(session("s1"), key)).not.toBe(sideActor(session("s2"), key));
    expect(sideActor({ kind: "loopback", scopes: ["admin"] }, key)).toBe("loopback");
  });
});

describe("a deleted bot's side conversations", () => {
  it("go with it, and nobody else's do", () => {
    const sides = createSideConversations();
    const mine = sides.add(undefined, owner, "a", "q", "a") as SideConversation;
    const other = { ...owner, botId: "other-bot" };
    const theirs = sides.add(undefined, other, "a", "q", "a") as SideConversation;
    sides.dropBot(owner.botId);
    expect(sides.get(mine.id, owner)).toBeNull();
    expect(sides.get(theirs.id, other)).not.toBeNull();
  });
});
