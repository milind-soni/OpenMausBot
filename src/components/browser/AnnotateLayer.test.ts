// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addStrokePoint, startStroke, strokePath } from "@/lib/annotation-stroke";
import { addBrowserPick, attachedNames, browserPicksFor, removeBrowserPick, takeAllPointed, takeBrowserPicks } from "@/lib/browser-picks";
import { addPointedChip, takePointedChips } from "@/lib/pointed-chips";
import { useDraftFileOffers } from "@/lib/drafts";
import { browserAnnotateEnabled } from "@/lib/feature-flags";
import type { BrowserPick, PagePick } from "../../../shared/browser-pick";
import { PointedChips } from "../app/PointedChips";
import { AnnotateLayer, cropFrame, fractionOf, PICTURE_MAX, type AskPage } from "./AnnotateLayer";
import { givePick, pictureName, useAnnotationTarget } from "./annotation-target";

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
  frame: () => null, viewport: () => ({ width: 1280, height: 800 }), ask: null, page: PAGE, onPick: () => true, onClose: () => undefined, ...overrides,
});

const AREA: BrowserPick = { kind: "browser", what: "area", pageUrl: PAGE.url, title: "", viewport: { width: 1280, height: 800 }, rect: { x: 0, y: 0, width: 10, height: 10 } };

describe("the Point at the browser switch", () => {
  it("is off unless config.json turns it on", () => {
    expect(browserAnnotateEnabled(null)).toBe(false);
    expect(browserAnnotateEnabled({ features: {} })).toBe(false);
    expect(browserAnnotateEnabled({ features: { browserAnnotate: true } })).toBe(true);
  });
});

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

  it("reaches only the message box of its own conversation, and leaves nothing behind when none shows it", () => {
    const taken = vi.fn();
    function Composer() {
      useDraftFileOffers("bot:b1:shown", taken);
      return null;
    }
    mount();
    act(() => root!.render(createElement(Composer)));
    const picture = new Blob(["png"], { type: "image/png" });
    expect(givePick({ botId: "b1", threadId: "hidden", draftId: "bot:b1:hidden" }, AREA, picture)).toBe(false);
    expect(browserPicksFor("hidden")).toEqual([]);
    expect(taken).not.toHaveBeenCalled();
    expect(givePick({ botId: "b1", threadId: "shown", draftId: "bot:b1:shown" }, AREA, picture)).toBe(true);
    const [chip] = browserPicksFor("shown");
    expect(taken).toHaveBeenCalledWith([expect.objectContaining({ name: chip!.picture, type: "image/png" })]);
    removeBrowserPick("shown", chip!.id);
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

  it("picks the element under a click from the page itself, with its words, box and page, in StrictMode as the app renders it", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 640, height: 400, x: 0, y: 0, right: 640, bottom: 400, toJSON: () => ({}) });
    const frame = Object.assign(document.createElement("canvas"), { width: 1280, height: 800 });
    const answer: PagePick = { pageUrl: "https://example.com/login", title: "Sign in", viewport: { width: 1280, height: 800 }, scroll: { x: 0, y: 600 },
      element: { tag: "button", role: "button", text: "Sign in", selector: "#go", html: "<button id=\"go\">", rect: { x: 100, y: 200, width: 80, height: 30 } } };
    const ask = vi.fn<AskPage>(async () => answer);
    const onPick = vi.fn(() => true);
    const host = mount();
    act(() => root!.render(createElement(StrictMode, null, createElement(AnnotateLayer, layerProps({ frame: () => frame, ask, onPick })))));
    const surface = host.querySelector("[data-browser-annotate] > div")!;
    await act(async () => {
      surface.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 60, clientY: 107, pointerId: 1 }));
      surface.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: 60, clientY: 107, pointerId: 1 }));
    });
    expect(ask).toHaveBeenCalledWith(120, 214, true);
    expect(onPick).toHaveBeenCalledWith({ kind: "browser", what: "element", pageUrl: "https://example.com/login", title: "Sign in", viewport: { width: 1280, height: 800 },
      scroll: { x: 0, y: 600 }, rect: { x: 100, y: 200, width: 80, height: 30 }, element: { tag: "button", role: "button", text: "Sign in", selector: "#go", html: "<button id=\"go\">" } }, null);
  });
});
