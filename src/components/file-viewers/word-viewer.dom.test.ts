// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilePreviewContent } from "../HtmlFilePreview";

describe("Word preview toolbar", () => {
  const message = { threadId: "t", messageId: "m" };
  let host: HTMLDivElement, root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("puts zoom on the same row as reload and download", async () => {
    class LayoutWorker {
      onmessage: ((event: MessageEvent<{ html?: string }>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { html: "<p>The north shore stays closed until the dock is fixed.</p>" } } as MessageEvent<{ html?: string }>));
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", LayoutWorker);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2]))));
    await act(async () => root.render(createElement(FilePreviewContent, {
      kind: "word", path: "/workspace/lake-survey.docx", shownPath: "/workspace/lake-survey.docx", name: "lake-survey.docx", message, fill: true,
    })));
    const zoomIn = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
      expect(button).not.toBeNull();
      return button!;
    }, { timeout: 10_000 });
    const reload = host.querySelector<HTMLButtonElement>('button[aria-label="Reload"]')!;
    const save = host.querySelector<HTMLButtonElement>('button[aria-label="Save a copy of lake-survey.docx"]')!;
    const row = reload.parentElement!;
    expect(row.contains(zoomIn)).toBe(true);
    expect(row.contains(save)).toBe(true);
    const frame = host.querySelector("iframe")!;
    expect(row.contains(frame)).toBe(false);
    expect(frame.getAttribute("sandbox")).toBe("allow-same-origin");
    expect(frame.srcdoc).toContain("Content-Security-Policy");
    expect(frame.srcdoc).toContain("The north shore");
    expect([...row.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") || button.textContent?.trim())).toEqual([
      "Zoom out", "Fit to width", "Zoom in", "Reload", "Save a copy of lake-survey.docx",
    ]);
    await act(async () => zoomIn.click());
    expect(row.textContent).toContain("110%");
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])("steps zoom once for %j plus on a portaled toolbar button", async (modifier) => {
    class LayoutWorker {
      onmessage: ((event: MessageEvent<{ html?: string }>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { html: "<p>The north shore stays closed until the dock is fixed.</p>" } } as MessageEvent<{ html?: string }>));
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", LayoutWorker);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2]))));
    await act(async () => root.render(createElement(FilePreviewContent, {
      kind: "word", path: "/workspace/lake-survey.docx", shownPath: "/workspace/lake-survey.docx", name: "lake-survey.docx", message, fill: true,
    })));
    const zoomIn = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
      expect(button).not.toBeNull();
      return button!;
    }, { timeout: 10_000 });
    const fit = host.querySelector<HTMLButtonElement>('button[aria-label="Fit to width"]')!;
    expect(fit.textContent).toBe("100%");
    await act(async () => {
      zoomIn.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true, cancelable: true, ...modifier }));
    });
    expect(fit.textContent).toBe("110%");
    await act(async () => {
      zoomIn.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true, cancelable: true, ...modifier }));
    });
    expect(fit.textContent).toBe("100%");
  });

});
