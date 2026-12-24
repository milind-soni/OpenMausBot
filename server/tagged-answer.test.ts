import { describe, expect, it } from "vitest";
import { repliedTeammate, taggedAnswerRow, taggedSection } from "./tagged-answer.ts";

const chief = { id: "chief", name: "Chief", color: "red" as const };
const answered = { id: "h1", botId: "chief", mode: "consult" as const, status: "completed" as const, result: " $4.20 today. " };
const wesChat = { botId: "wes" };
const is = (...ids: string[]) => (botId: string) => ids.includes(botId);

describe("a teammate tagged in another bot's one-to-one chat", () => {
  it("answers there under its own name", () => {
    expect(taggedAnswerRow(answered, wesChat, chief, is("chief"))).toEqual({
      role: "bot", kind: "text", text: "$4.20 today.",
      from: { botId: "chief", name: "Chief", color: "red" }, roomRequest: { id: "h1", phase: "result" },
    });
  });

  it("keeps the teammate row for everything else", () => {
    expect(taggedAnswerRow(answered, wesChat, chief, is())).toBeNull();
    expect(taggedAnswerRow(answered, { ...wesChat, groupId: "room" }, chief, is("chief"))).toBeNull();
    expect(taggedAnswerRow(answered, { ...wesChat, parentId: "p" }, chief, is("chief"))).toBeNull();
    expect(taggedAnswerRow({ ...answered, mode: "work" }, wesChat, chief, is("chief"))).toBeNull();
    expect(taggedAnswerRow({ ...answered, status: "failed" }, wesChat, chief, is("chief"))).toBeNull();
    expect(taggedAnswerRow({ ...answered, result: "  " }, wesChat, chief, is("chief"))).toBeNull();
    expect(taggedAnswerRow(answered, wesChat, undefined, is("chief"))).toBeNull();
    expect(taggedAnswerRow({ ...answered, botId: "wes" }, wesChat, chief, is("wes"))).toBeNull();
  });
});

describe("the tagged teammate's reply", () => {
  it("belongs to the person's request, so Stop still finds that request", () => {
    expect(taggedAnswerRow(answered, wesChat, chief, is("chief"), "u1")?.requestMessageId).toBe("u1");
    expect(taggedAnswerRow(answered, wesChat, chief, is("chief"))).not.toHaveProperty("requestMessageId");
  });


  it("hides secrets like the teammate row does", () => {
    const key = "sk-ant-api03-" + "x".repeat(40);
    expect(taggedAnswerRow({ ...answered, result: `key ${key}` }, wesChat, chief, is("chief"))?.text).not.toContain(key);
  });
});

describe("replying to a teammate's message in a one-to-one chat", () => {
  const thread = [
    { id: "a1", role: "bot" as const, from: { botId: "chief", name: "Chief", color: "red" } },
    { id: "w1", role: "bot" as const },
    { id: "u1", role: "user" as const, replyToId: "a1" },
    { id: "u2", role: "user" as const, replyToId: "w1" },
    { id: "u3", role: "user" as const },
  ];

  it("tags the teammate that wrote it", () => {
    expect(repliedTeammate(thread, "u1", "wes")).toBe("chief");
  });

  it("tags nobody for the chat's own bot, a plain line, or a line it cannot find", () => {
    expect(repliedTeammate(thread, "u2", "wes")).toBeUndefined();
    expect(repliedTeammate(thread, "u1", "chief")).toBeUndefined();
    expect(repliedTeammate(thread, "u3", "wes")).toBeUndefined();
    expect(repliedTeammate(thread, "card-1", "wes")).toBeUndefined();
    expect(repliedTeammate(thread, undefined, "wes")).toBeUndefined();
  });
});

describe("the Mentions section", () => {
  const named = "Chief (chief)";

  it("is unchanged when the person did not let tagged teammates answer", () => {
    expect(taggedSection(named, true, false)).toBe("The user named these existing teammates: Chief (chief). Use coordinate_bots when their contribution is needed; do not substitute native helper agents for these bots. When you ask a tagged teammate a question with consult, its answer shows in this chat under its own name: do not repeat it; add only what it left out, or nothing.");
    expect(taggedSection(named, false, false)).toBe("The user named these existing teammates: Chief (chief). Use coordinate_bots when their contribution is needed; do not substitute native helper agents for these bots.");
  });

  it("asks the tagged teammates directly when the person let them answer", () => {
    const direct = taggedSection(named, true, true);
    expect(direct).toContain("The user is asking these existing teammates directly: Chief (chief).");
    expect(direct).toContain("only the few lines of this chat it depends on, never the whole chat");
    expect(direct).toContain("Do not answer the question yourself");
  });

  it("keeps the soft wording outside the person's own one-to-one chat", () => {
    expect(taggedSection(named, false, true)).toBe(taggedSection(named, false, false));
  });
});
