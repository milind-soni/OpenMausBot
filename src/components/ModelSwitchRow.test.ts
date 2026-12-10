import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { InstanceInfo, Message } from "@/state/store";
import { ModelSwitchLine } from "./ModelSwitchRow";

const instances = [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { options: [{ id: "opus-5-5", label: "Opus 5.5" }] } }] as unknown as InstanceInfo[];
const message: Message = { id: "m", role: "bot", kind: "activity", at: 1,
  modelSwitch: { from: { instanceId: "gone", model: "4-neon" }, to: { instanceId: "claude", model: "opus-5-5" } },
  tool: { name: "notice: Context handoff: 4-neon → Opus 5.5", ok: true } };

it("names both models, the removed engine's by its stored id", () => {
  const html = renderToStaticMarkup(createElement(ModelSwitchLine, { message, instances }));
  expect(html).toContain("Context handoff");
  expect(html).toMatch(/4-neon.*Opus 5\.5/s);
  expect(html).toContain('aria-label="Context handoff: 4-neon → Opus 5.5"');
});

it("is a status line, never a tool step", async () => {
  const { isStatusActivity, isToolStep } = await import("@/lib/activity-runs");
  expect(isStatusActivity(message)).toBe(true);
  expect(isToolStep(message)).toBe(false);
});
