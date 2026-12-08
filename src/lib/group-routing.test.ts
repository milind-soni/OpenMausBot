import { afterEach, describe, expect, it } from "vitest";

import { setLocale } from "./i18n";
import { goalCoordinatorForComposer, groupComposerHint, openTaskWorking, roomRespondersForComposer, roomRouteForComposer, sideQuestionBotForComposer } from "./group-routing";
import type { Group, GroupDefaultResponder } from "@/state/store";

describe("openTaskWorking", () => {
  const tasks = [
    { threadId: "goal", title: "Weekly report", createdAt: 1, working: true },
    { threadId: "chat", title: "Questions", createdAt: 2, working: false },
  ] as Group["tasks"];

  it("locks a task's composer on its own work, not a background task's", () => {
    expect(openTaskWorking({ threadId: "chat", working: true, tasks })).toBe(false);
    expect(openTaskWorking({ threadId: "goal", working: true, tasks })).toBe(true);
  });

  it("reads the room's flag when no task list came", () => {
    expect(openTaskWorking({ threadId: "dm", working: true })).toBe(true);
    expect(openTaskWorking({ threadId: "dm", working: false })).toBe(false);
  });
});

describe("roomRespondersForComposer", () => {
  const members = [
    { id: "atlas", name: "Atlas" },
    { id: "milind", name: "Milind" },
  ];

  it("routes an unmentioned message to the configured lead", () => {
    expect(
      roomRespondersForComposer("hello there", members, { defaultResponder: { kind: "member", botId: "atlas" } }),
    ).toEqual([members[0]]);
  });

  it("lets explicit mentions override the configured lead", () => {
    expect(
      roomRespondersForComposer("@Milind take this", members, { defaultResponder: { kind: "member", botId: "atlas" } }),
    ).toEqual([members[1]]);
  });

  it("uses the shared Markdown, punctuation, and Unicode mention boundaries", () => {
    const mentionsOnly = { defaultResponder: { kind: "mentions" } } as const;
    expect(roomRespondersForComposer("**@Milind**", members, mentionsOnly)).toEqual([members[1]]);
    expect(roomRespondersForComposer("(@Milind)", members, mentionsOnly)).toEqual([members[1]]);
    expect(roomRespondersForComposer("【@Milind】", members, mentionsOnly)).toEqual([members[1]]);
    expect(roomRespondersForComposer("user@Milind /@Milind", members, mentionsOnly)).toEqual([]);
    expect(roomRespondersForComposer("@Milindo", members, mentionsOnly)).toEqual([]);
    expect(roomRespondersForComposer("@Milind𐐀", members, mentionsOnly)).toEqual([]);
    expect(roomRespondersForComposer("İ @Milind", members, mentionsOnly)).toEqual([members[1]]);
  });

  it("routes a department tag to each member of that department", () => {
    const maya = { id: "maya", name: "Maya", section: "Research" };
    const theo = { id: "theo", name: "Theo", section: "Research" };
    const nora = { id: "nora", name: "Nora", section: "Design" };
    const room = [maya, theo, nora, ...members];
    const led = { defaultResponder: { kind: "member", botId: members[0]!.id } } as const;
    expect(roomRespondersForComposer("@Research status", room, led)).toEqual([maya, theo]);
    expect(roomRespondersForComposer("@Nora and @research", room, led)).toEqual([nora, maya, theo]);
    expect(roomRespondersForComposer("@Researchers status", room, led)).toEqual([members[0]]);
  });

  it("supports everyone and mentions-only room policies", () => {
    expect(roomRespondersForComposer("hello", members, { defaultResponder: { kind: "everyone" } })).toEqual(members);
    expect(roomRespondersForComposer("hello", members, { defaultResponder: { kind: "mentions" } })).toEqual([]);
    expect(roomRespondersForComposer("@everyone hello", members, { defaultResponder: { kind: "mentions" } })).toEqual(
      members,
    );
  });

  it("applies the shared mention boundaries to everyone", () => {
    const mentionsOnly = { defaultResponder: { kind: "mentions" } } as const;
    expect(roomRespondersForComposer("**@EVERYONE** hello", members, mentionsOnly)).toEqual(members);
    expect(roomRespondersForComposer("【@everyone】 hello", members, mentionsOnly)).toEqual(members);
    expect(roomRespondersForComposer("@everyone調査 hello", members, mentionsOnly)).toEqual([]);
    expect(roomRespondersForComposer("@everyone𐐀 hello", members, mentionsOnly)).toEqual([]);
    expect(roomRespondersForComposer("user@everyone /@everyone", members, mentionsOnly)).toEqual([]);
    expect(roomRespondersForComposer("İ @everyone", members, mentionsOnly)).toEqual(members);
  });

  it("reads @all as @everyone, unless a member has that name", () => {
    const mentionsOnly = { defaultResponder: { kind: "mentions" } } as const;
    expect(roomRespondersForComposer("@all hello", members, mentionsOnly)).toEqual(members);
    expect(roomRespondersForComposer("@allow hello", members, mentionsOnly)).toEqual([]);
    const allHands = { id: "hands", name: "All Hands" };
    expect(roomRespondersForComposer("@All Hands hello", [...members, allHands], mentionsOnly)).toEqual([allHands]);
  });
});

describe("who answers when two room members share a name", () => {
  const analyst = { id: "quill-analyst", name: "Quill" };
  const chief = { id: "quill-chief", name: "Quill", chiefOfStaff: true };
  const scout = { id: "scout", name: "Scout" };
  const members = [analyst, chief, scout];
  const led = { defaultResponder: { kind: "member", botId: "scout" } } as const;

  it("names the bot picked from the @ list, as the room will", () => {
    expect(roomRouteForComposer("@Quill check this", members, led, [chief.id])).toEqual({ responders: [chief], ambiguous: false });
    expect(roomRespondersForComposer("@Quill check this", members, led, [analyst.id])).toEqual([analyst]);
    expect(goalCoordinatorForComposer("@Quill finish this", members, led, [chief.id])?.id).toBe(chief.id);
  });

  it("names nobody for a typed name with no pick, since the room refuses that line", () => {
    expect(roomRouteForComposer("@Quill check this", members, led)).toEqual({ responders: [], ambiguous: true });
  });

  it("keeps a unique name, the lead and @everyone as they were", () => {
    expect(roomRouteForComposer("@Scout check this", members, led)).toEqual({ responders: [scout], ambiguous: false });
    expect(roomRouteForComposer("check this", members, led, [chief.id])).toEqual({ responders: [scout], ambiguous: false });
    expect(roomRouteForComposer("@everyone @Quill check this", members, led)).toEqual({ responders: members, ambiguous: false });
  });
});

describe("goalCoordinatorForComposer", () => {
  const members = [
    { id: "first", name: "First" },
    { id: "chief", name: "Chief", chiefOfStaff: true },
    { id: "writer", name: "Writer" },
  ];

  it("uses an explicit mention before the configured lead", () => {
    expect(goalCoordinatorForComposer(
      "@Writer finish this",
      members,
      { defaultResponder: { kind: "member", botId: "first" } },
    )?.id).toBe("writer");
  });

  it("uses wrapped explicit mentions before the configured lead", () => {
    expect(goalCoordinatorForComposer(
      "**@Writer** finish this",
      members,
      { defaultResponder: { kind: "member", botId: "first" } },
    )?.id).toBe("writer");
  });

  it("falls back to the in-room Chief for mentions-only goal channels", () => {
    expect(goalCoordinatorForComposer(
      "finish this",
      members,
      { defaultResponder: { kind: "mentions" } },
    )?.id).toBe("chief");
  });
});

describe("sideQuestionBotForComposer", () => {
  const members = [
    { id: "first", name: "First" },
    { id: "chief", name: "Chief", chiefOfStaff: true },
    { id: "writer", name: "Writer" },
    { id: "ghost", name: "Ghost", hidden: true },
  ];
  const led = { defaultResponder: { kind: "member", botId: "first" } } as const;

  it("asks the bot the question names", () => {
    expect(sideQuestionBotForComposer("@Writer what is staging?", members, led)?.id).toBe("writer");
    expect(sideQuestionBotForComposer("@Writer what is staging?", members, led, [], "chief")?.id).toBe("writer");
  });

  it("keeps the bot already answering beside this thread when the question names no one", () => {
    expect(sideQuestionBotForComposer("and the date?", members, led, [], "writer")?.id).toBe("writer");
  });

  it("otherwise asks the room's lead, as /goal does", () => {
    expect(sideQuestionBotForComposer("what is staging?", members, led)?.id).toBe("first");
    expect(sideQuestionBotForComposer("what is staging?", members, { defaultResponder: { kind: "auto", fallbackBotId: "writer" } })?.id).toBe("writer");
    expect(sideQuestionBotForComposer("what is staging?", members, { defaultResponder: { kind: "everyone" } })?.id).toBe("chief");
  });

  it("never picks a hidden member", () => {
    expect(sideQuestionBotForComposer("what is staging?", members, led, [], "ghost")?.id).toBe("first");
    expect(sideQuestionBotForComposer("what?", [members[3]!], led)).toBeNull();
  });
});

describe("composer hint, in the reader's language", () => {
  afterEach(() => {
    setLocale("en");
  });

  it("translates every routing case and keeps the lead's own name", () => {
    const members = [
      { id: "first", name: "Juniper" },
      { id: "lead", name: "Atlas" },
    ] as Parameters<typeof groupComposerHint>[1];
    const room = (defaultResponder: GroupDefaultResponder) =>
      ({ defaultResponder, dm: false }) as Parameters<typeof groupComposerHint>[0];

    setLocale("pt-br");
    expect(groupComposerHint(room({ kind: "everyone" }), members)).toBe("todos respondem");
    expect(groupComposerHint(room({ kind: "mentions" }), members)).toBe("@ para chamar um bot");
    // Select the non-first member so fallback routing cannot satisfy the assertion.
    expect(groupComposerHint(room({ kind: "member", botId: "lead" }), members)).toBe("Atlas responde");
    expect(groupComposerHint({ dm: true } as Parameters<typeof groupComposerHint>[0], members)).toBe(
      "continuar a conversa",
    );

    setLocale("ja");
    expect(groupComposerHint(room({ kind: "everyone" }), members)).toBe("全員が応答します");
  });
});
