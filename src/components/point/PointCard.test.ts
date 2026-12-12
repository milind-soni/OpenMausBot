// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointCardView } from "../../../shared/point-and-ask";
import { setLocale } from "@/lib/i18n";
import { PointCard, pointBot, pointPlaceholder } from "./PointCard";

const VIEW: PointCardView = { app: { name: "Notes" }, label: "Save", role: "AXButton", rect: { x: 1, y: 2, width: 3, height: 4 }, source: "accessibility", windowTitle: null, side: "right" };
let host: HTMLDivElement;
let root: Root;
let show: (view: PointCardView) => void;
let close: ReturnType<typeof vi.fn<() => void>>;

const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ bots: [{ id: "a", name: "Ada" }, { id: "m", name: "MausBot", chiefOfStaff: true }] }), { status: 200 })));
  close = vi.fn<() => void>();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

describe("the Point and ask input", () => {
  it("names what was pointed at", () => {
    expect(pointPlaceholder(VIEW)).toBe("Ask about “Save”…");
    expect(pointPlaceholder({ ...VIEW, label: "" })).toBe("Ask about Notes…");
    expect(pointPlaceholder({ label: "", app: null })).toBe("Ask about this…");
    expect(pointPlaceholder(null)).toBe("Ask about this…");
  });

  it("goes to MausBot", () => {
    expect(pointBot([{ id: "a" }, { id: "m", chiefOfStaff: true }])?.id).toBe("m");
    expect(pointBot([{ id: "t", defaultBot: { person: "ada@example.com" } }, { id: "d", defaultBot: {} }])?.id).toBe("d");
    expect(pointBot([{ id: "a" }])).toBeNull();
  });

  it("opens empty for each point, asks the server which bot, and closes on Escape without sending", async () => {
    await act(async () => { root.render(createElement(PointCard, { bridge: { onShow: (callback: (view: PointCardView) => void) => { show = callback; return () => {}; }, close: () => { close(); } } })); });
    await act(async () => { show(VIEW); });
    await settle();
    const input = host.querySelector("input")!;
    expect(input.placeholder).toBe("Ask about “Save”…");
    expect(host.querySelector("[data-point-bot]")?.textContent).toBe("to MausBot");
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("/api/bots?messages=0");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(close).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.every(([path]) => !String(path).includes("/messages"))).toBe(true);
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
