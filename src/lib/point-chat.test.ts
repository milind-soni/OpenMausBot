import { describe, expect, it } from "vitest";
import { POINT_LIMITS } from "../../shared/app-frame/point";
import type { ScreenPick } from "../../shared/screen-pick";
import { addCapture, pictureName, pointBot, pointFrame, type PointCapture } from "./point-chat";

const SAVE: ScreenPick = {
  kind: "screen", what: "spot", app: { name: "Notes", bundleId: "com.apple.Notes" }, display: { width: 1440, height: 900 },
  point: { x: 130, y: 210 }, element: { role: "AXButton", title: "Save", rect: { x: 120, y: 200, width: 80, height: 24 } },
};
const capture = (id: number, pick: ScreenPick = SAVE): PointCapture => ({ id, pick, app: pick.app?.name ?? null });

describe("addCapture", () => {
  it("keeps captures in order, takes the same thing pointed at again in the earlier chip's place, and stops at the limit", () => {
    const other = { ...SAVE, element: { ...SAVE.element!, title: "Share", rect: { ...SAVE.element!.rect, x: 220 } } };
    let list = addCapture([], capture(1));
    list = addCapture(list, capture(2, other));
    list = addCapture(list, capture(3, { ...SAVE, point: { x: 150, y: 212 } }));
    expect(list.map((each) => each.id)).toEqual([3, 2]);
    list = addCapture(list, { ...capture(2, other), missing: "failed" });
    expect(list[1]).toMatchObject({ id: 2, missing: "failed" });
    const bare = { ...SAVE, element: undefined };
    list = addCapture(list, capture(4, bare));
    list = addCapture(list, capture(5, { ...bare, point: { x: 134, y: 214 } }));
    list = addCapture(list, capture(6, { ...bare, point: { x: 400, y: 214 } }));
    expect(list.map((each) => each.id)).toEqual([3, 2, 5, 6]);
    const trail = { ...SAVE, what: "trail" as const, path: [[100, 200, 0], [130, 210, 90]] as Array<[number, number, number]> };
    expect(addCapture(list, capture(7, trail)).map((each) => each.id)).toEqual([3, 2, 5, 6, 7]);
    let full: PointCapture[] = [];
    for (let id = 1; id <= POINT_LIMITS.perMessage + 2; id += 1) full = addCapture(full, capture(id, { ...bare, point: { x: id * 20, y: 0 } }));
    expect(full).toHaveLength(POINT_LIMITS.perMessage);
  });

  it("keeps two areas over the same element apart, and takes the same area marked again in its place", () => {
    const area = { ...SAVE, what: "area" as const, area: { x: 100, y: 190, width: 200, height: 60 } };
    let list = addCapture([], capture(1, area));
    list = addCapture(list, capture(2, { ...area, area: { x: 100, y: 260, width: 200, height: 60 } }));
    expect(list.map((each) => each.id)).toEqual([1, 2]);
    list = addCapture(list, capture(3, { ...area, area: { x: 103, y: 188, width: 195, height: 64 } }));
    expect(list.map((each) => each.id)).toEqual([3, 2]);
    // A spot on the same element is another thing.
    expect(addCapture(list, capture(4, SAVE)).map((each) => each.id)).toEqual([3, 2, 4]);
  });
});

describe("pointBot", () => {
  const bots = [
    { id: "chief", name: "Chief", chiefOfStaff: true },
    { id: "maus", name: "MausBot", defaultBot: {} },
    { id: "scout", name: "Scout" },
  ];
  it("asks the bot last chosen, else the one open in the app, else MausBot, else the Chief", () => {
    expect(pointBot(bots, "scout", "chief")?.id).toBe("scout");
    expect(pointBot(bots, "gone", "chief")?.id).toBe("chief");
    expect(pointBot(bots, null, null)?.id).toBe("maus");
    expect(pointBot(bots.filter((bot) => bot.id !== "maus"), null, null)?.id).toBe("chief");
  });
});

describe("pointFrame", () => {
  it("streams the reply of its own conversation only, and says when the bot waits on the person", () => {
    const idle = { state: "idle" as const, streaming: "" };
    let now = pointFrame([], idle, { kind: "runtime", event: { type: "turn.started", threadId: "t" } }, "t");
    now = pointFrame(now.lines, now.reply, { kind: "runtime", event: { type: "content.delta", threadId: "t", streamKind: "assistant_text", delta: "Hi" } }, "t");
    expect(now.reply).toEqual({ state: "working", streaming: "Hi" });
    expect(pointFrame(now.lines, now.reply, { kind: "runtime", event: { type: "content.delta", threadId: "x", streamKind: "assistant_text", delta: "!" } }, "t").reply.streaming).toBe("Hi");
    now = pointFrame(now.lines, now.reply, { kind: "message", threadId: "t", message: { id: "m1", role: "bot", kind: "text", text: "Hi there" } }, "t");
    expect(now.lines).toEqual([{ id: "m1", role: "bot", text: "Hi there" }]);
    expect(pointFrame(now.lines, now.reply, { kind: "message", threadId: "t", message: { id: "m2", role: "bot", kind: "options" } }, "t").reply.state).toBe("needs-you");
  });
});

it("names a picture by its app and capture only", () => {
  expect(pictureName({ id: 3, app: "Google Chrome" })).toBe("Google-Chrome-3.jpg");
  expect(pictureName({ id: 4, app: null })).toBe("screen-4.jpg");
});

it("does not allocate a transcript copy for another conversation's events", () => {
  const lines = [{ id: "m", role: "user" as const, text: "hello" }];
  const reply = { state: "working" as const, streaming: "" };
  const result = pointFrame(lines, reply, { kind: "runtime", event: { type: "turn.completed", threadId: "elsewhere" } }, "here");
  expect(result.lines).toBe(lines); expect(result.reply).toBe(reply);
});
