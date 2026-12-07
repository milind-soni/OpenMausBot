// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body: unknown }>, shown: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: async (path: string, init?: RequestInit) => {
    fixture.calls.push({ path, body: JSON.parse(String(init?.body)) });
    return { instances: [] };
  },
}));
vi.mock("@/state/use-show-instances", () => ({ useShowInstances: () => fixture.shown }));

const { EngineModelChoices } = await import("./EngineModelChoices");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

const claude = (hiddenModels?: string[]): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", authenticated: true },
  models: { default: "fable-5-2", options: [{ id: "fable-5-2", label: "Fable 5.2" }, { id: "opus-5-5", label: "Opus 5.5" }, { id: "opus-4-1", label: "Opus 4.1" }, { id: "mine", label: "Mine", custom: true }] },
  ...(hiddenModels ? { hiddenModels } : {}),
} as InstanceInfo);

async function render(instance: InstanceInfo) {
  await act(async () => root.render(createElement(EngineModelChoices, { instance })));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-engine-models] button")!.click());
}
const boxes = () => [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
const labels = () => [...host.querySelectorAll("label")].map((label) => label.textContent);

beforeEach(() => {
  fixture.calls.length = 0;
  fixture.shown.mockReset().mockResolvedValue(undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("Settings → a provider's models in the picker", () => {
  it("lists the provider's own models, ticked unless hidden, and says how many are shown", async () => {
    await render(claude(["opus-4-1"]));
    expect(host.querySelector("[data-engine-models] button")!.textContent).toBe("Models in the picker: 2 of 3");
    expect(labels()).toEqual(["Fable 5.2", "Opus 5.5", "Opus 4.1"]);
    expect(boxes().map((box) => box.checked)).toEqual([true, true, false]);
  });

  it("saves the hidden list on each change, and shows the answer", async () => {
    await render(claude(["opus-4-1"]));
    await act(async () => boxes()[1]!.click());
    expect(fixture.calls).toEqual([{ path: "/api/instances/claude", body: { hiddenModels: ["opus-4-1", "opus-5-5"] } }]);
    expect(fixture.shown).toHaveBeenCalledWith({ instances: [] });
    await act(async () => root.render(createElement(EngineModelChoices, { instance: claude(["opus-4-1", "opus-5-5"]) })));
    await act(async () => boxes()[2]!.click());
    expect(fixture.calls.at(-1)).toEqual({ path: "/api/instances/claude", body: { hiddenModels: ["opus-5-5"] } });
  });

  it("never lets the last shown model go", async () => {
    await render(claude(["opus-5-5", "opus-4-1"]));
    expect(boxes().map((box) => box.disabled)).toEqual([true, false, false]);
  });

  it("is not offered for a provider with a single model", async () => {
    const single = { ...claude(), models: { default: "a", options: [{ id: "a", label: "A" }] } } as InstanceInfo;
    await act(async () => root.render(createElement(EngineModelChoices, { instance: single })));
    expect(host.querySelector("[data-engine-models]")).toBeNull();
  });
});
