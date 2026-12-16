// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointCapturesBridge } from "../../shared/point-and-ask";
import type { ScreenPick } from "../../shared/screen-pick";
import { browserPicksFor, takeAllPointed, usePickPictureIntake, useBrowserPicks } from "./browser-picks";
import { isDraftAttachmentPending } from "./drafts";

const PICK: ScreenPick = {
  kind: "screen", what: "trail", app: { name: "Notes" }, display: { width: 1440, height: 900 }, point: { x: 140, y: 212 },
  path: [[100, 200, 0], [140, 212, 200]], element: { role: "AXButton", title: "Save", rect: { x: 120, y: 200, width: 80, height: 24 } },
};
const SHOWN = { x: 10, y: 10, width: 120, height: 28, top: 10, left: 10, right: 130, bottom: 38, toJSON: () => ({}) } as DOMRect;
const HIDDEN = { ...SHOWN, width: 0, height: 0, right: 10, bottom: 10 } as DOMRect;

let hear: Parameters<PointCapturesBridge>[0] | null;
let offered: File[];
let box: DOMRect;
let covered: boolean;
let host: HTMLDivElement;
let root: Root;

const capture = (id: number, pick: ScreenPick = PICK) => ({ kind: "capture" as const, value: { id, pick, app: "Notes", icon: null } });

/** A message box as the composer mounts it, with its chips drawn as PointedChips draws them. */
function Box({ draftId, threadId }: { draftId: string; threadId: string }) {
  usePickPictureIntake(draftId, threadId, async (files) => { offered.push(...files); return []; });
  const picks = useBrowserPicks(threadId);
  return createElement("div", null, picks.map((pick) => createElement("span", { key: pick.id, "data-pick-id": pick.id })));
}
const bot = (threadId: string) => createElement(Box, { draftId: `bot:scout:${threadId}`, threadId });

async function show(element: ReturnType<typeof createElement>) {
  await act(async () => { root.render(element); });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  hear = null;
  offered = [];
  box = SHOWN;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => box);
  covered = false;
  document.elementFromPoint = (() => (covered ? document.body : document.querySelector("[data-pick-id]"))) as typeof document.elementFromPoint;
  const bridge: PointCapturesBridge = (callback) => { hear = callback; return () => { hear = null; }; };
  (window as unknown as { ogb: unknown }).ogb = { pointCaptures: bridge };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
});

const answer = async (message: Parameters<Parameters<PointCapturesBridge>[0]>[0]) => {
  let result: boolean | Promise<boolean> = false;
  await act(async () => { result = await hear!(message); await new Promise((resolve) => setTimeout(resolve, 0)); });
  return result;
};

describe("Show and tell captures in the app's own message box", () => {
  it("puts a capture in the open message box as a chip and its picture beside it, and a send carries both", async () => {
    await show(bot("t-1"));
    expect(await answer(capture(7))).toBe(true);
    const [chip] = browserPicksFor("t-1");
    expect(chip).toMatchObject({ kind: "screen", what: "trail", app: { name: "Notes" } });
    expect(chip!.picture).toMatch(/^Notes-[\w-]+-7\.jpg$/);
    expect(isDraftAttachmentPending("bot:scout:t-1"), "Send waits for the picture").toBe(true);
    await answer({ kind: "picture", value: { id: 7, bytes: new Uint8Array([1, 2, 3]), width: 10, height: 10 } });
    expect(isDraftAttachmentPending("bot:scout:t-1"), "and stops waiting once it is in").toBe(false);
    expect(offered.map((file) => [file.name, file.type])).toEqual([[chip!.picture, "image/jpeg"]]);
    expect(takeAllPointed("t-1", [{ kind: "image", name: chip!.picture }])?.pointed).toEqual([{ ...PICK, picture: chip!.picture }]);
  });

  it("puts an area in the open message box with the picture of the area as it came, and a send says the picture is that area", async () => {
    await show(bot("t-area"));
    const area = { x: 100, y: 150, width: 320, height: 200 };
    const boxed: ScreenPick = { ...PICK, what: "area", path: undefined, point: { x: 260, y: 250 }, area, pictureRect: area };
    expect(await answer(capture(21, boxed))).toBe(true);
    const [chip] = browserPicksFor("t-area");
    await answer({ kind: "picture", value: { id: 21, bytes: new Uint8Array([4, 5]), width: 640, height: 400 } });
    expect(offered).toHaveLength(1);
    expect(new Uint8Array(await offered[0]!.arrayBuffer())).toEqual(new Uint8Array([4, 5]));
    expect(takeAllPointed("t-area", [{ kind: "image", name: chip!.picture }])?.pointed).toEqual([{ ...boxed, picture: chip!.picture }]);
  });

  it("says no when the chip could not be seen, and takes it back, so the capture goes to the input", async () => {
    await show(bot("t-2"));
    box = HIDDEN;
    expect(await answer(capture(8))).toBe(false);
    expect(browserPicksFor("t-2")).toEqual([]);
  });

  it("says no when something lies over the message box, as Settings or a first-run screen does", async () => {
    await show(bot("t-7"));
    covered = true;
    expect(await answer(capture(12))).toBe(false);
    expect(browserPicksFor("t-7")).toEqual([]);
  });

  it("never takes a capture into a room's message box", async () => {
    await show(createElement(Box, { draftId: "group:room:t-3", threadId: "t-3" }));
    expect(hear).toBeNull();
  });

  it("takes the same thing pointed at again as the chip already there, and drops a chip the input took after all", async () => {
    await show(bot("t-4"));
    expect(await answer(capture(9))).toBe(true);
    expect(await answer(capture(10, { ...PICK, point: { x: 141, y: 213 } }))).toBe(true);
    expect(browserPicksFor("t-4")).toHaveLength(1);
    await answer({ kind: "drop", value: { id: 9 } });
    expect(browserPicksFor("t-4")).toHaveLength(1);
    await answer({ kind: "drop", value: { id: 10 } });
    expect(browserPicksFor("t-4")).toEqual([]);
  });

  it("a capture whose picture could not be made keeps its chip, and a send names no picture", async () => {
    await show(bot("t-5"));
    await answer(capture(11, { ...PICK, what: "spot", path: undefined }));
    await answer({ kind: "picture", value: { id: 11, error: "no-access" } });
    expect(offered).toEqual([]);
    expect(isDraftAttachmentPending("bot:scout:t-5")).toBe(false);
    expect(takeAllPointed("t-5", [])?.pointed[0]).not.toHaveProperty("picture");
  });

  it("listens only while a single bot's message box is mounted", async () => {
    await show(bot("t-6"));
    expect(hear).not.toBeNull();
    await show(createElement("div"));
    expect(hear).toBeNull();
  });
});

it("refreshes a repeated capture with its new screenshot and spoken instruction", async () => {
  await show(bot("review-repeat"));
  expect(await answer(capture(501))).toBe(true);
  await answer({ kind: "picture", value: { id: 501, bytes: new Uint8Array([1]), width: 10, height: 10 } });
  expect(await answer(capture(502))).toBe(true);
  await answer({ kind: "picture", value: { id: 502, bytes: new Uint8Array([2]), width: 10, height: 10 } });
  await answer({ kind: "words", value: { id: 502, said: { text: "Use this newer value" } } });
  expect(offered).toHaveLength(2);
  expect(browserPicksFor("review-repeat")[0]).toMatchObject({ said: { text: "Use this newer value" } });
});
