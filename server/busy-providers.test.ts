import { describe, expect, it } from "vitest";

import { busyProviderSelections, type BusyProviderDeps } from "./busy-providers.ts";

function deps(overrides: Partial<BusyProviderDeps> = {}): BusyProviderDeps {
  return {
    store: {
      bots: [{ id: "b", name: "B", busy: true, modelSelection: { instanceId: "primary", model: "m" } }],
      tasks: () => [],
    } as unknown as BusyProviderDeps["store"],
    threadBusy: () => false,
    botForThread: () => null,
    groupTurnsForBot: () => [],
    runningInstanceId: () => undefined,
    ...overrides,
  };
}

describe("busyProviderSelections", () => {
  it("reports every concurrent room turn's engine, not only the first", () => {
    const selections = busyProviderSelections(deps({
      groupTurnsForBot: () => [{ threadId: "room-1" }, { threadId: "room-2" }],
      runningInstanceId: (_botId, threadId) => threadId === "room-1" ? "backup" : "primary",
    }));
    expect(selections.map(({ selection }) => selection.instanceId)).toEqual(["backup", "primary"]);
  });

  it("falls back to the bot selection when it is busy with no tracked turn", () => {
    const selections = busyProviderSelections(deps());
    expect(selections.map(({ selection }) => selection.instanceId)).toEqual(["primary"]);
  });
});
