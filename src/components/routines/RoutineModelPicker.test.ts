// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { initialState, type Bot, type InstanceInfo } from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";

vi.mock("../Select", () => ({ Select: "select" }));

const renders = vi.hoisted(() => ({ model: 0 }));
vi.mock("../ModelPicker", async () => {
  const { createElement } = await import("react");
  const { useStoreSelector, useStoreDispatch } = await import("@/state/store-select");
  const { useStoreRef } = await import("@/state/store-ref");
  return {
    ModelPicker: ({ bot }: { bot: Bot }) => {
      const count = useStoreSelector(state => state.instances.length);
      const dispatch = useStoreDispatch(), ref = useStoreRef();
      renders.model++;
      return createElement("button", { "data-model-fixture": true, onClick: () => {
        // The imperative view sees the same current, scoped state as the selector.
        dispatch({ type: "setModel", botId: bot.id, selection: { instanceId: "fixture", model: `models-${ref.state().instances.length}` } });
      } }, `models-${count}`);
    },
    EffortRow: () => null,
  };
});

const { RoutineModelPicker } = await import("./RoutineModelPicker");
const bot: Bot = {
  id: "routine-bot", threadId: "routine-thread", name: "Fixture", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fixture", model: "default" },
};

it("reads refreshed model data selectively through the draft source and never dispatches a live model edit", () => {
  renders.model = 0;
  let state = { ...initialState, bots: [bot] };
  const listeners = new Set<() => void>();
  const parent: StoreSource = {
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {},
  };
  const change = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(createElement(StoreSourceContext.Provider, { value: parent },
      createElement(RoutineModelPicker, { bot, value: bot.modelSelection, onChange: change }))));
    const initialRenders = renders.model;
    flushSync(() => { state = { ...state }; for (const listener of listeners) listener(); });
    expect(renders.model).toBe(initialRenders);
    flushSync(() => { state = { ...state, instances: [{} as InstanceInfo] }; for (const listener of listeners) listener(); });
    expect(host.querySelector("[data-model-fixture]")?.textContent).toBe("models-1");
    flushSync(() => (host.querySelector("[data-model-fixture]") as HTMLButtonElement).click());
    expect(change).toHaveBeenCalledWith({ instanceId: "fixture", model: "models-1" });
    expect(parent.dispatch).not.toHaveBeenCalled();
    expect(state.bots[0].modelSelection).toEqual(bot.modelSelection);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

it("copies the bot model into a specific routine without copying Persistent effort", () => {
  const source: Bot = { ...bot, modelSelection: { ...bot.modelSelection, effort: "persistent" } };
  const change = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const parent: StoreSource = {
      getState: () => initialState, subscribe: () => () => {}, dispatch: vi.fn(),
      flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {},
    };
    flushSync(() => root.render(createElement(StoreSourceContext.Provider, { value: parent },
      createElement(RoutineModelPicker, { bot: source, value: null, onChange: change }))));
    const select = host.querySelector("select")!;
    select.value = "specific";
    flushSync(() => select.dispatchEvent(new Event("change", { bubbles: true })));
    expect(change).toHaveBeenCalledWith(bot.modelSelection);
    expect(source.modelSelection.effort).toBe("persistent");
  } finally {
    flushSync(() => root.unmount());
  }
});
