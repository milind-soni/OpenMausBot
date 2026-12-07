// @vitest-environment happy-dom
import { act, createElement, Fragment, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pencil } from "lucide-react";

const fixture = vi.hoisted(() => ({
  state: { computerOpen: false, settingsOpen: false, inspectorOpen: false, activityOpen: false, activeView: "chat", groups: [], bots: [], forkPanel: null as null | object },
  wide: true,
}));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => ({ state: fixture.state, dispatch: () => {} }) }));
vi.mock("@/state/store-ref", () => ({ useOptionalStoreRef: () => ({ dispatch: () => {}, state: () => fixture.state }) }));

const { closeFilePreview } = await import("@/lib/file-preview");
const { AttachmentGallery } = await import("../AttachmentGallery");
const { FilePreviewPanel } = await import("../FilePreviewPanel");
const { registerMediaSurface } = await import("./media-surface");
const { forgetPlayback, readPlayback, rememberPlayback } = await import("./media-item");
const { ensureVideo, forgetVideos, hostVideo, liveVideoCount, videoEntry } = await import("./media-element");
const { clampZoom } = await import("./MediaViewer");
// The pane loads this lazily; loaded once here so the tests wait only on React.
await import("./MediaPaneContent");

const message = { threadId: "t1", messageId: "m1" };
const IMAGES = ["/workspace/harbour-dawn.png", "/workspace/harbour-noon.png"];
const CLIP = { path: "/workspace/harbour-tour.mp4", name: "harbour-tour.mp4", private: true };
const MEDIA_URL = `/api/threads/t1/messages/m1/file?media=${"b".repeat(43)}`;
let host: HTMLDivElement, root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: fixture.wide && query === "(min-width: 1280px)", addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ url: MEDIA_URL, mime: "video/mp4" }), {
    headers: { "content-type": "application/json", "x-openmausbot-media": "1" },
  })));
  fixture.wide = true;
  fixture.state.forkPanel = null;
  forgetPlayback();
  forgetVideos();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { closeFilePreview(); root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

async function render(props: Parameters<typeof AttachmentGallery>[0]) {
  await act(async () => root.render(createElement(Fragment, null,
    createElement("main", { "data-look": "chat" }, createElement(AttachmentGallery, { message, ...props })),
    createElement(FilePreviewPanel, { threadId: "t1" }),
  )));
}
async function loadThumbnails() {
  await act(async () => { for (const img of host.querySelectorAll("main img")) img.dispatchEvent(new Event("load")); });
}
const pane = () => host.querySelector<HTMLElement>("aside[data-file-preview]");
const fullDialog = () => document.body.querySelector<HTMLElement>("[role=dialog][aria-label$='in full view']");
const button = (scope: ParentNode, label: string) => scope.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

describe("an image in the chat", () => {
  it("opens beside the chat on click, with the chat still there and no lightbox", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(pane()?.querySelector("[data-media-pane=image] img")).not.toBeNull());
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-dawn.png");
    expect(pane()!.querySelector<HTMLImageElement>("[data-media-pane] img")!.getAttribute("src")).toBe("/api/attachments/harbour-dawn.png");
    expect(fullDialog()).toBeNull();
    expect(host.querySelector("main img")).not.toBeNull();
  });

  it("switches beside -> full -> beside with the same picture element, so nothing reloads", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(pane()?.querySelector("[data-media-pane] img")).not.toBeNull());
    const picture = pane()!.querySelector("[data-media-pane] img")!;

    await act(async () => button(pane()!, "Full view").click());
    expect(fullDialog()).not.toBeNull();
    expect(fullDialog()!.querySelector("img")).toBe(picture);
    expect(pane()!.textContent).toContain("Showing in full view");

    await act(async () => button(fullDialog()!, "Show beside the chat").click());
    await vi.waitFor(() => expect(fullDialog()).toBeNull());
    expect(pane()!.querySelector("[data-media-pane] img")).toBe(picture);
  });

  it("opens straight into full view from the corner button with no pane behind it, and Escape steps back to the side pane", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Open harbour-noon.png in full view").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    // The chat does not reflow behind it: no 400 px pane was mounted.
    expect(pane()).toBeNull();
    expect(fullDialog()!.querySelector("img")!.getAttribute("src")).toBe("/api/attachments/harbour-noon.png");
    expect(fullDialog()!.textContent).toContain("2 of 2");

    await act(async () => { fullDialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(fullDialog()).toBeNull();
    expect(pane()).not.toBeNull();
  });

  it("leaves full view on Escape even when focus has left it, without closing the pane", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Open harbour-noon.png in full view").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(fullDialog()).toBeNull();
    expect(pane()).not.toBeNull();
  });

  it("puts the keys on the stage at once: arrows step (the title follows) and F toggles full view", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(pane()?.querySelector("[data-media-stage=image]")).not.toBeNull());
    const stage = () => document.querySelector<HTMLElement>("[data-media-stage=image]")!;
    expect(document.activeElement).toBe(stage());
    // One header: the title, the buttons and close share the pane's own row.
    expect(pane()!.querySelectorAll("header")).toHaveLength(1);
    expect(pane()!.querySelector("header")!.querySelector("[aria-label='Close preview']")).not.toBeNull();
    await act(async () => { stage().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(stage().querySelector("img")!.getAttribute("src")).toBe("/api/attachments/harbour-noon.png");
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-noon.png");
    await act(async () => { stage().dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true })); });
    expect(fullDialog()).not.toBeNull();
  });

  it("opens in full view on a window too narrow for the pane, with no dead Show beside button", async () => {
    fixture.wide = false;
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    expect(pane()).toBeNull();
    expect(fullDialog()!.querySelector("[aria-label='Show beside the chat']")).toBeNull();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await vi.waitFor(() => expect(fullDialog()).toBeNull());
    expect(pane()).toBeNull();
  });

  it("opens in full view while the side chat is open, so two panels never share the side", async () => {
    fixture.state.forkPanel = { threadId: "fork" };
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    expect(pane()).toBeNull();
  });

  it("zooms with two fingers and steps on a sideways swipe", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(pane()?.querySelector("[data-media-stage=image]")).not.toBeNull());
    const stage = () => document.querySelector<HTMLElement>("[data-media-stage=image]")!;
    const touch = (type: string, pointerId: number, clientX: number, clientY: number) =>
      stage().dispatchEvent(new PointerEvent(type, { pointerId, clientX, clientY, pointerType: "touch", bubbles: true }));
    await act(async () => { touch("pointerdown", 1, 100, 100); touch("pointerdown", 2, 140, 100); });
    await act(async () => { touch("pointermove", 1, 60, 100); touch("pointermove", 2, 180, 100); });
    expect(stage().querySelector("img")!.style.transform).toContain("scale(3)");
    await act(async () => { touch("pointerup", 1, 60, 100); touch("pointerup", 2, 180, 100); });
    await act(async () => { stage().dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true })); });
    await act(async () => { touch("pointerdown", 3, 300, 100); touch("pointermove", 3, 180, 104); touch("pointerup", 3, 180, 104); });
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-noon.png");
  });

  it("takes Full view on a picture already open beside the chat", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(pane()?.querySelector("[data-media-stage=image]")).not.toBeNull());
    await act(async () => button(host, "Open harbour-dawn.png in full view").click());
    expect(fullDialog()).not.toBeNull();
  });

  it("lets another surface (a future editor) take the stage without anything else changing", async () => {
    // A draft the editor holds in its own state: it must survive a look at View and back.
    const Editor = () => {
      const [strokes, setStrokes] = useState(0);
      return createElement("button", { type: "button", "data-testid": "editor", onClick: () => setStrokes(strokes + 1) }, `strokes ${strokes}`);
    };
    const unregister = registerMediaSurface({ id: "edit", label: "Edit", Icon: Pencil, Component: Editor });
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
      await vi.waitFor(() => expect(pane()?.querySelector("[data-media-pane]")).not.toBeNull());
      await act(async () => button(pane()!, "Edit").click());
      const editor = () => pane()!.querySelector<HTMLElement>("[data-testid=editor]")!;
      await act(async () => editor().click());
      expect(editor().textContent).toBe("strokes 1");
      expect(pane()!.querySelector("[data-media-stage]")!.closest(".hidden")).not.toBeNull();
      await act(async () => button(pane()!, "View").click());
      expect(pane()!.querySelector("[data-media-stage=image]")!.closest(".hidden")).toBeNull();
      await act(async () => button(pane()!, "Edit").click());
      expect(editor().textContent).toBe("strokes 1");
    } finally {
      unregister();
    }
  });
});

describe("a clip in the chat", () => {
  it("moves the very same <video> from the card to the pane and back: no reload, no pause, no second download", async () => {
    await render({ files: [CLIP] });
    await act(async () => button(host, "Play harbour-tour.mp4 here in the chat").click());
    await vi.waitFor(() => expect(host.querySelector<HTMLVideoElement>("main video")?.getAttribute("src")).toBe(MEDIA_URL));
    const clip = host.querySelector<HTMLVideoElement>("main video")!;
    const pause = vi.spyOn(clip, "pause");
    const fetches = vi.mocked(fetch).mock.calls.length;

    await act(async () => button(host, "Open harbour-tour.mp4 beside the chat").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")).toBe(clip));
    expect(host.querySelector("main video")).toBeNull();
    expect(pause).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.length).toBe(fetches);

    await act(async () => button(host, "Open harbour-tour.mp4 in full view").click());
    expect(fullDialog()!.querySelector("video")).toBe(clip);

    await act(async () => { closeFilePreview(); });
    expect(host.querySelector("main video")).toBe(clip);
    expect(pause).not.toHaveBeenCalled();
  });

  it("opens the pane playing when the card itself is clicked", async () => {
    await render({ files: [CLIP] });
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    await act(async () => button(host, "Open harbour-tour.mp4 and play it").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")?.getAttribute("src")).toBe(MEDIA_URL));
    expect(play).toHaveBeenCalled();
    expect(host.querySelector("main video")).toBeNull();
    play.mockRestore();
  });

  it("lets only one clip play at a time, anywhere", async () => {
    const a = ensureVideo("video:t:m:/a.mp4", CLIP, message, async () => "/a.mp4");
    const b = ensureVideo("video:t:m:/b.mp4", CLIP, message, async () => "/b.mp4");
    let aPaused = false;
    Object.defineProperty(a.video, "paused", { get: () => aPaused, configurable: true });
    const pauseA = vi.spyOn(a.video, "pause").mockImplementation(() => { aPaused = true; });
    b.video.dispatchEvent(new Event("play"));
    expect(pauseA).toHaveBeenCalled();
  });

  it("gives back a clip's decoder and blob when no place shows it any more, keeping where it was", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const key = "video:t:m:/c.mp4";
    ensureVideo(key, CLIP, message, async () => new Blob(["x"], { type: "video/mp4" }));
    await vi.waitFor(() => expect(videoEntry(key)?.source).toMatch(/^blob:/));
    const card = document.createElement("div");
    document.body.append(card);
    const unhost = hostVideo(key, card);
    expect(liveVideoCount()).toBe(1);
    Object.defineProperty(videoEntry(key)!.video, "currentTime", { value: 7, configurable: true });
    unhost();
    await Promise.resolve();
    expect(liveVideoCount()).toBe(0);
    expect(revoke).toHaveBeenCalled();
    expect(readPlayback(key)).toEqual({ time: 7, playing: false });
    card.remove();
  });

  it("holds a zoomed picture inside the stage so it cannot be dragged away", () => {
    const stage = { clientWidth: 400, clientHeight: 300 } as HTMLElement;
    const img = { offsetWidth: 400, offsetHeight: 300, offsetLeft: 0, offsetTop: 0 } as HTMLElement;
    expect(clampZoom({ scale: 2, x: 500, y: 500 }, img, stage)).toEqual({ scale: 2, x: 0, y: 0 });
    expect(clampZoom({ scale: 2, x: -5000, y: -5000 }, img, stage)).toEqual({ scale: 2, x: -400, y: -300 });
    expect(clampZoom({ scale: 1, x: 30, y: 30 }, img, stage)).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it("remembers at most a bounded number of clip positions", () => {
    for (let i = 0; i < 80; i++) rememberPlayback(`video:t:m:/clip-${i}.mp4`, { time: i, playing: false });
    expect(readPlayback("video:t:m:/clip-0.mp4")).toBeUndefined();
    expect(readPlayback("video:t:m:/clip-79.mp4")).toEqual({ time: 79, playing: false });
  });
});
