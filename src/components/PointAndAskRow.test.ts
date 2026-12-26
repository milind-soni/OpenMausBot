// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointAndAskState } from "../../shared/point-and-ask";
import { setLocale } from "@/lib/i18n";
import { PointAndAskRow } from "./PointAndAskRow";

let current: PointAndAskState;
let bridge: { state: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
let host: HTMLDivElement;
let root: Root;

const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const show = async () => { await act(async () => { root.render(createElement(PointAndAskRow)); }); await settle(); };
const toggle = () => host.querySelector<HTMLButtonElement>("[data-point-and-ask]")!;

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  current = { available: true, enabled: true, accessibility: true };
  bridge = { state: vi.fn(async () => current), set: vi.fn(async (enabled: boolean) => (current = { ...current, enabled })) };
  (window as unknown as { ogb: unknown }).ogb = { pointAndAsk: bridge };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  delete (window as unknown as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

describe("PointAndAskRow", () => {
  it("is not shown without the bridge (not a Mac, not this computer's page) or where it is unavailable", async () => {
    (window as unknown as { ogb: unknown }).ogb = {};
    await show();
    expect(host.textContent).toBe("");
    current = { ...current, available: false };
    (window as unknown as { ogb: unknown }).ogb = { pointAndAsk: bridge };
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await show();
    expect(host.textContent).toBe("");
  });

  it("is not offered until features.pointAndAsk is on", async () => {
    current = { ...current, enabled: false };
    await show();
    expect(host.textContent).toBe("");
  });

  it("turns Show and tell off and on again through the bridge, staying listed meanwhile", async () => {
    await show();
    expect(host.textContent).toContain("Show and tell");
    expect(host.textContent).toContain("Hold ⌃⌥ and point at anything on this Mac");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await act(async () => { toggle().click(); });
    await settle();
    expect(bridge.set).toHaveBeenCalledWith(false);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await act(async () => { toggle().click(); });
    await settle();
    expect(bridge.set).toHaveBeenLastCalledWith(true);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("says so when the switch could not be saved", async () => {
    bridge.set.mockRejectedValueOnce(new Error("down"));
    await show();
    await act(async () => { toggle().click(); });
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not change this. Try again.");
  });
});

it("lets the paired Mac opt in without automatically enabling capture", async () => {
  current = { ...current, enabled: false, paired: true };
  await show();
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  expect(bridge.set).not.toHaveBeenCalled();
});

it("keeps the original selection across repeated Show and tell changes", async () => {
  const pointScope = "b".repeat(64);
  current = { ...current, paired: true, pointScope };
  await show();
  await act(async () => { toggle().click(); });
  await act(async () => { toggle().click(); });
  expect(bridge.set.mock.calls).toEqual([[false, pointScope], [true, pointScope]]);
});

it.each(["missing", "unavailable", "rejected"])("keeps the remote Mac row read-only when the bridge is %s", async (condition) => {
  if (condition === "missing") (window as unknown as { ogb: unknown }).ogb = {};
  if (condition === "unavailable") current = { ...current, available: false };
  if (condition === "rejected") bridge.state.mockRejectedValueOnce(new Error("offline"));
  await act(async () => { root.render(createElement(PointAndAskRow, { remoteMac: true })); });
  expect(host.textContent).toContain("Show and tell");
  expect(host.textContent).toContain("This Mac can’t change this shortcut over the current connection.");
  expect(host.querySelector("button, select")).toBeNull();
  expect(bridge.set).not.toHaveBeenCalled();
});
