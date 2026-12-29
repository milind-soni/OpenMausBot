// @vitest-environment happy-dom
// A side panel's way out: the panel goes at once (focus and keys with it), then its own element, inert, slides out.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { holdSidePanelForHandoff, leaveSidePanel, sidePanelCls, useSidePanelLeave } from "./side-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let row: HTMLDivElement;
let finish: () => void;
const animate = vi.fn((_keyframes: Keyframe[], _options: KeyframeAnimationOptions) => ({ finished: new Promise<void>((resolve) => { finish = resolve; }) }));

function panel(): HTMLElement {
  const aside = document.createElement("aside");
  aside.id = "bot-panel";
  aside.setAttribute("role", "dialog");
  aside.tabIndex = -1;
  aside.innerHTML = '<h2 id="bot-settings-title">Scout</h2><button type="button">Close</button>'
    + '<svg><defs><linearGradient id="mascot-grad"></linearGradient></defs></svg><iframe src="about:blank"></iframe>';
  aside.getBoundingClientRect = () => ({ width: 320 }) as DOMRect;
  row.append(document.createElement("main"), aside);
  return aside;
}
const leaving = () => row.querySelectorAll<HTMLElement>("[data-side-panel-leaving]");

beforeEach(() => {
  delete document.documentElement.dataset.reducedMotion;
  row = document.createElement("div");
  document.body.append(row);
  Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true });
  animate.mockClear();
});
afterEach(() => {
  row.remove();
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
  vi.restoreAllMocks();
});

describe("closing a side panel beside the chat", () => {
  it("puts its own element back, inert and unnamed, over the window's edge and slides it out on the compositor", async () => {
    const aside = panel();
    leaveSidePanel(aside);
    aside.remove();
    await Promise.resolve();
    const [left] = leaving();
    expect(left, "the panel itself, not a copy of it").toBe(aside);
    expect(left!.getAttribute("aria-hidden")).toBe("true");
    expect(left!.inert).toBe(true);
    expect(left!.hasAttribute("role")).toBe(false);
    expect(left!.hasAttribute("tabindex")).toBe(false);
    expect([...left!.querySelectorAll("[id]")].map((node) => node.id)).toEqual(["mascot-grad"]);
    expect(left!.querySelector("iframe")).toBeNull();
    expect(left!.id).toBe("");
    expect(left!.style.position, "out of the chat's way at once").toBe("absolute");
    expect(left!.style.width).toBe("320px");
    const [keyframes, options] = animate.mock.calls[0]!;
    expect(keyframes).toEqual([{ transform: "translateX(0)", opacity: 1 }, { transform: "translateX(320px)", opacity: 0 }]);
    expect(options).toEqual(expect.objectContaining({ duration: 200, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }));
    expect(keyframes.flatMap(Object.keys), "nothing that lays the page out again").not.toContain("marginInlineEnd");
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(leaving()).toHaveLength(0);
  });

  it("slides out over the left edge in right-to-left", async () => {
    row.style.direction = "rtl";
    const aside = panel();
    leaveSidePanel(aside);
    aside.remove();
    await Promise.resolve();
    expect(animate.mock.calls[0]![0].at(-1)).toEqual({ transform: "translateX(-320px)", opacity: 0 });
  });

  it("keeps the places the person scrolled to without reading every part of the panel", async () => {
    const aside = panel();
    for (let index = 0; index < 200; index++) aside.append(document.createElement("div"));
    const list = aside.appendChild(document.createElement("div"));
    list.scrollTop = 120;
    const reads = vi.spyOn(Element.prototype, "scrollTop", "get");
    leaveSidePanel(aside, [list]);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(2);
    aside.remove();
    list.scrollTop = 0;
    await Promise.resolve();
    expect(list.scrollTop).toBe(120);
  });

  it("learns which parts were scrolled from the panel's own scrolling", async () => {
    function Panel() {
      const ref = useRef<HTMLElement>(null);
      useSidePanelLeave(ref);
      return createElement("aside", { ref }, createElement("div", { className: "list" }));
    }
    HTMLElement.prototype.getBoundingClientRect = function () { return { width: 320 } as DOMRect; };
    const root = createRoot(row);
    await act(async () => root.render(createElement(Panel)));
    const list = row.querySelector<HTMLElement>(".list")!;
    list.scrollTop = 90;
    list.dispatchEvent(new Event("scroll"));
    const restored: number[] = [];
    const set = vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
      if (this === list) restored.push(value);
    });
    await act(async () => root.render(null));
    expect(restored).toEqual([90]);
    set.mockRestore();
    delete (HTMLElement.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
  });

  it("leaves nothing with reduced motion, or when another bot's panel takes its place", async () => {
    document.documentElement.dataset.reducedMotion = "true";
    const first = panel();
    leaveSidePanel(first);
    first.remove();
    await Promise.resolve();
    expect(leaving()).toHaveLength(0);

    delete document.documentElement.dataset.reducedMotion;
    const second = panel();
    leaveSidePanel(second);
    second.remove();
    row.append(document.createElement("aside"));
    await Promise.resolve();
    expect(leaving()).toHaveLength(0);
    expect(second.isConnected).toBe(false);
    expect(animate).not.toHaveBeenCalled();
  });

  it("gives the room at once to a panel that arrives while the old one is still sliding out", async () => {
    const aside = panel();
    leaveSidePanel(aside);
    aside.remove();
    await Promise.resolve();
    expect(leaving()).toHaveLength(1);
    row.append(document.createElement("aside"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(leaving()).toHaveLength(0);
  });

  it("holds still for the panel it hands off to, and gives it the room the moment it arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      holdSidePanelForHandoff();
      const aside = panel();
      leaveSidePanel(aside);
      aside.remove();
      await Promise.resolve();
      expect(leaving()).toHaveLength(1);
      vi.advanceTimersByTime(1199);
      expect(animate).not.toHaveBeenCalled();
      row.append(document.createElement("aside"));
      await Promise.resolve();
      expect(leaving()).toHaveLength(0);
      vi.advanceTimersByTime(10);
      expect(animate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("slides out after 1.2s when the panel it held for never comes, and holds only the next close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      holdSidePanelForHandoff();
      const held = panel();
      leaveSidePanel(held);
      held.remove();
      await Promise.resolve();
      vi.advanceTimersByTime(1199);
      expect(animate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(animate).toHaveBeenCalledOnce();
      finish();
      await Promise.resolve();
      await Promise.resolve();
      expect(leaving()).toHaveLength(0);

      const next = panel();
      leaveSidePanel(next);
      next.remove();
      await Promise.resolve();
      expect(animate).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a panel that is still in the page alone", async () => {
    const aside = panel();
    leaveSidePanel(aside);
    await Promise.resolve();
    expect(aside.id).toBe("bot-panel");
    expect(aside.hasAttribute("data-side-panel-leaving")).toBe(false);
    expect(animate).not.toHaveBeenCalled();
  });
});

describe("a panel that fills a phone's window, in the team layout", () => {
  let narrow: boolean, resized: Set<() => void>;
  let root: ReturnType<typeof createRoot>;
  function Panel({ name }: { name: string }) {
    const ref = useRef<HTMLElement>(null);
    useSidePanelLeave(ref);
    return createElement("aside", { ref, id: name, tabIndex: -1 });
  }
  /** The app's row: the chat, a part React keeps out of reach by itself, then the panels. */
  const App = ({ panels }: { panels: string[] }) => createElement("div", { id: "row" },
    createElement("main", { id: "chat" }, createElement("button", { id: "opener" })), createElement("nav", { id: "closed", inert: true }),
    ...panels.map((name) => createElement(Panel, { key: name, name })));
  const show = (...panels: string[]) => act(async () => root.render(createElement(App, { panels })));
  const covered = () => [...document.querySelectorAll("[inert]")].map((node) => node.id);
  const resize = (to: boolean) => act(async () => { narrow = to; for (const listener of resized) listener(); });

  beforeEach(async () => {
    narrow = true;
    resized = new Set();
    vi.stubGlobal("matchMedia", () => ({ get matches() { return narrow; }, addEventListener: (_: string, listener: () => void) => resized.add(listener), removeEventListener: (_: string, listener: () => void) => resized.delete(listener) }));
    document.documentElement.dataset.teamLayout = "";
    row.innerHTML = '<button id="list" data-under-panels=""></button><div id="app"></div>';
    root = createRoot(row.querySelector("#app")!);
    await show();
    document.querySelector<HTMLElement>("#opener")!.focus();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    delete document.documentElement.dataset.teamLayout;
    vi.unstubAllGlobals();
  });

  it("takes what it covers out of reach, and gives it and the focus back when it closes", async () => {
    await show("bot");
    expect(covered()).toEqual(["list", "chat", "closed"]);
    document.querySelector<HTMLElement>("#bot")!.focus();
    await show();
    expect(covered(), "what was out of reach before stays so").toEqual(["closed"]);
    expect(document.activeElement?.id).toBe("opener");
  });

  it("gives the chat back when the window widens, and takes the focus out of it when the window narrows", async () => {
    await show("bot");
    await resize(false);
    expect(covered()).toEqual(["closed"]);
    document.querySelector<HTMLElement>("#opener")!.focus();
    await resize(true);
    expect(covered()).toEqual(["list", "chat", "closed"]);
    expect(document.activeElement?.id).toBe("bot");
  });

  it("keeps the chat out of reach until the last panel over it is gone", async () => {
    await show("bot", "work");
    expect(covered()).toEqual(["list", "chat", "closed", "bot"]);
    await show("work");
    expect(covered()).toEqual(["list", "chat", "closed"]);
    await show();
    expect(covered()).toEqual(["closed"]);
  });

  it("covers a chat that is drawn anew under it", async () => {
    await show("bot");
    await act(async () => { document.querySelector("#row")!.prepend(Object.assign(document.createElement("main"), { id: "next" })); await new Promise((done) => setTimeout(done, 0)); });
    expect(covered()).toContain("next");
    document.querySelector("#next")!.remove();
  });

  it("changes nothing while the team keeps the layout off", async () => {
    delete document.documentElement.dataset.teamLayout;
    await show("bot");
    expect(covered()).toEqual(["closed"]);
  });
});

describe("the panel's way in", () => {
  it("slides in at its full width from md up, floating or beside the chat, and holds still with reduced motion", () => {
    for (const overlay of [false, true]) {
      const cls = sidePanelCls(overlay, "bot");
      expect(cls).toContain("md:animate-panel-beside-in");
      expect(cls).toContain("md:w-(--side-panel-w)");
      expect(cls).toContain("[--side-panel-w:370px]");
      expect(cls).toContain("motion-reduce:animate-none");
    }
    expect(sidePanelCls(false, "room")).toContain("[--side-panel-w:320px]");
    expect(sidePanelCls(false, "advanced")).toContain("[--side-panel-w:min(420px,42vw)]");
    expect(sidePanelCls(false, "bot"), "beside the chat it comes from the left in right-to-left").toContain("rtl:[--side-panel-toward:-1]");
    expect(sidePanelCls(true, "bot"), "a floating panel is pinned right in both directions").not.toContain("--side-panel-toward");
  });

  it("draws Simple's panels flat beside the chat, and Advanced's or a floating one raised", () => {
    for (const kind of ["bot", "room"] as const) {
      expect(sidePanelCls(false, kind)).toContain("bg-app");
      expect(sidePanelCls(false, kind)).not.toContain("bg-panel");
      expect(sidePanelCls(true, kind)).toContain("bg-panel");
    }
    expect(sidePanelCls(false, "advanced")).toContain("bg-panel");
    expect(sidePanelCls(true, "advanced")).toContain("bg-panel");
  });

  it("moves only on the compositor", () => {
    const css = readFileSync(join(process.cwd(), "src", "styles.css"), "utf8");
    const frames = css.match(/@keyframes panel-beside-in \{([^}]*\})*?\s*\}/)?.[0] ?? "";
    expect(frames).toContain("translateX(calc(var(--side-panel-toward, 1) * var(--side-panel-w)))");
    expect(frames).not.toMatch(/margin|width|inset/);
  });
});
