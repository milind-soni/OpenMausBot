import { describe, expect, it } from "vitest";

import "../server-line-packs.ts";
import { createDepartmentWall } from "../department-wall.ts";
import { setDepartmentWall } from "../peer-roster.ts";
import { outsideRoomNote, refusedRow, sentRow, teammateResultRow, WAIT_CARD_CLOSED_REASON } from "./handoff-sent.ts";

const sender = { id: "chief", name: "Chief", color: "blue" };
const recipient = { id: "buyer", name: "Buyer Research", color: "green" };
const sales = { id: "sales", name: "Sales", here: true };

describe("sentRow", () => {
  it("marks a hand-off it sent as a spawn of the turn that sent it, so the chat can group that turn's children; a room's chip opens none", () => {
    const sent = sentRow({ sender, recipient, threadId: "buyer-work", via: "direct", turnId: "turn-1" });
    expect(sent.spawn).toEqual({ turnId: "turn-1" });
    // The row's own turnId stays unset: a guarded request reads a row with one as its turn's output (guardedRequestSnapshot).
    expect(sent).not.toHaveProperty("turnId");
    expect(sentRow({ sender, recipient, threadId: "buyer-work", via: "direct" }).spawn).toEqual({});
    expect(sentRow({ sender, recipient, threadId: "sales-thread", room: sales, via: "room" })).not.toHaveProperty("spawn");
  });

  it("records the request only for a direct turn in its own conversation", () => {
    const input = { sender, recipient, threadId: "work", via: "direct", turnId: "t", requestMessageId: "first" } as const;
    expect(sentRow(input)).toMatchObject({ spawn: { turnId: "t" }, requestMessageId: "first" });
    expect(sentRow(input)).not.toHaveProperty("turnId");
    expect(sentRow({ ...input, room: sales })).not.toHaveProperty("requestMessageId");
    expect(sentRow({ ...input, via: "lane" })).not.toHaveProperty("requestMessageId");
    expect(sentRow({ ...input, turnId: undefined })).not.toHaveProperty("requestMessageId");
  });

  it("carries the files passed with the hand-off, for the line's chips", () => {
    const report = { kind: "file" as const, path: "/data/attachments/1f0c.pdf", mime: "application/pdf", name: "report.pdf" };
    expect(sentRow({ sender, recipient, threadId: "buyer-work", via: "direct", attachments: [report] }).attachments).toEqual([report]);
    expect(sentRow({ sender, recipient, threadId: "buyer-work", via: "direct", attachments: [] })).not.toHaveProperty("attachments");
    expect(sentRow({ sender, recipient, threadId: "buyer-work", via: "direct" })).not.toHaveProperty("attachments");
  });

  it("says a bot outside the addressed room got the work directly, and links to its thread", () => {
    const row = sentRow({ sender, recipient, threadId: "buyer-work", title: "@Chief · work", room: sales, via: "direct" });
    expect(row).toMatchObject({
      tool: { name: "Sent to Buyer Research directly: it isn't in this room.", ok: true },
      sentDirectly: { name: "Buyer Research" },
      threadRef: { botId: "buyer", threadId: "buyer-work", title: "@Chief · work" },
    });
    expect(row.comm).toBeUndefined();
    const elsewhere = sentRow({ sender, recipient, threadId: "buyer-work", room: { ...sales, here: false }, via: "direct" });
    expect(elsewhere.tool?.name).toBe("Sent to Buyer Research directly: it isn't in Sales.");
    expect(elsewhere.sentDirectly).toEqual({ name: "Buyer Research", room: "Sales" });
  });

  it("keeps the room chip, the lane link and a plain direct hand-off as they were", () => {
    expect(sentRow({ sender, recipient, threadId: "sales-thread", room: { ...sales, here: false }, via: "room", reason: "why" })).toMatchObject({
      tool: { name: "Sent to Buyer Research · Sales", ok: true, output: "why" },
      comm: { groupId: "sales", threadId: "sales-thread", withBotId: "buyer" },
    });
    const lane = sentRow({ sender, recipient, threadId: "lane", title: "Sales · job", room: sales, via: "lane" });
    expect([lane.tool?.name, lane.threadRef?.threadId, lane.sentDirectly]).toEqual(["Sent to Buyer Research", "lane", undefined]);
    const direct = sentRow({ sender, recipient, threadId: "buyer-work", via: "direct" });
    expect([direct.tool?.name, direct.threadRef?.title, direct.sentDirectly]).toEqual(["Sent to Buyer Research", "Teammate work", undefined]);
  });

  it("names a bot's own new thread by its title, linked like a teammate's", () => {
    const own = sentRow({ sender, recipient: sender, threadId: "chief-review", title: "Review: GPT", via: "direct", doneWhen: "every finding has a line" });
    expect(own).toMatchObject({ tool: { name: "Opened thread #Review: GPT", ok: true }, doneWhen: "every finding has a line",
      threadRef: { botId: "chief", threadId: "chief-review", title: "Review: GPT" } });
  });
});

describe("outsideRoomNote", () => {
  it("leads a receipt only when the bot isn't in the room the work was addressed to", () => {
    expect(outsideRoomNote(sales, "direct")).toBe("it isn't in this room, so it got this directly: ");
    expect(outsideRoomNote({ ...sales, here: false }, "direct")).toBe("it isn't in Sales, so it got this directly: ");
    expect(outsideRoomNote(sales, "room")).toBe("");
    expect(outsideRoomNote(undefined, "direct")).toBe("");
  });
});

describe("a refused hand-off's row", () => {
  it("is its own failed chip naming the teammate, from the bot that tried", () => {
    expect(refusedRow(undefined, { id: "atlas", name: "Atlas", color: "green" }, { id: "forge", name: "Forge" })).toEqual({
      role: "bot", kind: "activity", from: { botId: "atlas", name: "Atlas", color: "green" },
      tool: { name: "Couldn't reach Forge", ok: false }, handoffRefused: { botId: "forge", name: "Forge" },
    });
  });

  it("says when the team's department rule or its own rules refused it, rather than the bots being shared apart", () => {
    const atlas = { id: "atlas", name: "Atlas", color: "green", section: "Engineering" }, finder = { id: "finder", name: "Finder", section: "Research" };
    setDepartmentWall(createDepartmentWall({ bots: () => [atlas, finder], coordination: () => ({ reach: "closed", enabled: false, mode: "all" }) }));
    expect(refusedRow(undefined, atlas, finder).handoffRefused).toEqual({ botId: "finder", name: "Finder", reason: "department" });
    setDepartmentWall(createDepartmentWall({ bots: () => [atlas, finder], coordination: () => ({ enabled: false, mode: "all" }), rules: () => ({ bots: { atlas: { never: ["finder"] } } }) }));
    expect(refusedRow(undefined, atlas, finder).handoffRefused).toEqual({ botId: "finder", name: "Finder", reason: "rules" });
    setDepartmentWall(null);
  });
});

describe("teammateResultRow", () => {
  it("says a stopped teammate was stopped, and keeps the reason for work that ended without a Stop", () => {
    const row = (language: string, cause: string) =>
      teammateResultRow(language, { status: "cancelled", outcome: "stopped", outcomeDetail: cause, result: cause }, "Writer", undefined, undefined);
    expect(row("en", "Stopped by user")).toBe("Writer — stopped");
    expect(row("pt-br", "Stopped by user")).toBe("Writer — interrompido");
    expect(row("en", WAIT_CARD_CLOSED_REASON)).toBe("Writer — cancelled: The card it waited on was replaced or closed");
    expect(row("en", "Its room closed")).toBe("Writer — cancelled: Its room closed");
  });
});
