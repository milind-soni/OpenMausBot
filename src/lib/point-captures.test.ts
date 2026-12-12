// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointCapturesBridge } from "../../shared/point-and-ask";
import type { ScreenPick } from "../../shared/screen-pick";
import { browserPicksFor, takeAllPointed } from "./browser-picks";
import { useDraftFileOffers } from "./drafts";
import { usePointCaptureIntake } from "./point-captures";

const PICK: ScreenPick = {
  kind: "screen", what: "trail", app: { name: "Notes" }, display: { width: 1440, height: 900 }, point: { x: 140, y: 212 },
  path: [[100, 200, 0], [140, 212, 200]], element: { role: "AXButton", title: "Save", rect: { x: 120, y: 200, width: 80, height: 24 } },
};

let hear: Parameters<PointCapturesBridge>[0] | null;
let offered: File[];
let host: HTMLDivElement;
let root: Root;

const take = async (files: File[]) => { offered.push(...files); return files.map((file) => file.name); };

function Box({ threadId }: { threadId: string }) {
  const draftId = `bot:scout:${threadId}`;
  useDraftFileOffers(draftId, take);
  usePointCaptureIntake(draftId, threadId);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  hear = null;
  offered = [];
  const bridge: PointCapturesBridge = (callback) => { hear = callback; return () => { hear = null; }; };
  (window as unknown as { ogb: unknown }).ogb = { pointCaptures: bridge };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("usePointCaptureIntake", () => {
  it("puts a capture in the open message box as a chip and its picture beside it, and a send carries both", async () => {
    await act(async () => { root.render(createElement(Box, { threadId: "t-1" })); });
    expect(hear!({ kind: "capture", value: { id: 7, pick: PICK, app: "Notes", icon: null } })).toBe(true);
    const [chip] = browserPicksFor("t-1");
    expect(chip).toMatchObject({ kind: "screen", what: "trail", app: { name: "Notes" } });
    expect(chip!.picture).toMatch(/^Notes-[\w-]+-7\.jpg$/);

    await act(async () => { hear!({ kind: "picture", value: { id: 7, bytes: new Uint8Array([1, 2, 3]), width: 10, height: 10 } }); });
    expect(offered.map((file) => [file.name, file.type])).toEqual([[chip!.picture, "image/jpeg"]]);

    const sent = takeAllPointed("t-1", [{ kind: "image", name: chip!.picture }]);
    expect(sent?.pointed).toEqual([{ ...PICK, picture: chip!.picture }]);
  });

  it("takes the same thing pointed at again as the chip already there", async () => {
    await act(async () => { root.render(createElement(Box, { threadId: "t-4" })); });
    expect(hear!({ kind: "capture", value: { id: 9, pick: PICK, app: "Notes", icon: null } })).toBe(true);
    expect(hear!({ kind: "capture", value: { id: 10, pick: { ...PICK, point: { x: 141, y: 213 } }, app: "Notes", icon: null } })).toBe(true);
    expect(browserPicksFor("t-4")).toHaveLength(1);
  });

  it("listens only while a message box shows", async () => {
    await act(async () => { root.render(createElement(Box, { threadId: "t-2" })); });
    expect(hear).not.toBeNull();
    await act(async () => { root.render(createElement("div")); });
    expect(hear).toBeNull();
  });

  it("a capture whose picture could not be made keeps its chip, and a send names no picture", async () => {
    await act(async () => { root.render(createElement(Box, { threadId: "t-3" })); });
    hear!({ kind: "capture", value: { id: 8, pick: { ...PICK, what: "spot", path: undefined }, app: "Notes", icon: null } });
    await act(async () => { hear!({ kind: "picture", value: { id: 8, error: "no-access" } }); });
    expect(offered).toEqual([]);
    const sent = takeAllPointed("t-3", []);
    expect(sent?.pointed[0]).not.toHaveProperty("picture");
  });
});
