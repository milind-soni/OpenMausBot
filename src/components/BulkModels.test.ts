// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import BulkModels from "./BulkModels";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/api", () => ({ api: fixture.api }));
vi.mock("@/state/store-select", () => ({
  sameFields: Object.is, useStoreSource: () => ({ dispatch: fixture.dispatch, getState: () => ({ bots: [] }) }), useStoreSelector: () => ({
    bots: ["Ada", "Ben", "Cam"].map((name, index) => ({ id: name, name, section: index === 2 ? "Art" : "Sales",
      modelSelection: { instanceId: "one", model: "m" } })),
    instances: ["one", "two"].map(instanceId => ({ instanceId, displayName: instanceId, snapshot: { state: "available" },
      models: { default: "m", options: [{ id: "m", label: "Model M" }] }, capabilities: { effortLevels: ["high"] } })),
  }),
}));

it("applies a saved account and effort to the filtered selection, then undoes only successes", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const button = (text: string) => Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === text)!;
  const pick = (index: number, value: string) => act(() => {
    const control = document.querySelectorAll("select")[index]!;
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const click = async (label: string) => act(async () => { button(label).click(); });
  try {
    localStorage.setItem("omb.bulkModel.presets.v1", JSON.stringify([{ name: "Deep", selection: { instanceId: "two", model: "m", effort: "high" } }]));
    act(() => root.render(createElement(BulkModels, { onClose: vi.fn() })));
    pick(0, "Sales");
    pick(1, "one");
    await click("Select all");
    await click("Deep");
    await click("Review");
    expect(fixture.api).not.toHaveBeenCalled();
    fixture.api.mockResolvedValueOnce({ bot: { id: "Ada" }, undo: "receipt" }).mockRejectedValueOnce(new Error("Busy"));
    await click("Apply to 2 bots");
    expect(fixture.api).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fixture.api.mock.calls[0]![1].body)).toMatchObject({
      sync: false, selection: { instanceId: "two", model: "m", effort: "high" },
    });
    expect(document.body.textContent).toContain("Busy");
    fixture.api.mockResolvedValueOnce({ bot: { id: "Ada" } });
    await click("Undo");
    expect(fixture.api).toHaveBeenCalledTimes(3);
    expect(fixture.api).toHaveBeenLastCalledWith("/api/bots/Ada/bulk-model", { method: "POST", timeoutMs: 30000, body: '{"undo":"receipt"}' });
    expect(document.body.textContent).toContain("Restored");
  } finally {
    act(() => root.unmount());
    localStorage.removeItem("omb.bulkModel.presets.v1");
  }
});

it("checks for recovery on reopen and waits for explicit Undo", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fixture.api.mockReset();
  const root = createRoot(document.createElement("div"));
  const click = async (label: string) => act(async () => {
    Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === label)!.click();
  });
  try {
    act(() => root.render(createElement(BulkModels, { botId: "Ada", onClose: vi.fn() })));
    fixture.api.mockResolvedValueOnce({ undo: "saved" });
    await click("Review last changes");
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fixture.api.mock.calls[0]![1].body)).toEqual({ recover: true });
    fixture.api.mockResolvedValueOnce({ bot: { id: "Ada" } });
    await click("Undo");
    expect(JSON.parse(fixture.api.mock.calls[1]![1].body)).toEqual({ undo: "saved" });
    expect(document.body.textContent).toContain("Restored");
  } finally {
    act(() => root.unmount());
  }
});

it("distinguishes a malformed recovery reply from no saved change", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fixture.api.mockReset().mockResolvedValueOnce({}).mockResolvedValueOnce({ undo: null }).mockResolvedValueOnce({ undo: null });
  const root = createRoot(document.createElement("div"));
  const click = async (label: string) => act(async () => {
    Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === label)!.click();
  });
  try {
    act(() => root.render(createElement(BulkModels, { onClose: vi.fn() })));
    await click("Select all");
    await click("Review last changes");
    const rows = document.querySelectorAll('[role="status"] li');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).not.toContain("Nothing to undo");
    expect(rows[1]!.textContent).toContain("Nothing to undo");
  } finally {
    act(() => root.unmount());
  }
});

it("explains how to check a timed-out change and continues with the remaining bots", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fixture.api.mockReset().mockRejectedValueOnce(new DOMException("Expired", "TimeoutError"))
    .mockResolvedValueOnce({ bot: { id: "Ben" }, undo: "saved" })
    .mockRejectedValueOnce(new Error("Busy"));
  const root = createRoot(document.createElement("div"));
  const click = async (label: string) => act(async () => {
    Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === label)!.click();
  });
  try {
    act(() => root.render(createElement(BulkModels, { botId: "Ada", onClose: vi.fn() })));
    await click("Select all");
    await click("Review");
    await click("Apply to 3 bots");
    const rows = document.querySelectorAll('[role="status"] li');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain("The change may have applied");
    expect(rows[0]!.textContent).toContain("Review last changes");
    expect(rows[1]!.textContent).toContain("Saved");
    expect(rows[2]!.textContent).toContain("Busy");
  } finally {
    act(() => root.unmount());
  }
});
