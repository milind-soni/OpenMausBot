// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addStrokePoint, startStroke, strokePath } from "@/lib/annotation-stroke";
import { addBrowserPick, attachedNames, browserPicksFor, pictureStillPicked, removeBrowserPick, takeAllPointed, takeBrowserPicks } from "@/lib/browser-picks";
import { addFileComment, addPointedChip, fileCommentsFor, takePointedChips } from "@/lib/pointed-chips";
import type { FileComment } from "../../../shared/file-comment";
import { useDraftFileOffers } from "@/lib/drafts";
import { POINT_LIMITS } from "../../../shared/app-frame/point";
import { BROWSER_PICK_LIMITS, type BrowserPick, type PagePick } from "../../../shared/browser-pick";
import { PointedChips } from "../app/PointedChips";
import { AnnotateLayer, cropFrame, fractionOf, PICTURE_MAX, type AskPage } from "./AnnotateLayer";
import { givePick, pickPictures, pictureName, useAnnotationTarget, type GivePickOutcome } from "./annotation-target";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const mount = () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  return host;
};

const PAGE = { url: "https://example.com/login", title: "Sign in" };
const layerProps = (overrides: Partial<Parameters<typeof AnnotateLayer>[0]> = {}) => ({
  frame: () => null, viewport: () => ({ width: 1280, height: 800 }), ask: null, page: PAGE, onPick: async (): Promise<GivePickOutcome> => "given", onClose: () => undefined, ...overrides,
});

const AREA: BrowserPick = { kind: "browser", what: "area", pageUrl: PAGE.url, title: "", viewport: { width: 1280, height: 800 }, rect: { x: 0, y: 0, width: 10, height: 10 } };
const FILE_COMMENT: FileComment = { kind: "file", threadId: "", path: "/w/notes.md", quote: "installer is slow", note: "Which laptops?", before: "", after: "", anchor: { kind: "lines", startLine: 3, endLine: 3, start: 10, end: 27 } };

describe("annotation strokes", () => {
  it("smooths through the middle of each pair of points and ends on the last one", () => {
    const stroke = startStroke({ x: 0, y: 0 });
    addStrokePoint(stroke, { x: 10, y: 0 });
    addStrokePoint(stroke, { x: 10, y: 10 });
    expect(strokePath(stroke)).toBe("M 0 0 Q 10 0 10 5 L 10 10");
  });
});

describe("a pick's picture", () => {
  it("is named by the page's site and what was picked, and nothing for an address that is not one", () => {
    expect(pictureName({ what: "element", pageUrl: "https://example.com/a?b" }, "ab12")).toBe("example.com-element-ab12.png");
    expect(pictureName({ what: "drawing", pageUrl: "not a url" }, "x")).toBe("page-drawing-x.png");
  });

  it("keeps a name short enough to send, however long the site's name", () => {
    const host = ["a".repeat(62), "b".repeat(62), "c".repeat(62)].join(".");
    const name = pictureName({ what: "element", pageUrl: `https://${host}/` }, "0a1b2c3d");
    expect(name.length).toBeLessThanOrEqual(BROWSER_PICK_LIMITS.picture);
    expect(name.endsWith("-element-0a1b2c3d.png")).toBe(true);
  });

  it("shows whole only when the message's own picks name it, never by its file name alone", () => {
    expect(pickPictures([{ picture: "example.com-area-0a1b2c3d.png" }, {}])).toEqual(new Set(["example.com-area-0a1b2c3d.png"]));
    expect(pickPictures([{}])).toBeUndefined();
    expect(pickPictures(undefined)).toBeUndefined();
  });

  it("is cut from the frame no larger than reading it needs, and its canvas lets its pixels go at once", async () => {
    const made: Array<{ width: number; height: number }> = [];
    const create = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag !== "canvas") return create(tag);
      const canvas = { width: 0, height: 0, getContext: () => ({ scale: vi.fn(), drawImage: vi.fn() }), toBlob: (done: (blob: Blob) => void) => { made.push({ width: canvas.width, height: canvas.height }); done(new Blob(["png"])); } };
      return canvas as unknown as HTMLCanvasElement;
    }) as typeof document.createElement);
    const frame = { width: 2560, height: 1600 } as HTMLCanvasElement;
    expect(await cropFrame(frame, { x: 0, y: 0, width: 1, height: 0.5 }, PICTURE_MAX.area)).toBeInstanceOf(Blob);
    expect(made).toEqual([{ width: 800, height: 250 }]);
    const canvas = (document.createElement as unknown as { mock: { results: Array<{ value: { width: number; height: number } }> } }).mock.results.at(-1)!.value;
    expect(canvas).toMatchObject({ width: 0, height: 0 });
    expect(await cropFrame(frame, { x: 0.5, y: 0.5, width: 0, height: 0 }, 480)).toBeNull();
  });

  it("frames an element with a little room, inside the view", () => {
    expect(fractionOf({ x: 100, y: 200, width: 80, height: 30 }, { width: 1000, height: 500 }, 8)).toEqual({ x: 0.092, y: 0.384, width: 0.096, height: 0.092 });
    expect(fractionOf({ x: -50, y: 0, width: 40, height: 10 }, { width: 1000, height: 500 })).toBeNull();
  });
});

describe("where a pick goes", () => {
  it("stays with the conversation it began in, and ends when the panel shows another", () => {
    let seen: ReturnType<typeof useAnnotationTarget> | null = null;
    function Probe({ threadId }: { threadId: string }) {
      seen = useAnnotationTarget("bot1", threadId);
      return null;
    }
    mount();
    act(() => root!.render(createElement(Probe, { threadId: "a" })));
    act(() => seen!.open());
    expect(seen!.target).toEqual({ botId: "bot1", threadId: "a", draftId: "bot:bot1:a" });
    act(() => root!.render(createElement(Probe, { threadId: "b" })));
    expect(seen!.target).toBeNull();
    act(() => root!.render(createElement(Probe, { threadId: "a" })));
    expect(seen!.target).toBeNull();
  });

  const composerTaking = (draftId: string, take: (files: File[]) => Promise<readonly string[]>) => {
    function Composer() {
      useDraftFileOffers(draftId, take);
      return null;
    }
    mount();
    act(() => root!.render(createElement(Composer)));
  };
  const picture = new Blob(["png"], { type: "image/png" });

  it("reaches only the message box of its own conversation, and leaves nothing behind when none shows it", async () => {
    const taken = vi.fn(async (files: File[]) => files.map((file) => file.name));
    composerTaking("bot:b1:shown", taken);
    expect(await givePick({ botId: "b1", threadId: "hidden", draftId: "bot:b1:hidden" }, AREA, picture)).toBe("noComposer");
    expect(await givePick({ botId: "b1", threadId: "hidden", draftId: "bot:b1:hidden" }, { ...AREA, what: "element", element: { tag: "a", role: "", text: "", selector: "a", html: "" } }, null)).toBe("noComposer");
    expect(browserPicksFor("hidden")).toEqual([]);
    expect(taken).not.toHaveBeenCalled();
    expect(await givePick({ botId: "b1", threadId: "shown", draftId: "bot:b1:shown" }, AREA, picture)).toBe("given");
    const [chip] = browserPicksFor("shown");
    expect(taken).toHaveBeenCalledWith([expect.objectContaining({ name: chip!.picture, type: "image/png" })]);
    removeBrowserPick("shown", chip!.id);
  });

  it("takes its chip back when the message box has no room for its picture, so the drawing stays to try again", async () => {
    composerTaking("bot:b1:full", async () => []);
    expect(await givePick({ botId: "b1", threadId: "full", draftId: "bot:b1:full" }, AREA, picture)).toBe("full");
    expect(browserPicksFor("full")).toEqual([]);
  });

  it("leaves no picture behind when its chip is removed while the picture is still being added", async () => {
    let finish: (names: readonly string[]) => void = () => undefined;
    composerTaking("bot:b1:gone", () => new Promise((resolve) => { finish = resolve; }));
    const given = givePick({ botId: "b1", threadId: "gone", draftId: "bot:b1:gone" }, AREA, picture);
    await Promise.resolve();
    const [chip] = browserPicksFor("gone");
    expect(pictureStillPicked("gone", chip!.picture!)).toBe(true);
    removeBrowserPick("gone", chip!.id);
    expect(pictureStillPicked("gone", chip!.picture!)).toBe(false);
    finish([]);
    expect(await given).toBe("given");
    expect(browserPicksFor("gone")).toEqual([]);
  });
});

describe("browser picks in the message box", () => {
  it("go with the send in order, name only pictures still on the message, and come back if the send fails", () => {
    const first = addBrowserPick("t-send", { ...AREA, picture: "kept.png", note: "  bigger  " })!;
    addBrowserPick("t-send", { ...AREA, picture: "removed.png" });
    const taken = takeBrowserPicks("t-send", attachedNames([{ kind: "image", name: "kept.png" }]), 10)!;
    expect(taken.picks).toEqual([{ ...AREA, picture: "kept.png", note: "bigger" }, AREA]);
    expect(browserPicksFor("t-send")).toEqual([]);
    taken.restore();
    expect(browserPicksFor("t-send").map((pick) => pick.id)[0]).toBe(first.id);
    expect(takeBrowserPicks("t-send", new Set(), 1)!.picks).toHaveLength(1);
    expect(browserPicksFor("t-send")).toHaveLength(1);
    takeBrowserPicks("t-send", new Set(), 10);
  });

  it("go after the page's picks in one send, and both come back if the send fails", () => {
    addPointedChip("t-all", { appId: "app1", rev: 3, title: "Shop", tag: "button", role: "button", text: "Buy", selector: "#buy", html: "" });
    addBrowserPick("t-all", AREA);
    const taken = takeAllPointed("t-all", [])!;
    expect(taken.pointed).toEqual([{ appId: "app1", rev: 3, tag: "button", role: "button", text: "Buy", selector: "#buy", html: "" }, AREA]);
    expect(takeAllPointed("t-all", [])).toBeNull();
    taken.restore();
    expect(takePointedChips("t-all")!.pointed).toHaveLength(1);
    expect(takeBrowserPicks("t-all", new Set(), 10)!.picks).toEqual([AREA]);
  });

  it("go in one send with a comment on a file, numbered as their chips are, and all come back if the send fails", () => {
    addPointedChip("t-mixed", { appId: "app1", rev: 3, title: "Shop", tag: "button", role: "button", text: "Buy", selector: "#buy", html: "" });
    addBrowserPick("t-mixed", AREA);
    expect(addFileComment("t-mixed", { ...FILE_COMMENT, threadId: "t-mixed" })).toBe(true);
    const host = mount();
    act(() => root!.render(createElement(PointedChips, { threadId: "t-mixed" })));
    expect(host.querySelector("[data-browser-pick-chip]")!.textContent).toMatch(/^2/);
    expect(host.querySelector("[data-file-comment-chip]")!.textContent).toMatch(/^3/);
    const taken = takeAllPointed("t-mixed", [])!;
    expect(taken.pointed).toEqual([
      { appId: "app1", rev: 3, tag: "button", role: "button", text: "Buy", selector: "#buy", html: "" },
      AREA,
      { ...FILE_COMMENT, threadId: "t-mixed" },
    ]);
    expect(taken.commentIds).toHaveLength(1);
    expect(fileCommentsFor("t-mixed")[0]!.status).toBe("sent");
    expect(taken.fits()).toBe(true);
    taken.restore();
    expect(fileCommentsFor("t-mixed")[0]!.status).toBe("queued");
    expect(takeAllPointed("t-mixed", [])!.pointed).toHaveLength(3);
  });

  it("never pushes out a pick made while a send was on its way: the failed send keeps its own picks", () => {
    addBrowserPick("t-newer", AREA);
    const taken = takeAllPointed("t-newer", [])!;
    const newer = addBrowserPick("t-newer", { ...AREA, picture: "newer.png" })!;
    expect(taken.fits()).toBe(false);
    taken.restore();
    expect(browserPicksFor("t-newer").map((pick) => pick.id)).toEqual([newer.id]);
    takeBrowserPicks("t-newer", new Set(), 10);
  });

  it("shares one limit between the page's picks and the browser's, so a chip never goes without its picture", () => {
    for (let index = 0; index < POINT_LIMITS.perMessage - 1; index += 1) {
      addPointedChip("t-limit", { appId: "app1", rev: 1, title: "Shop", tag: "li", role: "", text: `${index}`, selector: `#i${index}`, html: "" });
    }
    expect(addBrowserPick("t-limit", { ...AREA, picture: "last.png" })).not.toBeNull();
    expect(addBrowserPick("t-limit", { ...AREA, picture: "over.png" })).toBeNull();
    expect(addPointedChip("t-limit", { appId: "app1", rev: 1, title: "Shop", tag: "li", role: "", text: "over", selector: "#over", html: "" }, POINT_LIMITS.perMessage - browserPicksFor("t-limit").length)).toBe(false);
    const taken = takeAllPointed("t-limit", [{ kind: "image", name: "last.png" }])!;
    expect(taken.pointed).toHaveLength(POINT_LIMITS.perMessage);
    expect(taken.pointed.at(-1)).toMatchObject({ picture: "last.png" });
    expect(browserPicksFor("t-limit")).toEqual([]);
  });

  it("show as chips of the same family as page picks, numbered after them, each removable with its picture", () => {
    addBrowserPick("t-chips", { ...AREA, what: "element", rect: AREA.rect!, element: { tag: "button", role: "button", text: "Sign in", selector: "#go", html: "" }, picture: "a.png" });
    addBrowserPick("t-chips", { ...AREA, picture: "b.png" });
    const removed = vi.fn();
    const host = mount();
    act(() => root!.render(createElement(PointedChips, { threadId: "t-chips", onPictureRemoved: removed })));
    const chips = [...host.querySelectorAll("[data-browser-pick-chip]")];
    expect(chips.map((chip) => chip.textContent)).toEqual(["1“Sign in”<button>", "2Areaexample.com"]);
    act(() => { chips[0]!.querySelector<HTMLButtonElement>("button[aria-label^='Remove']")!.click(); });
    expect(removed).toHaveBeenCalledWith("a.png");
    expect(host.querySelectorAll("[data-browser-pick-chip]")).toHaveLength(1);
    takeBrowserPicks("t-chips", new Set(), 10);
  });
});

describe("keys while pointing", () => {
  it("takes focus off the page and stops keys aimed at it, so nothing types into the bot's browser", () => {
    const typed = vi.fn();
    const page = (on: boolean) => createElement("div", { "data-browser-page": "" },
      createElement("textarea", { "data-page-input": "", onKeyDown: typed, onInput: typed }),
      on ? createElement(AnnotateLayer, layerProps()) : null);
    const host = mount();
    const input = () => host.querySelector<HTMLTextAreaElement>("[data-page-input]")!;
    act(() => root!.render(page(false)));
    input().focus();
    expect(document.activeElement).toBe(input());
    act(() => root!.render(page(true)));
    expect(document.activeElement).toBe(host.querySelector("[data-browser-annotate]"));
    act(() => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
      input().dispatchEvent(new InputEvent("input", { data: "a", bubbles: true }));
    });
    expect(typed).not.toHaveBeenCalled();
    act(() => root!.render(page(false)));
    act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); });
    expect(typed).toHaveBeenCalledOnce();
  });
});

describe("AnnotateLayer", () => {
  it("attaches no drawing until something is drawn, offers no element tool without a page to ask, and Escape stops", () => {
    const onClose = vi.fn();
    const host = mount();
    act(() => root!.render(createElement(AnnotateLayer, layerProps({ onClose }))));
    const attach = [...host.querySelectorAll("button")].find((button) => button.textContent === "Attach drawing");
    expect(attach?.disabled).toBe(true);
    expect(host.querySelector("button[aria-label='Point at a part']")).toBeNull();
    expect(host.querySelector("button[aria-label='Mark an area']")?.getAttribute("aria-pressed")).toBe("true");
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("attaches the selected element's page, box and note together in StrictMode", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 640, height: 400, x: 0, y: 0, right: 640, bottom: 400, toJSON: () => ({}) });
    const frame = Object.assign(document.createElement("canvas"), { width: 1280, height: 800 });
    const answer: PagePick = { pageUrl: "https://example.com/login", title: "Sign in", viewport: { width: 1280, height: 800 }, scroll: { x: 0, y: 600 },
      element: { tag: "button", role: "button", text: "Sign in", selector: "#go", html: "<button id=\"go\">", rect: { x: 100, y: 200, width: 80, height: 30 } } };
    const ask = vi.fn<AskPage>(async () => answer);
    const onPick = vi.fn(async (): Promise<GivePickOutcome> => "given");
    const host = mount();
    act(() => root!.render(createElement(StrictMode, null, createElement(AnnotateLayer, layerProps({ frame: () => frame, ask, onPick })))));
    const surface = host.querySelector("[data-browser-annotate] > div")!;
    await act(async () => {
      surface.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 60, clientY: 107, pointerId: 1 }));
      surface.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 60, clientY: 107, pointerId: 1 }));
    });
    expect(ask).toHaveBeenCalledWith(120, 214, true);
    expect(onPick).not.toHaveBeenCalled();
    const form = host.querySelector<HTMLFormElement>("[data-browser-annotation-attachment]")!;
    const input = form.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Make this button bigger.");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(onPick).toHaveBeenCalledWith({ kind: "browser", what: "element", pageUrl: "https://example.com/login", title: "Sign in", viewport: { width: 1280, height: 800 },
      scroll: { x: 0, y: 600 }, rect: { x: 100, y: 200, width: 80, height: 30 }, element: { tag: "button", role: "button", text: "Sign in", selector: "#go", html: "<button id=\"go\">" }, note: "Make this button bigger." }, null);
  });

  const letterboxed = () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 640, height: 600, x: 0, y: 0, right: 640, bottom: 600, toJSON: () => ({}) });
    return Object.assign(document.createElement("canvas"), { width: 1280, height: 800 });
  };
  const press = (surface: Element, type: string, clientX: number, clientY: number, pointerId = 1) =>
    surface.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX, clientY, pointerId }));

  it("picks nothing for a click in the bar beside a letterboxed page, rather than what sits at the page's edge", async () => {
    const frame = letterboxed();
    const ask = vi.fn<AskPage>(async () => null);
    const host = mount();
    act(() => root!.render(createElement(AnnotateLayer, layerProps({ frame: () => frame, ask }))));
    const surface = host.querySelector("[data-browser-annotate] > div")!;
    await act(async () => {
      press(surface, "pointerdown", 300, 20);
      press(surface, "pointerup", 300, 20);
    });
    expect(ask).not.toHaveBeenCalled();
    expect(host.querySelector("[role='alert']")?.textContent).toBe("Nothing to point at there. Try another spot.");
  });

  it("follows only the finger that started a box, so a second touch neither moves nor ends it", async () => {
    const frame = letterboxed();
    const host = mount();
    act(() => root!.render(createElement(AnnotateLayer, layerProps({ frame: () => frame }))));
    act(() => { host.querySelector<HTMLButtonElement>("button[aria-label='Box']")!.click(); });
    const surface = host.querySelector("[data-browser-annotate] > div")!;
    act(() => { press(surface, "pointerdown", 100, 200, 1); });
    act(() => { press(surface, "pointerdown", 500, 400, 2); });
    act(() => { press(surface, "pointermove", 500, 400, 2); });
    act(() => { press(surface, "pointerup", 500, 400, 2); });
    expect(host.querySelectorAll("[data-browser-annotate] > div > svg rect")).toHaveLength(1);
    act(() => { press(surface, "pointermove", 200, 260, 1); });
    act(() => { press(surface, "pointerup", 200, 260, 1); });
    const [box] = host.querySelectorAll("[data-browser-annotate] > div > svg rect");
    expect([box!.getAttribute("x"), box!.getAttribute("y"), box!.getAttribute("width"), box!.getAttribute("height")]).toEqual(["100", "100", "100", "60"]);
  });

  it("drops a hover answer that arrives after the pointer has left", async () => {
    const frame = letterboxed();
    let answer: (pick: PagePick | null) => void = () => undefined;
    const ask = vi.fn<AskPage>(() => new Promise((resolve) => { answer = resolve; }));
    const host = mount();
    act(() => root!.render(createElement(AnnotateLayer, layerProps({ frame: () => frame, ask }))));
    const surface = host.querySelector("[data-browser-annotate] > div")!;
    act(() => { surface.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 0, clientX: 60, clientY: 150 })); });
    expect(ask).toHaveBeenCalledOnce();
    act(() => { surface.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
    await act(async () => answer({ pageUrl: PAGE.url, title: "", viewport: { width: 1280, height: 800 }, scroll: { x: 0, y: 0 },
      element: { tag: "button", role: "button", text: "Go", selector: "#go", html: "", rect: { x: 0, y: 0, width: 100, height: 40 } } }));
    expect(host.querySelector("[data-pick-hover]")).toBeNull();
  });

  it("keeps the drawing when its picture cannot be made, and says to try again", async () => {
    const frame = letterboxed();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const onPick = vi.fn(async (): Promise<GivePickOutcome> => "given");
    const host = mount();
    act(() => root!.render(createElement(AnnotateLayer, layerProps({ frame: () => frame, onPick }))));
    act(() => { host.querySelector<HTMLButtonElement>("button[aria-label='Box']")!.click(); });
    const surface = host.querySelector("[data-browser-annotate] > div")!;
    act(() => { press(surface, "pointerdown", 100, 200); });
    act(() => { press(surface, "pointermove", 200, 260); });
    act(() => { press(surface, "pointerup", 200, 260); });
    const attach = [...host.querySelectorAll("button")].find((button) => button.textContent === "Attach drawing")!;
    await act(async () => { attach.click(); });
    expect(onPick).not.toHaveBeenCalled();
    expect(host.querySelectorAll("[data-browser-annotate] > div > svg rect")).toHaveLength(1);
    expect(host.querySelector("[role='alert']")?.textContent).toBe("Couldn't make the picture. Try again.");
  });
});
