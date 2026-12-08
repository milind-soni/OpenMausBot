// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pdfjs-dist", () => {
  const page = {
    getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale, convertToViewportRectangle: (rect: number[]) => rect }),
    getAnnotations: async () => [],
    getTextContent: async () => ({ items: [] }),
  };
  const pdf = { numPages: 1, getPage: async () => page };
  return {
    GlobalWorkerOptions: {},
    TextLayer: class {},
    getDocument: () => ({ promise: Promise.resolve(pdf), destroy: async () => undefined }),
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
