// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointCapturesBridge, PointRecordingView } from "../../shared/point-and-ask";
import type { DemonstrationPick } from "../../shared/demonstration";
import { browserPicksFor, pictureStillPicked, removeBrowserPick, removeRecordingStep, takeAllPointed, useBrowserPicks, usePickPictureIntake } from "./browser-picks";

const PICK: DemonstrationPick = {
  kind: "demonstration", duration: 9_000, display: { width: 1512, height: 982 },
  steps: [
    { kind: "app", at: 0, app: "Mail" },
    { kind: "click", at: 1_200, app: "Mail", text: "Inbox", picture: "recording-3-abc-1.jpg" },
    { kind: "point", at: 4_000, app: "Mail", text: "Archive", picture: "recording-3-abc-2.jpg" },
  ],
  narration: "archive the newest one",
};
const VIEW: PointRecordingView = {
  id: 3, pick: PICK, app: "Mail", video: new Uint8Array([0, 0, 0, 24]),
  frames: [{ name: "recording-3-abc-1.jpg", bytes: new Uint8Array([1]) }, { name: "recording-3-abc-2.jpg", bytes: new Uint8Array([2]) }],
};
const SHOWN = { x: 10, y: 10, width: 120, height: 28, top: 10, left: 10, right: 130, bottom: 38, toJSON: () => ({}) } as DOMRect;

let hear: Parameters<PointCapturesBridge>[0] | null;
let offered: File[];
let box: DOMRect;
let host: HTMLDivElement;
let root: Root;

function Box({ draftId, threadId }: { draftId: string; threadId: string }) {
  usePickPictureIntake(draftId, threadId, async (files) => { offered.push(...files); return []; });
  const picks = useBrowserPicks(threadId);
  return createElement("div", null, picks.map((pick) => createElement("span", { key: pick.id, "data-pick-id": pick.id })));
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  hear = null;
  offered = [];
  box = SHOWN;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => box);
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:video");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  document.elementFromPoint = (() => document.querySelector("[data-pick-id]")) as typeof document.elementFromPoint;
  (window as unknown as { ogb: unknown }).ogb = { pointCaptures: ((callback) => { hear = callback; return () => { hear = null; }; }) as PointCapturesBridge };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
});

const show = (threadId: string) => act(async () => { root.render(createElement(Box, { draftId: `bot:scout:${threadId}`, threadId })); });
const answer = async (message: Parameters<Parameters<PointCapturesBridge>[0]>[0]) => {
  let result: boolean | Promise<boolean> = false;
  await act(async () => { result = await hear!(message); await new Promise((resolve) => setTimeout(resolve, 0)); });
  return result;
};

describe("a Show and tell recording in the app's own message box", () => {
  it("lands as one chip with its frames as the message's pictures, and a send carries the timeline naming them", async () => {
    await show("r-1");
    expect(await answer({ kind: "recording", value: VIEW })).toBe(true);
    const chips = browserPicksFor("r-1");
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({ kind: "demonstration", duration: 9_000, narration: "archive the newest one" });
    expect(offered.map((file) => [file.name, file.type])).toEqual([["recording-3-abc-1.jpg", "image/jpeg"], ["recording-3-abc-2.jpg", "image/jpeg"]]);
    expect(pictureStillPicked("r-1", "recording-3-abc-2.jpg")).toBe(true);
    const sent = takeAllPointed("r-1", [{ kind: "image", name: "recording-3-abc-1.jpg" }]);
    expect(sent?.pointed).toEqual([{ ...PICK, steps: [PICK.steps[0], PICK.steps[1], { ...PICK.steps[2], picture: undefined }].map((step) => Object.fromEntries(Object.entries(step).filter(([, value]) => value !== undefined))) }]);
    expect(JSON.stringify(sent?.pointed)).not.toContain("blob:");
  });

  it("a step taken out takes its picture with it, and the chip taken out drops its video", async () => {
    await show("r-2");
    await answer({ kind: "recording", value: VIEW });
    const [chip] = browserPicksFor("r-2");
    expect(removeRecordingStep("r-2", chip!.id, 1)).toBe("recording-3-abc-1.jpg");
    expect(removeRecordingStep("r-2", chip!.id, 0)).toBeNull();
    const left = browserPicksFor("r-2")[0];
    expect(left?.kind === "demonstration" && left.steps.map((step) => step.kind)).toEqual(["point"]);
    expect(pictureStillPicked("r-2", "recording-3-abc-1.jpg")).toBe(false);
    removeBrowserPick("r-2", chip!.id);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:video");
  });

  it("drops its chip when the input took it after all", async () => {
    await show("r-4");
    expect(await answer({ kind: "recording", value: VIEW })).toBe(true);
    await answer({ kind: "drop", value: { id: VIEW.id } });
    expect(browserPicksFor("r-4")).toEqual([]);
  });

  it("says no when its chip could not be seen, so the recording goes to the input", async () => {
    await show("r-3");
    box = { ...SHOWN, width: 0, height: 0 } as DOMRect;
    expect(await answer({ kind: "recording", value: VIEW })).toBe(false);
    expect(browserPicksFor("r-3")).toEqual([]);
    expect(offered).toEqual([]);
  });
});
