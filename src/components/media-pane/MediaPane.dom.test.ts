// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pencil } from "lucide-react";

const fixture = vi.hoisted(() => ({
  state: { computerOpen: false, settingsOpen: false, inspectorOpen: false, activityOpen: false, activeView: "chat", groups: [], bots: [] },
  wide: true,
}));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => ({ state: fixture.state, dispatch: () => {} }) }));
vi.mock("@/state/store-ref", () => ({ useOptionalStoreRef: () => ({ dispatch: () => {}, state: () => fixture.state }) }));

const { closeFilePreview } = await import("@/lib/file-preview");
const { AttachmentGallery } = await import("../AttachmentGallery");
const { FilePreviewPanel } = await import("../FilePreviewPanel");
const { registerMediaSurface } = await import("./media-surface");
const { forgetPlayback, readPlayback, rememberPlayback, videoKey } = await import("./media-item");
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
  forgetPlayback();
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
    expect(fullDialog()).toBeNull();
    expect(pane()!.querySelector("[data-media-pane] img")).toBe(picture);
  });

  it("opens straight into full view from the corner button, and Escape steps back to the side pane", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Open harbour-noon.png in full view").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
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

  it("steps between the message's images with the arrows and toggles full view with F", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(pane()?.querySelector("[data-media-stage=image]")).not.toBeNull());
    const stage = () => document.querySelector<HTMLElement>("[data-media-stage=image]")!;
    await act(async () => { stage().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(stage().querySelector("img")!.getAttribute("src")).toBe("/api/attachments/harbour-noon.png");
    await act(async () => { stage().dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true })); });
    expect(fullDialog()).not.toBeNull();
  });

  it("keeps the lightbox on a window too narrow for the pane", async () => {
    fixture.wide = false;
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(document.body.querySelector("[role=dialog][aria-label='Preview harbour-dawn.png']")).not.toBeNull());
    expect(pane()).toBeNull();
  });

  it("lets another surface (a future editor) take the stage without anything else changing", async () => {
    const Editor = () => createElement("div", { "data-testid": "editor" }, "editing");
    const unregister = registerMediaSurface({ id: "edit", label: "Edit", Icon: Pencil, Component: Editor });
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
      await vi.waitFor(() => expect(pane()?.querySelector("[data-media-pane]")).not.toBeNull());
      await act(async () => button(pane()!, "Edit").click());
      expect(pane()!.querySelector("[data-testid=editor]")).not.toBeNull();
      expect(pane()!.querySelector("[data-media-stage]")).toBeNull();
      await act(async () => button(pane()!, "View").click());
      expect(pane()!.querySelector("[data-media-stage=image]")).not.toBeNull();
    } finally {
      unregister();
    }
  });
});

describe("a clip in the chat", () => {
  it("opens beside the chat and carries on from where it was playing inline", async () => {
    await render({ files: [CLIP] });
    await act(async () => button(host, "Preview harbour-tour.mp4").click());
    const inline = host.querySelector<HTMLVideoElement>("main video")!;
    expect(inline.getAttribute("src")).toBe(MEDIA_URL);
    Object.defineProperty(inline, "currentTime", { value: 12.5, writable: true, configurable: true });
    let inlinePaused = false;
    Object.defineProperty(inline, "paused", { get: () => inlinePaused, configurable: true });
    // As a browser does: paused at once, the pause event a moment later, after the pane has read where to carry on.
    const pause = vi.spyOn(inline, "pause").mockImplementation(() => { inlinePaused = true; setTimeout(() => inline.dispatchEvent(new Event("pause")), 0); });

    await act(async () => button(host, "Open harbour-tour.mp4 beside the chat").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")).not.toBeNull());
    expect(pause).toHaveBeenCalled();
    expect(readPlayback(videoKey(message, CLIP.path))).toEqual({ time: 12.5, playing: true });

    const beside = pane()!.querySelector<HTMLVideoElement>("video")!;
    expect(beside.getAttribute("preload")).toBe("metadata");
    let seekedTo = 0;
    Object.defineProperty(beside, "duration", { value: 60, configurable: true });
    Object.defineProperty(beside, "currentTime", { get: () => seekedTo, set: (value: number) => { seekedTo = value; }, configurable: true });
    const play = vi.spyOn(beside, "play").mockResolvedValue(undefined);
    await act(async () => { beside.dispatchEvent(new Event("loadedmetadata")); });
    expect(seekedTo).toBe(12.5);
    expect(play).toHaveBeenCalled();
  });

  it("remembers at most a bounded number of clip positions", () => {
    for (let i = 0; i < 80; i++) rememberPlayback(`video:t:m:/clip-${i}.mp4`, { time: i, playing: false });
    expect(readPlayback("video:t:m:/clip-0.mp4")).toBeUndefined();
    expect(readPlayback("video:t:m:/clip-79.mp4")).toEqual({ time: 79, playing: false });
  });
});
