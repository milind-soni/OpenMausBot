// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APP_CANVAS_SOURCE, CANVAS_LIMITS, CANVAS_METHOD, CANVAS_STATE_METHOD, canvasMessage, readCanvasState } from "./canvas.ts";

const frame = { name: "the page's window" };
const said = (params: unknown) => ({ jsonrpc: "2.0", method: CANVAS_STATE_METHOD, params });

describe("readCanvasState", () => {
  it("takes two bounded numbers from the frame's own window only", () => {
    const data = said({ artboards: 3, zoom: 62, extra: "ignored" });
    expect(readCanvasState({ source: frame, data }, frame)).toEqual({ artboards: 3, zoom: 62 });
    expect(readCanvasState({ source: { name: "another window" }, data }, frame)).toBeNull();
    expect(readCanvasState({ source: null, data }, null)).toBeNull();
  });

  it("drops anything malformed or out of range", () => {
    for (const data of [
      null, "canvas", said(undefined), said({}), said({ artboards: 1.5, zoom: 50 }), said({ artboards: -1, zoom: 50 }),
      said({ artboards: CANVAS_LIMITS.artboards + 1, zoom: 50 }), said({ artboards: 1, zoom: CANVAS_LIMITS.maxZoom + 1 }), said({ artboards: 1, zoom: "50" }),
      said({ artboards: 1, zoom: Number.NaN }), { ...said({ artboards: 1, zoom: 50 }), id: 1 }, { ...said({ artboards: 1, zoom: 50 }), method: "other" },
    ]) expect(readCanvasState({ source: frame, data }, frame), JSON.stringify(data)).toBeNull();
  });
});

describe("the page's canvas script", () => {
  const posted: Array<{ params: { artboards: number; zoom: number } }> = [];
  let off: Array<() => void> = [];
  const parent = { postMessage: (data: unknown) => posted.push(structuredClone(data) as never) };
  let say: (data: unknown, source?: unknown) => void = () => {};
  const frames = async () => { for (let i = 0; i < 4; i += 1) await new Promise((done) => requestAnimationFrame(() => done(null))); };

  function boot(html: string) {
    document.body.innerHTML = html;
    const heard: Array<(event: { source: unknown; data: unknown }) => void> = [];
    const fake = new Proxy(window, {
      get(target, key) {
        if (key === "parent") return parent;
        if (key === "addEventListener") return (type: string, listener: EventListener, options?: AddEventListenerOptions | boolean) => {
          if (type === "message") { heard.push(listener as never); return; }
          window.addEventListener(type, listener, options);
          off.push(() => window.removeEventListener(type, listener, options));
        };
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" && !String(value).startsWith("class") ? value.bind(target) : value;
      },
    });
    // eslint-disable-next-line no-new-func -- the source runs as the page would run it
    new Function("window", APP_CANVAS_SOURCE)(fake);
    say = (data, source = parent) => { for (const listener of heard) listener({ source, data }); };
  }

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(2 * (window.innerWidth - 80));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100);
  });
  afterEach(() => {
    for (const stop of off) stop();
    off = [];
    posted.length = 0;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
    document.documentElement.removeAttribute("data-mausbot-canvas");
    for (const extra of document.querySelectorAll("html > style, html > [data-mausbot-artboard-name]")) extra.remove();
  });

  const TWO = `<main><section data-artboard="Calm">A <p data-artboard="inner">x</p></section><section data-artboard="Bold" aria-label="Mine">B</section></main>`;
  const board = () => document.querySelector<HTMLElement>("[data-mausbot-board]");
  const names = () => Array.from(document.querySelectorAll("[data-mausbot-artboard-name]"), (name) => name.textContent);

  it("leaves the page as written until the host asks", () => {
    boot(TWO);
    expect(document.body.innerHTML).toBe(TWO);
    expect(posted).toEqual([]);
    say(canvasMessage(), { name: "another window" });
    expect(board()).toBeNull();
  });

  it("lays outermost artboards out in place, names them and fits them", () => {
    boot(TWO);
    const first = document.querySelector("section");
    say(canvasMessage());
    expect(board()?.tagName).toBe("MAIN");
    expect(document.querySelector("section")).toBe(first);
    expect(names()).toEqual(["Calm", "Bold"]);
    expect(Array.from(document.querySelectorAll("section"), (section) => section.getAttribute("aria-label"))).toEqual(["Calm", "Mine"]);
    expect(posted.at(-1)?.params).toEqual({ artboards: 2, zoom: 50 });
  });

  it("zooms in steps inside its limits and fits again", () => {
    boot(TWO);
    say(canvasMessage());
    say(canvasMessage({ zoom: "in" }));
    expect(posted.at(-1)?.params.zoom).toBe(63);
    for (let i = 0; i < 30; i += 1) say(canvasMessage({ zoom: "in" }));
    expect(posted.at(-1)?.params.zoom).toBe(CANVAS_LIMITS.maxZoom);
    for (let i = 0; i < 60; i += 1) say(canvasMessage({ zoom: "out" }));
    expect(posted.at(-1)?.params.zoom).toBe(CANVAS_LIMITS.minZoom);
    say(canvasMessage({ zoom: "fit" }));
    expect(posted.at(-1)?.params.zoom).toBe(50);
    say({ jsonrpc: "2.0", method: CANVAS_METHOD, params: { zoom: "sideways" } });
    expect(posted.at(-1)?.params.zoom).toBe(50);
  });

  it("answers a page with no artboard with none, and picks up artboards drawn later", async () => {
    boot("<div id=\"mausbot-root\"></div>");
    say(canvasMessage());
    expect(posted.at(-1)?.params.artboards).toBe(0);
    expect(document.documentElement.hasAttribute("data-mausbot-canvas")).toBe(false);
    document.getElementById("mausbot-root")!.innerHTML = TWO;
    await frames();
    expect(posted.at(-1)?.params.artboards).toBe(2);
    document.getElementById("mausbot-root")!.innerHTML = "<p>Gone</p>";
    await frames();
    expect(posted.at(-1)?.params.artboards).toBe(0);
    expect(document.documentElement.hasAttribute("data-mausbot-canvas")).toBe(false);
    expect(names()).toEqual([]);
  });

  it("keeps the zoom keys away from a field the person is typing in", () => {
    boot(`<main><section data-artboard="Form"><input></section></main>`);
    say(canvasMessage());
    const before = posted.length;
    document.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true, cancelable: true }));
    expect(posted).toHaveLength(before);
    const key = new KeyboardEvent("keydown", { key: "+", bubbles: true, cancelable: true });
    document.body.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    expect(posted.at(-1)?.params.zoom).toBe(63);
  });
});
