// @vitest-environment happy-dom
import { act, createElement, Fragment, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pencil } from "lucide-react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const fixture = vi.hoisted(() => ({
  state: { computerOpen: false, settingsOpen: false, inspectorOpen: false, activityOpen: false, notificationsOpen: false, activeView: "chat", groups: [], bots: [], forkPanel: null as null | object },
  wide: true,
  dispatch: (() => {}) as (action: { type: string; open?: boolean }) => void,
}));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => ({ state: fixture.state, dispatch: (action: { type: string }) => fixture.dispatch(action) }) }));
vi.mock("@/state/store-ref", () => ({ useOptionalStoreRef: () => ({ dispatch: (action: { type: string }) => fixture.dispatch(action), state: () => fixture.state }) }));

const { closeFilePreview, previewHoldsChatSide } = await import("@/lib/file-preview");
const { closeSidePanels } = await import("@/lib/page-open");
const { sidebarFoldsForPanel } = await import("@/lib/sidebar-fold");
const { openInbox, currentInboxPanel, closeInbox } = await import("@/state/inbox");
const { speaker } = await import("@/lib/tts");
const { AttachmentGallery, VideoAttachment } = await import("../AttachmentGallery");
const { MediaRow } = await import("../MediaCard");
const { ChatBusyContext } = await import("../MessageActions");
const { FilePreviewPanel } = await import("../FilePreviewPanel");
const { registerMediaSurface } = await import("./media-surface");
const { forgetPlayback, readPlayback, rememberPlayback } = await import("./media-item");
const { ensureVideo, forgetVideos, hostVideo, liveVideoCount, openingVideo, releaseVideo, requestPlay, useVideoEntry, videoEntry } = await import("./media-element");
const { clampZoom } = await import("./MediaViewer");
// The pane loads this lazily; loaded once here so the tests wait only on React.
await import("./MediaPaneContent");

const message = { threadId: "t1", messageId: "m1" };
const IMAGES = ["/workspace/harbour-dawn.png", "/workspace/harbour-noon.png"];
const THREE = [...IMAGES, "/workspace/harbour-dusk.png"];
const CLIP = { path: "/workspace/harbour-tour.mp4", name: "harbour-tour.mp4", private: true };
const MEDIA_URL = `/api/threads/t1/messages/m1/file?media=${"b".repeat(43)}`;
const mediaResponse = () => new Response(JSON.stringify({ url: MEDIA_URL, mime: "video/mp4" }), { headers: { "content-type": "application/json", "x-openmausbot-media": "1" } });
let host: HTMLDivElement, root: Root;

// Observers the tests drive by hand: what is on screen, and what changed size.
let intersections: Array<{ target: Element; callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void }> = [];
let resizes: Array<() => void> = [];
const mediaListeners = new Set<() => void>();
function setWide(wide: boolean) { fixture.wide = wide; for (const listener of mediaListeners) listener(); }
function setOnScreen(target: Element, on: boolean) {
  for (const watch of intersections) if (watch.target === target || watch.target.contains(target)) watch.callback([{ isIntersecting: on, target: watch.target }]);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return fixture.wide && query === "(min-width: 1280px)"; },
    addEventListener: (_: string, listener: () => void) => mediaListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => mediaListeners.delete(listener),
  }));
  vi.stubGlobal("fetch", vi.fn(async () => mediaResponse()));
  intersections = [];
  resizes = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void) {}
    observe(target: Element) { intersections.push({ target, callback: this.callback }); }
    disconnect() { intersections = intersections.filter((watch) => watch.callback !== this.callback); }
    unobserve() {}
  });
  vi.stubGlobal("ResizeObserver", class {
    private read: () => void;
    constructor(callback: () => void) { this.read = callback; }
    observe() { resizes.push(this.read); }
    disconnect() { resizes = resizes.filter((read) => read !== this.read); }
    unobserve() {}
  });
  fixture.wide = true;
  fixture.state = { ...fixture.state, forkPanel: null, computerOpen: false, notificationsOpen: false };
  fixture.dispatch = () => {};
  closeInbox();
  forgetPlayback();
  forgetVideos();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { closeFilePreview(true); root.unmount(); });
  host.remove();
  document.documentElement.removeAttribute("dir");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(props: Parameters<typeof AttachmentGallery>[0], threadId = "t1") {
  await act(async () => root.render(createElement(Fragment, null,
    createElement("main", { "data-look": "chat" }, createElement(AttachmentGallery, { message, ...props })),
    createElement(FilePreviewPanel, { threadId }),
  )));
}
async function loadThumbnails() {
  await act(async () => { for (const img of host.querySelectorAll("main img")) img.dispatchEvent(new Event("load")); });
}
async function openBeside(name = "harbour-dawn.png") {
  await act(async () => button(host, `Preview attached image ${name}`).click());
  await vi.waitFor(() => expect(stageIn(pane())).not.toBeNull());
}
const pane = () => host.querySelector<HTMLElement>("aside[data-file-preview]");
const fullDialog = () => document.body.querySelector<HTMLElement>("[role=dialog][aria-label$='in full view']:not([aria-hidden])");
const stageIn = (scope: ParentNode | null) => scope?.querySelector<HTMLElement>("[data-media-stage]") ?? null;
const button = (scope: ParentNode, label: string) => scope.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const key = (target: Element | null, name: string) => target!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 320)); });
/** A clip's play() as the browser answers it; the element's paused state follows. */
function stubPlay(answer: () => Promise<void> = async () => undefined) {
  return vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    const result = answer();
    result.then(() => { Object.defineProperty(this, "paused", { value: false, configurable: true }); this.dispatchEvent(new Event("play")); }, () => undefined);
    return result;
  });
}
function stubPause() {
  return vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { value: true, configurable: true });
    this.dispatchEvent(new Event("pause"));
  });
}
/** A second surface holding unsaved work (an editor's draft). */
function registerDraftSurface(options: { preferredWidth?: number; withBox?: boolean } = {}) {
  const Draft = ({ controller }: { controller: { setDirty: (dirty: boolean) => void } }) => {
    const [strokes, setStrokes] = useState(0);
    useEffect(() => controller.setDirty(strokes > 0));
    return createElement(Fragment, null,
      createElement("button", { type: "button", "data-testid": "editor", onClick: () => setStrokes(strokes + 1) }, `strokes ${strokes}`),
      options.withBox && createElement("textarea", { "data-testid": "note" }));
  };
  return registerMediaSurface({ id: "edit", label: "Edit", Icon: Pencil, Component: Draft as never, preferredWidth: options.preferredWidth });
}

describe("an image in the chat", () => {
  it("opens beside the chat on click, with the chat still there and no lightbox", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-dawn.png");
    expect(stageIn(pane())!.querySelector("img")!.getAttribute("src")).toBe("/api/attachments/harbour-dawn.png");
    expect(fullDialog()).toBeNull();
    expect(host.querySelector("main img")).not.toBeNull();
  });

  it("switches beside -> full -> beside with the same picture element, so nothing reloads", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    const picture = stageIn(pane())!.querySelector("img")!;
    await act(async () => button(pane()!, "Full view").click());
    expect(fullDialog()!.querySelector("img")).toBe(picture);
    expect(pane()!.textContent).toContain("Showing in full view");
    await act(async () => button(fullDialog()!, "Show beside the chat").click());
    expect(stageIn(pane())!.querySelector("img")).toBe(picture);
  });

  it("opens straight into full view from the corner button with no pane behind it; Escape just closes it", async () => {
    const dispatched = vi.fn();
    fixture.dispatch = dispatched;
    fixture.state = { ...fixture.state, computerOpen: true };
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Open harbour-noon.png in full view").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    expect(pane()).toBeNull();
    expect(fullDialog()!.querySelector("img")!.getAttribute("src")).toBe("/api/attachments/harbour-noon.png");
    expect(fullDialog()!.textContent).toContain("2 of 2");
    await act(async () => { key(fullDialog(), "Escape"); });
    await settle();
    // Closed: no pane docked, and the person's Computer panel was left alone.
    expect(fullDialog()).toBeNull();
    expect(pane()).toBeNull();
    expect(dispatched).not.toHaveBeenCalled();
  });

  it("closes a straight full view on a click in its empty margin too, without docking", async () => {
    const dispatched = vi.fn();
    fixture.dispatch = dispatched;
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Open harbour-noon.png in full view").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    // The dialog and its stage cover the whole window: the margin around the stage is what a person can click.
    await act(async () => { fullDialog()!.lastElementChild!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await settle();
    expect(fullDialog()).toBeNull();
    expect(pane()).toBeNull();
    expect(dispatched).not.toHaveBeenCalled();
  });

  it("leaves full view on Escape even when focus has left it, back to the pane it came from", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    await act(async () => button(pane()!, "Full view").click());
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => { key(document.body, "Escape"); });
    expect(fullDialog()).toBeNull();
    expect(pane()).not.toBeNull();
  });

  it("does not leave full view on Escape typed into a box inside it", async () => {
    const unregister = registerDraftSurface({ withBox: true });
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Full view").click());
      await act(async () => button(fullDialog()!, "Edit").click());
      const box = fullDialog()!.querySelector<HTMLTextAreaElement>("[data-testid=note]")!;
      box.focus();
      await act(async () => { key(box, "Escape"); });
      expect(fullDialog()).not.toBeNull();
    } finally { unregister(); }
  });

  it("steps through pictures with consecutive arrow keys, the keys staying on the stage (and mirrored right-to-left)", async () => {
    await render({ images: THREE });
    await loadThumbnails();
    await openBeside();
    expect(document.activeElement).toBe(stageIn(pane()));
    expect(pane()!.querySelectorAll("header")).toHaveLength(1);
    await act(async () => { key(document.activeElement, "ArrowRight"); });
    await act(async () => { key(document.activeElement, "ArrowRight"); });
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-dusk.png");
    expect(document.activeElement).toBe(stageIn(pane()));
    document.documentElement.setAttribute("dir", "rtl");
    pane()!.style.direction = "rtl";
    await act(async () => { key(document.activeElement, "ArrowLeft"); });
    await act(async () => { key(document.activeElement, "ArrowLeft"); });
    // Right-to-left, left is next: dusk -> dawn -> noon.
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-noon.png");
    await act(async () => { key(document.activeElement, "f"); });
    expect(fullDialog()).not.toBeNull();
  });

  it("docks a full view that never had a pane with the same tab: the picture it was on, its element and a draft carry over", async () => {
    const unregister = registerDraftSurface();
    try {
      await render({ images: THREE });
      await loadThumbnails();
      await act(async () => button(host, "Open harbour-dawn.png in full view").click());
      await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
      await act(async () => { key(stageIn(fullDialog()), "ArrowRight"); });
      const picture = stageIn(fullDialog())!.querySelector("img")!;
      await act(async () => button(fullDialog()!, "Edit").click());
      await act(async () => fullDialog()!.querySelector<HTMLElement>("[data-testid=editor]")!.click());
      await act(async () => button(fullDialog()!, "Show beside the chat").click());
      await vi.waitFor(() => expect(pane()).not.toBeNull());
      expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-noon.png");
      expect(pane()!.querySelector("[data-testid=editor]")!.textContent).toBe("strokes 1");
      await act(async () => button(pane()!, "View").click());
      expect(stageIn(pane())!.querySelector("img")).toBe(picture);
    } finally { unregister(); }
  });

  it("moves the stage beside the chat at once when leaving full view, the backdrop fading behind it, and back without a flash", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    await act(async () => button(pane()!, "Full view").click());
    const backdrop = fullDialog()!.parentElement!;
    await act(async () => button(fullDialog()!, "Show beside the chat").click());
    // Already beside while the empty backdrop fades.
    expect(stageIn(pane())).not.toBeNull();
    expect(backdrop.isConnected).toBe(true);
    await act(async () => button(pane()!, "Full view").click());
    // Mid-fade back into full view: the same backdrop, not a new one blinking in.
    expect(fullDialog()!.parentElement).toBe(backdrop);
    await settle();
    expect(fullDialog()!.parentElement).toBe(backdrop);
  });

  it("never lets a close still fading shut the file opened after it", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Open harbour-dawn.png in full view").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    await act(async () => button(fullDialog()!, "Close image preview").click());
    await openBeside("harbour-noon.png");
    await settle();
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-noon.png");
  });

  it("opens in full view on a window too narrow for the pane, with no dead Show beside button", async () => {
    fixture.wide = false;
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    expect(pane()).toBeNull();
    expect(fullDialog()!.querySelector("[aria-label='Show beside the chat']")).toBeNull();
    await act(async () => { key(document.body, "Escape"); });
    await settle();
    expect(fullDialog()).toBeNull();
    expect(pane()).toBeNull();
  });

  it("moves a pane beside the chat to full view when the window narrows below the fit, keeping the tab", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    const picture = stageIn(pane())!.querySelector("img")!;
    await act(async () => setWide(false));
    expect(pane()).toBeNull();
    expect(fullDialog()!.querySelector("img")).toBe(picture);
    expect(fullDialog()!.querySelector("[aria-label='Show beside the chat']")).toBeNull();
  });

  it("opens in full view while the side chat is open, and its cards offer no Beside that would not go beside", async () => {
    fixture.state = { ...fixture.state, forkPanel: { threadId: "fork" } };
    await render({ images: IMAGES, files: [CLIP] });
    await loadThumbnails();
    expect(host.querySelector("[aria-label='Open harbour-tour.mp4 beside the chat']")).toBeNull();
    await act(async () => button(host, "Preview attached image harbour-dawn.png").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    expect(pane()).toBeNull();
  });

  it("zooms with two fingers and steps on a sideways swipe", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    const stage = () => stageIn(pane())!;
    const touch = (type: string, pointerId: number, clientX: number, clientY: number) =>
      stage().dispatchEvent(new PointerEvent(type, { pointerId, clientX, clientY, pointerType: "touch", bubbles: true }));
    await act(async () => { touch("pointerdown", 1, 100, 100); touch("pointerdown", 2, 140, 100); });
    await act(async () => { touch("pointermove", 1, 60, 100); touch("pointermove", 2, 180, 100); });
    expect(stage().querySelector("img")!.style.transform).toContain("scale(3)");
    await act(async () => { touch("pointerup", 1, 60, 100); touch("pointerup", 2, 180, 100); });
    await act(async () => { key(stage(), "0"); });
    await act(async () => { touch("pointerdown", 3, 300, 100); touch("pointermove", 3, 180, 104); touch("pointerup", 3, 180, 104); });
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-noon.png");
  });

  it("leaves vertical scrolling to the page at fit and never counts a cancelled touch as a swipe", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    const stage = stageIn(pane())!;
    expect(stage.className).toContain("touch-pan-y");
    expect(stage.className).not.toContain("touch-none");
    const touch = (type: string, clientX: number) => stage.dispatchEvent(new PointerEvent(type, { pointerId: 5, clientX, clientY: 100, pointerType: "touch", bubbles: true }));
    await act(async () => { touch("pointerdown", 300); touch("pointermove", 120); touch("pointercancel", 120); });
    expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-dawn.png");
  });

  it("does not pan off a barely zoomed pinch when one finger lifts, and the zoom pill takes it back to fit", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    const stage = () => stageIn(pane())!;
    const touch = (type: string, pointerId: number, clientX: number) => stage().dispatchEvent(new PointerEvent(type, { pointerId, clientX, clientY: 100, pointerType: "touch", bubbles: true }));
    await act(async () => { touch("pointerdown", 1, 100); touch("pointerdown", 2, 200); });
    await act(async () => { touch("pointermove", 1, 98); touch("pointermove", 2, 202); });
    await act(async () => { touch("pointerup", 2, 202); });
    await act(async () => { touch("pointermove", 1, 40); });
    expect(stage().querySelector("img")!.style.transform).toBe("");
    await act(async () => { touch("pointerup", 1, 40); });
    await act(async () => { key(stage(), "z"); });
    const pill = stage().querySelector<HTMLElement>("button[aria-live]")!;
    expect(pill.textContent).toBe("250%");
    await act(async () => pill.click());
    expect(stage().querySelector("button[aria-live]")).toBeNull();
  });

  it("keeps a zoomed picture inside the stage when the stage resizes", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    const stage = stageIn(pane())!;
    const img = stage.querySelector("img")!;
    Object.defineProperties(img, { offsetWidth: { value: 400, configurable: true }, offsetHeight: { value: 300, configurable: true } });
    Object.defineProperties(stage, { clientWidth: { value: 400, configurable: true }, clientHeight: { value: 300, configurable: true } });
    await act(async () => { key(stage, "z"); });
    // Pan to the far corner, then the stage grows: the old offset would show empty space, so it is clamped again.
    await act(async () => {
      stage.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 9, clientX: 0, clientY: 0, pointerType: "pen", bubbles: true }));
      stage.dispatchEvent(new PointerEvent("pointermove", { pointerId: 9, clientX: -5000, clientY: -5000, pointerType: "pen", bubbles: true }));
      stage.dispatchEvent(new PointerEvent("pointerup", { pointerId: 9, clientX: -5000, clientY: -5000, pointerType: "pen", bubbles: true }));
    });
    expect(img.style.transform).toBe("translate(-600px, -450px) scale(2.5)");
    Object.defineProperties(stage, { clientWidth: { value: 800, configurable: true }, clientHeight: { value: 600, configurable: true } });
    await act(async () => { for (const read of resizes) read(); });
    expect(img.style.transform).toBe("translate(-200px, -150px) scale(2.5)");
  });

  it("takes Full view on a picture already open beside the chat, keeping its pane behind it", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    await act(async () => button(host, "Open harbour-dawn.png in full view").click());
    expect(fullDialog()).not.toBeNull();
    expect(pane()).not.toBeNull();
    await act(async () => { key(document.body, "Escape"); });
    expect(fullDialog()).toBeNull();
    expect(stageIn(pane())).not.toBeNull();
  });

  it("shows readable errors on the full view's black", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Open harbour-dawn.png in full view").click());
    await vi.waitFor(() => expect(stageIn(fullDialog())?.querySelector("img")).toBeTruthy());
    await act(async () => { stageIn(fullDialog())!.querySelector("img")!.dispatchEvent(new Event("error")); });
    const alert = stageIn(fullDialog())!.querySelector("[role=alert]")!;
    expect(alert.className).toContain("text-white");
  });

  it("opens the original of an uploaded picture or clip in a new tab wherever it has its own address", async () => {
    stubPlay();
    await render({ images: IMAGES, files: [CLIP] });
    await loadThumbnails();
    await openBeside();
    expect(button(pane()!, "Open harbour-dawn.png in a new tab")?.getAttribute("href") ?? pane()!.querySelector("a[target=_blank]")?.getAttribute("href")).toBe("/api/attachments/harbour-dawn.png");
    await act(async () => button(host, "Open harbour-tour.mp4 and play it").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")?.getAttribute("src")).toBe(MEDIA_URL));
    expect(pane()!.querySelector("a[target=_blank]")!.getAttribute("href")).toBe(MEDIA_URL);
  });

  it("folds copy, open and download into one menu on a narrow pane, so the title keeps its room", async () => {
    await render({ images: [IMAGES[0]] });
    await loadThumbnails();
    await openBeside();
    const header = pane()!.querySelector("header")!;
    expect(header.querySelector("[aria-haspopup=menu]")).toBeNull();
    // The pane's default width keeps every action in the row.
    Object.defineProperty(header, "clientWidth", { value: 400, configurable: true });
    await act(async () => { for (const read of resizes) read(); });
    expect(header.querySelector("[aria-haspopup=menu]")).toBeNull();
    Object.defineProperty(header, "clientWidth", { value: 360, configurable: true });
    await act(async () => { for (const read of resizes) read(); });
    expect(header.querySelector("a[target=_blank]")).toBeNull();
    const more = header.querySelector<HTMLElement>("[aria-haspopup=menu]")!;
    await act(async () => more.click());
    expect(header.querySelector("[role=menu] a[target=_blank]")).not.toBeNull();
  });
});

describe("unsaved work in the media tab", () => {
  it("lets another surface (a future editor) take the stage without anything else changing", async () => {
    const unregister = registerDraftSurface();
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Edit").click());
      const editor = () => pane()!.querySelector<HTMLElement>("[data-testid=editor]")!;
      await act(async () => editor().click());
      expect(editor().textContent).toBe("strokes 1");
      expect(stageIn(pane())!.closest(".hidden")).not.toBeNull();
      await act(async () => button(pane()!, "View").click());
      expect(stageIn(pane())!.closest(".hidden")).toBeNull();
      await act(async () => button(pane()!, "Edit").click());
      expect(editor().textContent).toBe("strokes 1");
    } finally { unregister(); }
  });

  it("asks in the tab, never with a browser prompt, before a draft is lost to a close, a replacement or a move to another conversation", async () => {
    const prompt = vi.fn(() => true);
    vi.stubGlobal("confirm", prompt);
    const unregister = registerDraftSurface();
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Edit").click());
      await act(async () => pane()!.querySelector<HTMLElement>("[data-testid=editor]")!.click());
      const asked = () => pane()?.querySelector("[role=alertdialog]") ?? null;

      // Replacing it with another picture.
      await act(async () => button(host, "Preview attached image harbour-noon.png").click());
      expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-dawn.png");
      expect(asked()).not.toBeNull();
      await act(async () => (asked()!.querySelector("button") as HTMLElement).click());
      expect(asked()).toBeNull();

      // The chat moving to another conversation.
      await render({ images: IMAGES }, "t2");
      expect(pane()).not.toBeNull();
      expect(asked()).not.toBeNull();
      await act(async () => (asked()!.querySelector("button") as HTMLElement).click());

      // Closing it.
      await act(async () => button(pane()!, "Close preview").click());
      expect(pane()).not.toBeNull();
      await act(async () => [...asked()!.querySelectorAll("button")].find((node) => node.textContent === "Discard changes")!.click());
      expect(pane()).toBeNull();
      expect(prompt).not.toHaveBeenCalled();
    } finally { unregister(); }
  });

  it("goes to full view instead of losing a draft when another panel takes the side", async () => {
    const unregister = registerDraftSurface();
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Edit").click());
      await act(async () => pane()!.querySelector<HTMLElement>("[data-testid=editor]")!.click());
      fixture.state = { ...fixture.state, forkPanel: { threadId: "fork" } };
      await render({ images: IMAGES });
      expect(pane()).toBeNull();
      expect(fullDialog()!.querySelector("[data-testid=editor]")!.textContent).toBe("strokes 1");
    } finally { unregister(); }
  });

  it("widens the pane once for a surface that wants room, and lets the person drag it narrower again", async () => {
    const unregister = registerDraftSurface({ preferredWidth: 620 });
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Edit").click());
      expect(pane()!.style.width).toBe("620px");
      const edge = pane()!.querySelector<HTMLElement>("[role=separator]")!;
      await act(async () => { key(edge, "ArrowRight"); });
      expect(parseInt(pane()!.style.width)).toBeLessThan(620);
    } finally { unregister(); }
  });
});

describe("one side panel at a time", () => {
  it("closes the pane when the inbox or the notifications take the side", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    await act(async () => openInbox());
    expect(pane()).toBeNull();
    await act(async () => closeInbox());

    await openBeside();
    fixture.state = { ...fixture.state, notificationsOpen: true };
    await render({ images: IMAGES });
    expect(pane()).toBeNull();
  });

  it("closes the inbox and the notifications when a preview takes the side (the one rule every preview shares)", () => {
    openInbox();
    const dispatched: Array<{ type: string; open?: boolean }> = [];
    closeSidePanels((action) => dispatched.push(action));
    expect(currentInboxPanel().open).toBe(false);
    expect(dispatched).toContainEqual({ type: "toggleNotifications", open: false });
    expect(dispatched).toContainEqual({ type: "toggleComputer", open: false });
  });

  it("folds the sidebar for a pane beside the chat on a narrow window, as it does for Computer", () => {
    const docked = { kind: "image", path: "/a.png", name: "a.png", message, opener: null, docked: true } as const;
    const panels = (wide: boolean) => ({ simple: false, remoteClient: false, bot: false, room: false, inbox: false, inboxWide: false, notifications: false, wide });
    expect(sidebarFoldsForPanel(panels(previewHoldsChatSide("chat", null, docked)), { wide: false, narrow: false })).toBe(true);
    expect(previewHoldsChatSide("chat", null, { ...docked, docked: false })).toBe(false);
    expect(previewHoldsChatSide("chat", { url: "x" }, null)).toBe(true);
  });

  it("slides the pane in from the chat's side, mirrored right-to-left", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    expect(pane()!.className).toContain("md:animate-panel-beside-in");
    expect(pane()!.className).toContain("rtl:[--side-panel-toward:-1]");
    expect(pane()!.querySelector("[aria-label='Next image'] svg")!.getAttribute("class")).toContain("rtl:rotate-180");
    expect(pane()!.querySelector("[aria-label='Previous image'] svg")!.getAttribute("class")).toContain("rtl:rotate-180");
  });

  it("keeps a clip card's corner buttons on the reading side (start and end, not left and right)", async () => {
    await render({ files: [CLIP] });
    const corner = button(host, "Open harbour-tour.mp4 in full view").parentElement!;
    expect(corner.className).toContain("end-2");
    expect(corner.className).not.toMatch(/(right|left)-2/);
  });
});

describe("a clip in the chat", () => {
  it("moves the very same <video> from the card to the pane and back: no reload, no pause, no second download", async () => {
    stubPlay();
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

  it("plays on the first click into a pane that mounts after the clip is in", async () => {
    const play = stubPlay();
    const entry = ensureVideo("video:t:m:/first.mp4", CLIP, message, async () => "/first.mp4");
    await vi.waitFor(() => expect(entry.video.getAttribute("src")).toBe("/first.mp4"));
    requestPlay(entry.key);
    expect(play).not.toHaveBeenCalled();
    // The pane's stage is placed in the same task it registers, still detached at registration.
    const stage = document.createElement("div");
    hostVideo(entry.key, stage);
    document.body.append(stage);
    await act(async () => { await Promise.resolve(); });
    expect(play).toHaveBeenCalledTimes(1);
    stage.remove();
  });

  it("shows a Play button when the browser refuses to start the clip, never swallowing the refusal", async () => {
    stubPlay(async () => { throw new DOMException("Needs a gesture", "NotAllowedError"); });
    await render({ files: [CLIP] });
    await act(async () => button(host, "Open harbour-tour.mp4 and play it").click());
    await vi.waitFor(() => expect(pane()?.querySelector("[aria-label='Play harbour-tour.mp4']")).not.toBeNull());
  });

  it("retries a failed clip in place: the pane's slot stays, and Retry fetches again and shows it", async () => {
    stubPlay();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: "Busy" }), { status: 503, headers: { "content-type": "application/json" } }));
    await render({ files: [CLIP] });
    await act(async () => button(host, "Open harbour-tour.mp4 and play it").click());
    await vi.waitFor(() => expect(pane()?.querySelector("[role=alert]")).not.toBeNull());
    await act(async () => [...pane()!.querySelectorAll("button")].find((node) => node.textContent?.includes("Retry"))!.click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")?.getAttribute("src")).toBe(MEDIA_URL));
    expect(pane()!.querySelector("[role=alert]")).toBeNull();
  });

  it("plays here after Beside: the card takes the clip, and the pane shows where it went with a way back", async () => {
    stubPlay();
    await render({ files: [CLIP] });
    await act(async () => button(host, "Play harbour-tour.mp4 here in the chat").click());
    await vi.waitFor(() => expect(host.querySelector("main video")).not.toBeNull());
    const clip = host.querySelector("main video")!;
    await act(async () => button(host, "Open harbour-tour.mp4 beside the chat").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")).toBe(clip));
    await act(async () => button(host, "Play harbour-tour.mp4 here in the chat").click());
    expect(host.querySelector("main video")).toBe(clip);
    expect(pane()!.textContent).toContain("Playing in the chat");
    await act(async () => [...pane()!.querySelectorAll("button")].find((node) => node.textContent?.includes("Show here"))!.click());
    expect(pane()!.querySelector("video")).toBe(clip);
  });

  it("lets one thing make sound at a time: clips, voice notes and read-aloud share one owner, live screens are left alone", async () => {
    stubPause();
    const a = ensureVideo("video:t:m:/a.mp4", CLIP, message, async () => "/a.mp4");
    const b = ensureVideo("video:t:m:/b.mp4", CLIP, message, async () => "/b.mp4");
    const screen = document.createElement("video");
    document.body.append(screen);
    // The Computer screen preview: a live stream, playing.
    const screenPause = vi.fn();
    screen.pause = screenPause;
    Object.defineProperty(screen, "paused", { value: false, configurable: true });
    const start = (video: HTMLVideoElement) => { Object.defineProperty(video, "paused", { value: false, configurable: true }); video.dispatchEvent(new Event("play")); };
    start(a.video);
    start(b.video);
    expect(a.video.paused).toBe(true);
    expect(screenPause).not.toHaveBeenCalled();
    // A voice note (or read-aloud) takes the voice: the clip stops.
    speaker.claimExternalVoice(() => undefined)();
    expect(b.video.paused).toBe(true);
    screen.remove();
  });

  it("releases a clip a quick second open replaced before any place showed it", async () => {
    openingVideo("video:t:m:/a.mp4");
    ensureVideo("video:t:m:/a.mp4", CLIP, message, async () => new Blob(["a"], { type: "video/mp4" }));
    await vi.waitFor(() => expect(videoEntry("video:t:m:/a.mp4")?.source).toMatch(/^blob:/));
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    openingVideo("video:t:m:/b.mp4");
    expect(videoEntry("video:t:m:/a.mp4")).toBeUndefined();
    expect(revoke).toHaveBeenCalled();
  });

  it("lets an off-screen clip go only once it is idle, remembering that it is off screen", async () => {
    stubPlay();
    stubPause();
    await render({ files: [CLIP] });
    await act(async () => button(host, "Play harbour-tour.mp4 here in the chat").click());
    await vi.waitFor(() => expect(host.querySelector("main video")).not.toBeNull());
    const k = "video:t1:m1:/workspace/harbour-tour.mp4";
    await vi.waitFor(() => expect(videoEntry(k)?.playing).toBe(true));
    await act(async () => setOnScreen(host.querySelector("main video")!, false));
    // Still playing: kept.
    expect(videoEntry(k)).toBeDefined();
    await act(async () => { videoEntry(k)!.video.pause(); });
    // Paused after it scrolled away: let go.
    await vi.waitFor(() => expect(videoEntry(k)).toBeUndefined());
  });

  it("keeps a requested play when the card scrolls off before the clip is in", async () => {
    await render({ files: [CLIP] });
    let resolve!: (link: string) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => { resolve = () => done(mediaResponse()); }));
    await act(async () => button(host, "Play harbour-tour.mp4 here in the chat").click());
    const k = "video:t1:m1:/workspace/harbour-tour.mp4";
    await act(async () => setOnScreen(host.querySelector("main [class*=aspect]")!, false));
    expect(videoEntry(k)?.playWhenReady).toBe(true);
    resolve(MEDIA_URL);
  });

  it("carries on from where a released clip was when it comes back", async () => {
    const k = "video:t:m:/again.mp4";
    const first = ensureVideo(k, CLIP, message, async () => "/again.mp4");
    await vi.waitFor(() => expect(first.video.getAttribute("src")).toBe("/again.mp4"));
    Object.defineProperty(first.video, "currentTime", { value: 12, configurable: true, writable: true });
    releaseVideo(k);
    const again = ensureVideo(k, CLIP, message, async () => "/again.mp4");
    await vi.waitFor(() => expect(again.video.getAttribute("src")).toBe("/again.mp4"));
    let seekedTo = -1;
    Object.defineProperty(again.video, "currentTime", { get: () => 0, set: (value: number) => { seekedTo = value; }, configurable: true });
    Object.defineProperty(again.video, "duration", { value: 60, configurable: true });
    again.video.dispatchEvent(new Event("loadedmetadata"));
    expect(seekedTo).toBe(12);
  });

  it("wakes only the cards showing the clip that changed", async () => {
    const renders = { a: 0, b: 0 };
    const Probe = ({ id }: { id: "a" | "b" }) => { useVideoEntry(`video:t:m:/${id}.mp4`); renders[id]++; return null; };
    await act(async () => root.render(createElement(Fragment, null, createElement(Probe, { id: "a" }), createElement(Probe, { id: "b" }))));
    const before = { ...renders };
    await act(async () => { ensureVideo("video:t:m:/a.mp4", CLIP, message, async () => "/a.mp4"); });
    expect(renders.a).toBeGreaterThan(before.a);
    expect(renders.b).toBe(before.b);
  });

  it("leaves a still of the frame, not a black box, in a clip's pane as it slides out", async () => {
    stubPlay();
    await render({ files: [CLIP] });
    await act(async () => button(host, "Open harbour-tour.mp4 and play it").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")?.getAttribute("src")).toBe(MEDIA_URL));
    const clip = pane()!.querySelector("video")!;
    Object.defineProperties(clip, { readyState: { value: 4, configurable: true }, videoWidth: { value: 640, configurable: true }, videoHeight: { value: 360, configurable: true } });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage() {} } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,STILL");
    const leaving = pane()!;
    await act(async () => { closeFilePreview(); });
    expect(leaving.querySelector("img[src='data:image/jpeg;base64,STILL']")).not.toBeNull();
  });

  it("gives back a clip's decoder and blob when no place shows it any more, keeping where it was", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const k = "video:t:m:/c.mp4";
    ensureVideo(k, CLIP, message, async () => new Blob(["x"], { type: "video/mp4" }));
    await vi.waitFor(() => expect(videoEntry(k)?.source).toMatch(/^blob:/));
    const card = document.createElement("div");
    document.body.append(card);
    const unhost = hostVideo(k, card);
    expect(liveVideoCount()).toBe(1);
    Object.defineProperty(videoEntry(k)!.video, "currentTime", { value: 7, configurable: true });
    unhost();
    await Promise.resolve();
    expect(liveVideoCount()).toBe(0);
    expect(revoke).toHaveBeenCalled();
    expect(readPlayback(k)).toEqual({ time: 7, playing: false });
    card.remove();
  });

  it("shows a made clip's own first frame before any click, in the element that then plays in the pane", async () => {
    stubPlay();
    await act(async () => root.render(createElement(Fragment, null,
      createElement("main", { "data-look": "chat" }, createElement("div", { style: { position: "relative" } }, createElement(VideoAttachment, { file: CLIP, message, firstFrame: MEDIA_URL, bare: true }))),
      createElement(FilePreviewPanel, { threadId: "t1" }),
    )));
    await act(async () => { for (const watch of intersections.slice()) watch.callback([{ isIntersecting: true, target: watch.target }]); });
    await vi.waitFor(() => expect(host.querySelector("main video")?.getAttribute("src")).toBe(`${MEDIA_URL}#t=0.1`));
    const clip = host.querySelector("main video");
    const fetches = vi.mocked(fetch).mock.calls.length;
    await act(async () => button(host, "Open harbour-tour.mp4 and play it").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")).toBe(clip));
    expect(vi.mocked(fetch).mock.calls.length).toBe(fetches);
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

describe("media a bot made", () => {
  const picture = (name: string) => ({ kind: "image" as const, path: `/store/${name}.png`, mime: "image/png" });
  const done = { tool: "generate_image", prompt: "A quiet harbour at sunrise", aspect: "16:9", status: "done", model: "gpt-image-2", width: 1536, height: 1024 } as const;
  async function drawRows(rows: Array<{ id: string; kind: string; at: number; media: object; attachments?: object[] }>) {
    const { workingFileStrips } = await import("@/lib/media-card");
    const strips = workingFileStrips(rows as never);
    await act(async () => root.render(createElement(Fragment, null,
      createElement("main", { "data-look": "chat" }, createElement(ChatBusyContext, { value: false }, rows.map((row) => createElement(MediaRow, { key: row.id, message: row as never, strips: strips as never, threadId: "t1" })))),
      createElement(FilePreviewPanel, { threadId: "t1" }),
    )));
    await act(async () => { for (const img of host.querySelectorAll("main img")) img.dispatchEvent(new Event("load")); });
  }

  it("opens a made image beside the chat, not in the old lightbox", async () => {
    await drawRows([{ id: "a", kind: "text", at: 0, media: done, attachments: [picture("harbour")] }]);
    await act(async () => host.querySelector<HTMLElement>("main [data-look=media-card] [role=button], main [data-look=media-card] button")!.click());
    await vi.waitFor(() => expect(stageIn(pane())?.querySelector("img")?.getAttribute("src")).toBe("/api/attachments/harbour.png"));
    expect(document.querySelector("[role=dialog]:not([aria-label$='in full view'])")).toBeNull();
  });

  it("opens a working file beside the chat, stepping through the strip's pictures", async () => {
    const frame = (n: number) => ({ id: `f${n}`, kind: "text", at: 0, media: { ...done, savedAs: `board/${n}.png`, attachments: [picture(`frame-${n}`)] } });
    await drawRows([frame(1), frame(2)]);
    await act(async () => host.querySelector<HTMLElement>("main [data-look=media-strip] li [role=button], main [data-look=media-strip] li button")!.click());
    await vi.waitFor(() => expect(stageIn(pane())).not.toBeNull());
    expect(pane()!.querySelector("h2")!.textContent).toBe("board/1.png");
    await act(async () => { key(document.activeElement, "ArrowRight"); });
    expect(pane()!.querySelector("h2")!.textContent).toBe("board/2.png");
  });

  it("plays a made clip from the chat's one shared element", async () => {
    stubPlay();
    const clip = { ...done, tool: "generate_video", seconds: 4 };
    const link = `/api/threads/t1/messages/c/file?media=${"c".repeat(43)}`;
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ url: link, mime: "video/mp4" }), { headers: { "content-type": "application/json", "x-openmausbot-media": "1" } }));
    await drawRows([{ id: "c", kind: "text", at: 0, media: clip, attachments: [{ kind: "video", path: "/store/clip.mp4", mime: "video/mp4", name: "clip.mp4" }] }]);
    await vi.waitFor(() => expect(host.querySelector("main [aria-label^='Open'][aria-label$='and play it']")).not.toBeNull());
    await act(async () => { for (const watch of intersections.slice()) watch.callback([{ isIntersecting: true, target: watch.target }]); });
    await vi.waitFor(() => expect(host.querySelector("main video")?.getAttribute("data-media-video")).toBe("video:t1:c:/store/clip.mp4"));
    expect(host.querySelector("main video")!.getAttribute("src")).toBe(`${link}#t=0.1`);
  });
});

describe("the media tab's words", () => {
  it("are in every language pack, placeholders kept", () => {
    const dir = join(process.cwd(), "src/locales");
    const en = JSON.parse(readFileSync(join(dir, "en.json"), "utf8")) as Record<string, string>;
    const keys = ["view", "fullView", "fullViewAria", "showBeside", "openBesideAria", "inFullView", "fullAria", "stageImage", "inViewer", "openVideo", "openVideoAria",
      "playHere", "playHereAria", "discardEdits", "playingInChat", "showHere", "playAria", "discard", "keepEditing", "moreAria", "zoomReset", "loadFailed"].map((name) => `media.${name}`);
    const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join();
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".json") && name !== "source-hashes.json")) {
      const pack = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, string>;
      for (const name of keys) {
        expect(pack[name], `${file} ${name}`).toBeTypeOf("string");
        expect(holes(pack[name]), `${file} ${name}`).toBe(holes(en[name]));
        if (file !== "en.json" && !/^(media\.(view|fullView))$/.test(name)) expect(pack[name] === en[name] && /[a-z]{4}/i.test(en[name]) && !/\{/.test(en[name]), `${file} ${name} untranslated`).toBe(false);
      }
    }
  });
});

describe("round 4", () => {
  const CLIP_KEY = "video:t1:m1:/workspace/harbour-tour.mp4";
  const asked = () => document.body.querySelector("[role=alertdialog]");
  /** Every time a clip's <video> is put into a node that is not on the page: a real browser pauses it there. */
  function watchDetachedMoves() {
    const moves: string[] = [];
    const append = Node.prototype.appendChild;
    vi.spyOn(Node.prototype, "appendChild").mockImplementation(function (this: Node, child: Node) {
      if (child instanceof HTMLVideoElement && child.dataset.mediaVideo && !this.isConnected) moves.push((this as Element).className ?? "node");
      return append.call(this, child) as never;
    });
    return moves;
  }

  it("never takes a clip out of the page on its way into the pane, on a first click, from a card playing it, or docking a full view", async () => {
    const play = stubPlay();
    const connectedAtPlay: boolean[] = [];
    play.mockImplementation(function (this: HTMLMediaElement) { connectedAtPlay.push(this.isConnected); return Promise.resolve(); });
    const moves = watchDetachedMoves();
    await render({ files: [CLIP] });
    // A first click on a fresh card: its link comes in, then the pane opens playing.
    await act(async () => button(host, "Open harbour-tour.mp4 and play it").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")?.getAttribute("src")).toBe(MEDIA_URL));
    expect(connectedAtPlay.length).toBeGreaterThan(0);
    expect(connectedAtPlay.every(Boolean)).toBe(true);
    await act(async () => { closeFilePreview(); });
    // A card playing it, then Beside.
    await act(async () => button(host, "Play harbour-tour.mp4 here in the chat").click());
    await vi.waitFor(() => expect(host.querySelector("main video")).not.toBeNull());
    await act(async () => button(host, "Open harbour-tour.mp4 beside the chat").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")).not.toBeNull());
    await act(async () => { closeFilePreview(); });
    // A full view with no pane, then Show beside.
    await act(async () => button(host, "Open harbour-tour.mp4 in full view").click());
    await vi.waitFor(() => expect(fullDialog()?.querySelector("video")).not.toBeNull());
    await act(async () => button(fullDialog()!, "Show beside the chat").click());
    await vi.waitFor(() => expect(pane()?.querySelector("video")).not.toBeNull());
    expect(moves).toEqual([]);
  });

  it("closes full view on a click on the empty stage, never on the picture, after a drag, or while zoomed", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    const open = async () => {
      await act(async () => button(host, "Open harbour-noon.png in full view").click());
      await vi.waitFor(() => expect(stageIn(fullDialog())).not.toBeNull());
    };
    const click = (target: Element) => act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await open();
    await click(stageIn(fullDialog())!.querySelector("img")!);
    await settle();
    expect(fullDialog()).not.toBeNull();
    // In a browser the stage holds the pointer for a drag, so a press on the picture ends as a click on the stage.
    await act(async () => { stageIn(fullDialog())!.querySelector("img")!.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, bubbles: true })); });
    await click(stageIn(fullDialog())!);
    await settle();
    expect(fullDialog()).not.toBeNull();
    await act(async () => { key(stageIn(fullDialog()), "z"); });
    await click(stageIn(fullDialog())!);
    await settle();
    expect(fullDialog()).not.toBeNull();
    await act(async () => { key(stageIn(fullDialog()), "0"); });
    const stage = stageIn(fullDialog())!;
    const pen = (type: string, x: number) => stage.dispatchEvent(new PointerEvent(type, { pointerId: 4, clientX: x, clientY: 10, pointerType: "touch", bubbles: true }));
    await act(async () => { pen("pointerdown", 200); pen("pointermove", 150); pen("pointerup", 150); });
    await click(stage);
    await settle();
    expect(fullDialog()).not.toBeNull();
    await click(stageIn(fullDialog())!);
    await settle();
    expect(fullDialog()).toBeNull();
  });

  it("offers Retry on a card that was playing the clip itself when its link fails, and plays on Retry", async () => {
    const play = stubPlay();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: "Busy" }), { status: 503, headers: { "content-type": "application/json" } }));
    await render({ files: [CLIP] });
    await act(async () => button(host, "Play harbour-tour.mp4 here in the chat").click());
    await vi.waitFor(() => expect(host.querySelector("main [role=alert]")).not.toBeNull());
    expect(videoEntry(CLIP_KEY)?.playWhenReady).toBeFalsy();
    const retry = [...host.querySelectorAll<HTMLElement>("main button")].find((node) => node.getAttribute("aria-label") === "Retry");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    await vi.waitFor(() => expect(play).toHaveBeenCalled());
  });

  it("lets a failed card scroll away and go", async () => {
    stubPlay();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: "Busy" }), { status: 503, headers: { "content-type": "application/json" } }));
    await render({ files: [CLIP] });
    await act(async () => button(host, "Play harbour-tour.mp4 here in the chat").click());
    await vi.waitFor(() => expect(host.querySelector("main [role=alert]")).not.toBeNull());
    await act(async () => setOnScreen(host.querySelector("main [class*=aspect]")!, false));
    await vi.waitFor(() => expect(videoEntry(CLIP_KEY)).toBeUndefined());
  });

  it("releases a clip still opening when an image or a close takes its preview before any place showed it", async () => {
    const { openFilePreview } = await import("@/lib/file-preview");
    const clip = (key: string) => ({ kind: "video" as const, path: key, name: "c.mp4", message, opener: null, media: { kind: "video", file: { ...CLIP, path: key }, message } as never, full: true, docked: false });
    const k = "video:t1:m1:/c.mp4";
    openingVideo(k);
    ensureVideo(k, { ...CLIP, path: "/c.mp4" }, message, async () => "/c.mp4");
    openFilePreview(clip("/c.mp4"));
    openFilePreview({ kind: "image", path: "/a.png", name: "a.png", message, opener: null, media: { kind: "image", image: { src: "/a.png", name: "a.png" } } as never, full: true, docked: false });
    expect(videoEntry(k)).toBeUndefined();
    openingVideo(k);
    ensureVideo(k, { ...CLIP, path: "/c.mp4" }, message, async () => "/c.mp4");
    openFilePreview(clip("/c.mp4"));
    closeFilePreview();
    expect(videoEntry(k)).toBeUndefined();
  });

  it("keeps a draft through a trip to another view and back", async () => {
    const unregister = registerDraftSurface();
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Edit").click());
      await act(async () => pane()!.querySelector<HTMLElement>("[data-testid=editor]")!.click());
      fixture.state = { ...fixture.state, activeView: "routines" };
      await render({ images: IMAGES });
      expect(pane()).toBeNull();
      expect(fullDialog()).toBeNull();
      fixture.state = { ...fixture.state, activeView: "chat" };
      await render({ images: IMAGES });
      expect(pane()!.querySelector("[data-testid=editor]")!.textContent).toBe("strokes 1");
    } finally { fixture.state = { ...fixture.state, activeView: "chat" }; unregister(); }
  });

  it("asks before stepping to another picture with a draft", async () => {
    const unregister = registerDraftSurface();
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Edit").click());
      await act(async () => pane()!.querySelector<HTMLElement>("[data-testid=editor]")!.click());
      await act(async () => button(pane()!, "Next image").click());
      expect(pane()!.querySelector("h2")!.textContent).toBe("harbour-dawn.png");
      expect(asked()).not.toBeNull();
    } finally { unregister(); }
  });

  it("keeps a move to another conversation the person refused filed under its own conversation", async () => {
    const unregister = registerDraftSurface();
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Edit").click());
      await act(async () => pane()!.querySelector<HTMLElement>("[data-testid=editor]")!.click());
      await render({ images: IMAGES }, "t2");
      await act(async () => [...asked()!.querySelectorAll<HTMLElement>("button")].find((node) => node.textContent === "Keep editing")!.click());
      await render({ images: IMAGES }, "t1");
      expect(asked()).toBeNull();
      expect(pane()).not.toBeNull();
    } finally { unregister(); }
  });

  it("asks before closing the other side panels when a draft would go", async () => {
    const dispatched = vi.fn();
    const unregister = registerDraftSurface();
    try {
      await render({ images: IMAGES });
      await loadThumbnails();
      await openBeside();
      await act(async () => button(pane()!, "Edit").click());
      await act(async () => pane()!.querySelector<HTMLElement>("[data-testid=editor]")!.click());
      fixture.dispatch = dispatched;
      await act(async () => button(host, "Preview attached image harbour-noon.png").click());
      expect(asked()).not.toBeNull();
      expect(dispatched).not.toHaveBeenCalled();
    } finally { unregister(); }
  });

  it("keeps a released clip's place and lets go of the speaker at once, whatever the browser's late pause says", async () => {
    const k = "video:t:m:/late.mp4";
    const entry = ensureVideo(k, CLIP, message, async () => "/late.mp4");
    await vi.waitFor(() => expect(entry.video.getAttribute("src")).toBe("/late.mp4"));
    const released = vi.fn();
    const claim = speaker.claimExternalVoice.bind(speaker);
    vi.spyOn(speaker, "claimExternalVoice").mockImplementation((pause) => { const release = claim(pause); return () => { released(); release(); }; });
    let time = 9;
    Object.defineProperty(entry.video, "currentTime", { get: () => time, set: (value: number) => { time = value; }, configurable: true });
    Object.defineProperty(entry.video, "paused", { value: false, configurable: true });
    entry.video.dispatchEvent(new Event("play"));
    // The browser's own pause after the release comes later, after load() reset the time.
    entry.video.pause = () => { queueMicrotask(() => entry.video.dispatchEvent(new Event("pause"))); };
    entry.video.load = () => { time = 0; };
    releaseVideo(k);
    expect(released).toHaveBeenCalledTimes(1);
    await Promise.resolve(); await Promise.resolve();
    expect(readPlayback(k)?.time).toBe(9);
  });

  it("leaves full view on Escape after the window narrows under a pane in full view", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await openBeside();
    await act(async () => button(pane()!, "Full view").click());
    await act(async () => setWide(false));
    await act(async () => { key(document.body, "Escape"); });
    await settle();
    expect(fullDialog()).toBeNull();
  });

  it("gives the keys to the stage, not the chat, when a straight full view docks", async () => {
    await render({ images: IMAGES });
    await loadThumbnails();
    await act(async () => button(host, "Open harbour-dawn.png in full view").click());
    await vi.waitFor(() => expect(fullDialog()).not.toBeNull());
    await act(async () => button(fullDialog()!, "Show beside the chat").click());
    await settle();
    expect(pane()!.contains(document.activeElement)).toBe(true);
  });
});
