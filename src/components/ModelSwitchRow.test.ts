import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { InstanceInfo, Message } from "@/state/store";
import { ModelSwitchLine } from "./ModelSwitchRow";

const instances = [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { options: [{ id: "opus-5-5", label: "Opus 5.5" }] } }] as unknown as InstanceInfo[];
const message: Message = { id: "m", role: "bot", kind: "text", at: 1,
  modelSwitch: { from: { instanceId: "gone", model: "4-neon" }, to: { instanceId: "claude", model: "opus-5-5" } },
  text: "Answer" };

it("names both models, the removed engine's by its stored id", () => {
  const html = renderToStaticMarkup(createElement(ModelSwitchLine, { message, instances }));
  expect(html).toContain("Context handoff");
  expect(html).toMatch(/4-neon.*Opus 5\.5/s);
  expect(html).toContain('aria-label="Context handoff: 4-neon → Opus 5.5"');
  expect(html).toContain('role="status" aria-live="polite"');
  expect(html).toContain('title="Opus 5.5"');
});

it("leaves the provider's word to its mark and keeps the full name for the tooltip and a screen reader", () => {
  const claude = [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
    models: { options: [{ id: "sonnet-5-5", label: "Claude Sonnet 5.5" }, { id: "opus-5-6", label: "Claude Opus 5.6" }] } }] as unknown as InstanceInfo[];
  const change = { from: { instanceId: "claude", model: "sonnet-5-5" }, to: { instanceId: "claude", model: "opus-5-6" } };
  const html = renderToStaticMarkup(createElement(ModelSwitchLine, { message: { ...message, modelSwitch: change }, instances: claude }));
  expect(html).toContain('title="Claude Sonnet 5.5">Sonnet 5.5</span>');
  expect(html).toContain('title="Claude Opus 5.6">Opus 5.6</span>');
  expect(html).toContain('aria-label="Context handoff: Claude Sonnet 5.5 → Claude Opus 5.6"');
});
