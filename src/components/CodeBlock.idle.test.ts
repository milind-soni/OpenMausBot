// @vitest-environment happy-dom
// A block far from the screen is coloured while the page is idle, into the cache, so the scroll that brings it near
// swaps in markup already made: no highlighter load or tokenizing on the scroll.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const shiki = vi.hoisted(() => ({ codeToHtml: vi.fn(async (code: string) => `<pre class="shiki">${code}</pre>`) }));
vi.mock("shiki/core", () => ({
  createHighlighterCore: async () => ({ codeToHtml: (code: string) => shiki.codeToHtml(code), loadLanguage: async () => undefined }),
}));
vi.mock("shiki/engine/javascript", () => ({ createJavaScriptRegexEngine: () => ({}) }));

class FarObserver {
  static all: FarObserver[] = [];
  watched = new Set<Element>();
  constructor(public report: (changes: { target: Element; isIntersecting: boolean }[]) => void) { FarObserver.all.push(this); }
  observe(target: Element) { this.watched.add(target); }
  unobserve(target: Element) { this.watched.delete(target); }
}
const idle: ((deadline?: { timeRemaining: () => number }) => void)[] = [];
const { CodeBlock, colourWhenIdle } = await import("./CodeBlock");

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
const runIdle = async (left = 50) => { const next = idle.shift(); expect(next, "an idle period was asked for").toBeDefined(); await act(async () => { next!({ timeRemaining: () => left }); }); await settle(); };

// The themes and grammars are real dynamic imports, which Vitest's module runner resolves over a varying number of
// event-loop turns; once they are loaded, a colouring finishes within `settle`. The warm-up waits for the colouring
// itself, not for a poll with a deadline: a loaded runner took longer than vi.waitFor's one second to load them.
beforeAll(async () => {
  const coloured = new Promise<void>((done) => {
    shiki.codeToHtml.mockImplementationOnce(async (code: string) => {
      done();
      return `<pre class="shiki">${code}</pre>`;
    });
  });
  vi.stubGlobal("requestIdleCallback", (callback: (deadline?: { timeRemaining: () => number }) => void) => { callback({ timeRemaining: () => 50 }); return 0; });
  colourWhenIdle("python:warm", "warm = 0", "python");
  await coloured;
  // The queue empties after the colouring is cached, before the first test asks for an idle period of its own.
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", FarObserver);
  vi.stubGlobal("requestIdleCallback", (callback: (deadline?: { timeRemaining: () => number }) => void) => { idle.push(callback); return idle.length; });
  shiki.codeToHtml.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  idle.length = 0;
  vi.unstubAllGlobals();
});

describe("colouring far blocks while idle", () => {
  it("colours one block per idle period, none before, and the block that comes near draws it with no tokenizing", async () => {
    act(() => root.render(createElement("div", null,
      createElement(CodeBlock, { code: "first = 1", lang: "python" }),
      createElement(CodeBlock, { code: "second = 2", lang: "python" }))));
    await settle();
    expect(shiki.codeToHtml).not.toHaveBeenCalled();
    expect(host.querySelector(".shiki")).toBeNull();
    await runIdle();
    expect(shiki.codeToHtml.mock.calls.map(([code]) => code)).toEqual(["first = 1"]);
    await runIdle();
    expect(shiki.codeToHtml.mock.calls.map(([code]) => code)).toEqual(["first = 1", "second = 2"]);
    expect(host.querySelector(".shiki"), "far blocks stay plain").toBeNull();
    const first = host.querySelector('[data-look="code-block"]')!;
    const observer = FarObserver.all.find((one) => one.watched.has(first))!;
    act(() => observer.report([{ target: first, isIntersecting: true }]));
    await settle();
    expect(first.querySelector(".shiki")?.textContent).toBe("first = 1");
    expect(shiki.codeToHtml).toHaveBeenCalledTimes(2);
  });

  it("waits for a long idle period rather than tokenizing in a short one", async () => {
    act(() => root.render(createElement(CodeBlock, { code: "later = 1", lang: "python" })));
    await settle();
    await runIdle(4);
    expect(shiki.codeToHtml).not.toHaveBeenCalled();
    expect(idle, "asked again").toHaveLength(1);
    await runIdle(40);
    expect(shiki.codeToHtml).toHaveBeenCalledTimes(1);
  });

  it("drops the job of a block that unmounts before its turn", async () => {
    act(() => root.render(createElement("div", null,
      createElement(CodeBlock, { key: "a", code: "kept = 1", lang: "python" }),
      createElement(CodeBlock, { key: "b", code: "gone = 2", lang: "python" }))));
    await settle();
    act(() => root.render(createElement("div", null, createElement(CodeBlock, { key: "a", code: "kept = 1", lang: "python" }))));
    await runIdle();
    expect(idle).toHaveLength(0);
    expect(shiki.codeToHtml.mock.calls.map(([code]) => code)).toEqual(["kept = 1"]);
  });
});
