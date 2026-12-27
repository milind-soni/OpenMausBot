// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const pageCleanup = vi.hoisted(() => vi.fn());
const destroyed = vi.hoisted(() => vi.fn());
const file = vi.hoisted(() => ({ pages: 1 }));
vi.mock("pdfjs-dist", () => {
  const page = {
    cleanup: pageCleanup,
    getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale, convertToViewportRectangle: (rect: number[]) => rect }),
    getAnnotations: async () => [],
    getTextContent: async () => ({ items: [] }),
  };
  const pdf = { get numPages() { return file.pages; }, getPage: async () => page };
  return {
    GlobalWorkerOptions: {},
    TextLayer: class {},
    getDocument: () => ({ promise: Promise.resolve(pdf), destroy: async () => destroyed() }),
  };
});

import PdfViewer from "./PdfViewer";

let host: HTMLDivElement, root: Root;
let paneWidth = 400;
type OnResize = (entries: Array<{ contentRect: { width: number } }>) => void;
const resized: OnResize[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    readonly callback: OnResize;
    constructor(callback: OnResize) { this.callback = callback; }
    observe() { resized.push(this.callback); }
    disconnect() { resized.splice(resized.indexOf(this.callback), 1); }
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-pdf-viewer") ? paneWidth : 0;
  });
  paneWidth = 400;
  file.pages = 1;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resized.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const pageWidth = () => (host.querySelector<HTMLElement>("[data-pdf-page]")?.style.width ?? null);

describe("a one-page Letter PDF in a 400 px pane", () => {
  it("draws its page at the pane's width from the first time the page is on screen", async () => {
    const drawn: string[] = [];
    const watcher = new MutationObserver(() => {
      const width = pageWidth();
      if (width !== null && drawn.at(-1) !== width) drawn.push(width);
    });
    watcher.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
    await act(async () => root.render(createElement(PdfViewer, { data: new Blob(["%PDF-1.7"]) })));
    await act(async () => undefined);
    watcher.disconnect();
    expect(drawn).toEqual(["400px"]);
  });

  it("takes the new width in the same frame the pane is resized", async () => {
    await act(async () => root.render(createElement(PdfViewer, { data: new Blob(["%PDF-1.7"]) })));
    await act(async () => undefined);
    paneWidth = 300;
    for (const callback of resized.slice()) callback([{ contentRect: { width: paneWidth } }]);
    expect(pageWidth()).toBe("300px");
  });
});

it("prints the whole file through the browser's own viewer, and lets go of its copy when closed", async () => {
  const file = new Blob(["%PDF-1.4"], { type: "application/pdf" });
  const made = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:to-print");
  const released = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  await act(async () => root.render(createElement(PdfViewer, { data: file })));
  const button = await vi.waitFor(() => {
    const found = host.querySelector<HTMLButtonElement>('button[aria-label="Print"]');
    if (!found) throw new Error("the PDF is not open yet");
    return found;
  });
  expect(host.querySelector("iframe")).toBeNull();

  await act(async () => button.click());
  expect(made).toHaveBeenCalledExactlyOnceWith(file);
  const frame = host.querySelector("iframe")!;
  expect(frame.getAttribute("src")).toBe("blob:to-print");
  const print = vi.fn();
  Object.defineProperty(frame, "contentWindow", { value: { print } });
  await act(async () => void frame.dispatchEvent(new Event("load")));
  expect(print).toHaveBeenCalledTimes(1);
  await act(async () => button.click());
  expect(print).toHaveBeenCalledTimes(2);
  expect(made).toHaveBeenCalledTimes(1);

  await act(async () => root.render(null));
  expect(released).toHaveBeenCalledExactlyOnceWith("blob:to-print");
});

it("hands over to the browser's viewer when that cannot be printed from the page", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:to-print");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  await act(async () => root.render(createElement(PdfViewer, { data: new Blob(["%PDF-1.4"]), fallback: "the browser's viewer" })));
  await vi.waitFor(() => expect(host.querySelector('button[aria-label="Print"]')).not.toBeNull());
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Print"]')!.click());
  const frame = host.querySelector("iframe")!;
  Object.defineProperty(frame, "contentWindow", { value: { print: () => { throw new DOMException("Blocked", "SecurityError"); } } });
  destroyed.mockClear();
  await act(async () => void frame.dispatchEvent(new Event("load")));
  expect(host.textContent).toBe("the browser's viewer");
  expect(destroyed, "pdf.js lets go of the file").toHaveBeenCalledTimes(1);
});

it("offers no printing in a browser without a PDF viewer of its own", async () => {
  vi.stubGlobal("navigator", Object.create(navigator, { pdfViewerEnabled: { value: false } }));
  await act(async () => root.render(createElement(PdfViewer, { data: new Blob(["%PDF-1.4"]) })));
  await vi.waitFor(() => expect(host.querySelector('button[aria-label="Find in document"]')).not.toBeNull());
  expect(host.querySelector('button[aria-label="Print"]')).toBeNull();
});

it("lets go of a page's decoded pictures when the page is taken away", async () => {
  await act(async () => root.render(createElement(PdfViewer, { data: new Blob(["%PDF-1.4"]) })));
  await vi.waitFor(() => { if (!host.querySelector("[data-pdf-page] canvas")) throw new Error("the page is not drawn yet"); });
  await act(async () => undefined);
  pageCleanup.mockClear();
  await act(async () => root.render(null));
  expect(pageCleanup).toHaveBeenCalledTimes(1);
});

it("draws none of the pages a fling races past, and the ones where it stops", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  onTestFinished(() => void vi.useRealTimers());
  file.pages = 200;
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-pdf-viewer") ? 600 : 0;
  });
  const drawn = new Set<number>();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    drawn.add(Number(this.closest<HTMLElement>("[data-pdf-page]")?.dataset.pdfPage));
    return null;
  });
  await act(async () => root.render(createElement(PdfViewer, { data: new Blob(["%PDF-1.4"]) })));
  await vi.waitFor(() => expect(drawn).toContain(1));
  vi.advanceTimersByTime(1_000);
  const view = host.querySelector<HTMLElement>("[data-pdf-viewer]")!;
  const shown = () => Number(host.querySelector<HTMLInputElement>('input[aria-label="Page"]')!.value);
  const leap = (top: number) => act(async () => { view.scrollTop = top; view.dispatchEvent(new Event("scroll")); });

  await leap(10_000);
  const jumpedTo = shown();
  await vi.waitFor(() => expect(drawn).toContain(jumpedTo));

  vi.advanceTimersByTime(1_000);
  await leap(10_100);
  drawn.clear();
  const passed: number[] = [];
  for (let top = 20_000; top < 60_000; top += 10_000) {
    vi.advanceTimersByTime(16);
    await leap(top);
    passed.push(shown());
  }
  const stopped = passed.pop()!;
  await vi.waitFor(() => expect(drawn).toContain(stopped));
  expect(passed.filter((page) => drawn.has(page))).toEqual([]);
});
