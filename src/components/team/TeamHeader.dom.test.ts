// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => ({ windowChrome: "none", windowFrame: false as boolean | undefined }));
vi.mock("../DesktopCapabilities", async (original) => ({
  ...await original<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { ...desktop }, ready: true }),
}));

const { TeamHeader } = await import("./TeamHeader");

let host: HTMLDivElement, root: Root;
let sizes: { start: number; end: number; right: number };
const draw = async () => {
  await act(async () => root.render(createElement(TeamHeader, { start: createElement("i", { id: "start" }), end: createElement("i", { id: "end" }), children: createElement("b", null, "Name") })));
  const style = host.querySelector("header")!.style;
  return { side: style.getPropertyValue("--header-side"), clear: style.getPropertyValue("--header-clear") };
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 1280);
  sizes = { start: 0, end: 73, right: 1280 };
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.querySelector(":scope > #start") ? sizes.start : this.querySelector(":scope > #end") ? sizes.end : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ right: sizes.right }) as DOMRect);
  Object.assign(desktop, { windowChrome: "none", windowFrame: false });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a team screen's header", () => {
  it("gives both sides the width of the wider one, and never less than a button's", async () => {
    expect(await draw()).toEqual({ side: "73px", clear: "0px" });
    await act(async () => root.unmount());
    root = createRoot(host);
    sizes = { start: 90, end: 0, right: 1280 };
    expect((await draw()).side).toBe("90px");
    await act(async () => root.unmount());
    root = createRoot(host);
    sizes = { start: 0, end: 0, right: 1280 };
    expect((await draw()).side).toBe("40px");
  });

  it("keeps clear of the Windows caption buttons over an unframed window, on both sides", async () => {
    desktop.windowChrome = "win-caption";
    expect(await draw()).toEqual({ side: "213px", clear: "140px" });
  });

  it("keeps clear of them only as far as they reach over it, with a panel open beside the chat", async () => {
    desktop.windowChrome = "win-caption";
    sizes.right = 900;
    expect(await draw()).toEqual({ side: "73px", clear: "0px" });
  });

  it.each([["win-caption", true], ["win-caption", undefined], ["mac-inset", false]] as const)("makes no room for them with %s and the frame %s", async (windowChrome, windowFrame) => {
    Object.assign(desktop, { windowChrome, windowFrame });
    expect((await draw()).clear).toBe("0px");
  });
});
