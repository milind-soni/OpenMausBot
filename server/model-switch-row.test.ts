import { expect, it } from "vitest";
import { modelSwitchFor } from "./model-switch-row.ts";

const a = { instanceId: "one", model: "A" };
const b = { instanceId: "one", model: "B" };
const first = { id: "1", role: "bot", kind: "text", ranOn: a } as const;
const last = { id: "2", role: "bot", kind: "text" } as const;
const path = () => [first, last];

it("uses only previous successful replies on the edited branch", () => {
  const branch = () => [first, { ...last, role: "user" as const, ranOn: b }, last, { ...first, ranOn: b }];
  expect(modelSwitchFor(branch, last.id, b)).toEqual({ ranOn: b, modelSwitch: { from: a, to: b } });
  expect(modelSwitchFor(branch, "off-path", b)).toEqual({});
});

it("uses the model that finished after quick routing or refusal", () => {
  expect(modelSwitchFor(path, last.id, a, "B").modelSwitch).toEqual({ from: a, to: b });
  expect(modelSwitchFor(path, last.id, a)).toEqual({ ranOn: a });
  expect(modelSwitchFor(path, last.id, a, undefined, "two").modelSwitch?.to.instanceId).toBe("two");
});

it("does not show a handoff for an initial, failed or internal turn", () => {
  expect(modelSwitchFor(() => [last], last.id, a)).toEqual({ ranOn: a });
  expect(modelSwitchFor(path, last.id)).toEqual({});
});
