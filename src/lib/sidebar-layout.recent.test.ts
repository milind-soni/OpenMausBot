import { describe, expect, it } from "vitest";
import {
  BOT_CHATS_SECTION_ID,
  BOTS_SECTION_ID,
  CHANNELS_SECTION_ID,
  PINNED_SECTION_ID,
  byRecentActivity,
  recentSidebarRows,
  recentSidebarSections,
  sidebarActivityAt,
  sidebarSectionActivity,
  userSectionId,
} from "./sidebar-layout";

type Row = { id: string; section?: string; tasks?: Array<{ threadId?: string; lastThreadOrderAt?: number; updatedAt?: number; createdAt?: number; routineRunId?: string; archivedAt?: number }>; messages?: Array<{ at: number }>; lastAt?: number };
const row = (id: string, at: number, extra: Partial<Row> = {}): Row => ({ id, tasks: [{ createdAt: 1, lastThreadOrderAt: at }], ...extra });
const ids = (rows: readonly { id: string }[]) => rows.map((entry) => entry.id);

describe("sidebarActivityAt", () => {
  it("takes the newest of its conversations, its last message and the other place's stamp", () => {
    expect(sidebarActivityAt({ tasks: [{ lastThreadOrderAt: 5 }, { updatedAt: 9 }, { createdAt: 7 }] })).toBe(9);
    expect(sidebarActivityAt({ tasks: [{ lastThreadOrderAt: 5 }], messages: [{ at: 2 }, { at: 12 }] })).toBe(12);
    expect(sidebarActivityAt({ lastAt: 30 })).toBe(30);
    expect(sidebarActivityAt({})).toBe(0);
  });

  it("leaves out routine runs and archived conversations", () => {
    expect(sidebarActivityAt({ tasks: [{ lastThreadOrderAt: 5 }, { lastThreadOrderAt: 50, routineRunId: "r" }, { lastThreadOrderAt: 40, archivedAt: 0 }] })).toBe(5);
  });

  it("leaves out the messages of an open routine run", () => {
    const tasks = [{ threadId: "chat", lastThreadOrderAt: 5 }, { threadId: "run", lastThreadOrderAt: 6, routineRunId: "r" }];
    expect(sidebarActivityAt({ threadId: "run", tasks, messages: [{ at: 60 }] })).toBe(5);
    expect(sidebarActivityAt({ threadId: "chat", tasks, messages: [{ at: 60 }] })).toBe(60);
  });
});

describe("byRecentActivity", () => {
  it("lists the newest first and keeps the given order between equal times", () => {
    expect(ids(byRecentActivity([row("a", 1), row("b", 3), row("c", 1), row("d", 2)]))).toEqual(["b", "d", "a", "c"]);
  });
});

describe("recentSidebarRows", () => {
  it("sorts the main list, department bots and rooms, and leaves pinned bots and Chiefs as placed", () => {
    const bots = {
      pinnedBots: [row("p1", 1), row("p2", 9)],
      sectionChiefs: [row("c1", 1, { section: "Ops" }), row("c2", 9, { section: "Ops" })],
      sectionedBots: [row("s1", 1, { section: "Ops" }), row("s2", 5, { section: "Sales" }), row("s3", 8, { section: "Ops" })],
      unsectionedBots: [row("u1", 1), row("u2", 2)],
    };
    const rooms = { botChats: [row("d1", 1), row("d2", 3)], sectionedRooms: [row("r1", 1, { section: "Ops" }), row("r2", 4, { section: "Ops" })], unsectionedRooms: [row("g1", 2), row("g2", 6)] };
    const shown = recentSidebarRows(bots, rooms);
    expect(ids(shown.bots.pinnedBots)).toEqual(["p1", "p2"]);
    expect(ids(shown.bots.sectionChiefs)).toEqual(["c1", "c2"]);
    expect(ids(shown.bots.sectionedBots)).toEqual(["s3", "s2", "s1"]);
    expect(ids(shown.bots.unsectionedBots)).toEqual(["u2", "u1"]);
    expect(ids(shown.rooms.botChats)).toEqual(["d2", "d1"]);
    expect(ids(shown.rooms.sectionedRooms)).toEqual(["r2", "r1"]);
    expect(ids(shown.rooms.unsectionedRooms)).toEqual(["g2", "g1"]);
  });
});

describe("recent section order", () => {
  it("gives each section the newest activity of the bots and rooms listed in it", () => {
    const activity = sidebarSectionActivity({
      sectionChiefs: [row("c", 7, { section: "Ops" })],
      sectionedBots: [row("s", 3, { section: "Ops" }), row("t", 4, { section: "Sales" })],
      unsectionedBots: [row("u", 2)],
      botChats: [row("d", 5)],
      sectionedRooms: [row("r", 9, { section: "Sales" })],
      unsectionedRooms: [row("g", 1)],
    });
    expect(Object.fromEntries(activity)).toEqual({
      [BOTS_SECTION_ID]: 2, [CHANNELS_SECTION_ID]: 1, [BOT_CHATS_SECTION_ID]: 5, [userSectionId("Ops")]: 7, [userSectionId("Sales")]: 9,
    });
  });

  it("keeps Pinned first and lists the other sections newest first, ties in their saved order", () => {
    const ops = userSectionId("Ops"), sales = userSectionId("Sales"), legal = userSectionId("Legal");
    const activity = new Map([[BOTS_SECTION_ID, 2], [ops, 1], [sales, 9]]);
    expect(recentSidebarSections([BOTS_SECTION_ID, PINNED_SECTION_ID, ops, legal, sales], activity)).toEqual([PINNED_SECTION_ID, sales, BOTS_SECTION_ID, ops, legal]);
    expect(recentSidebarSections([ops, sales], activity)).toEqual([sales, ops]);
  });
});
