import { describe, expect, it } from "vitest";

import { chooseImageRoute } from "./image-route-turn.ts";
import { imageRouteChoice, type ImageRouteEngine } from "./image-route.ts";
import type { ModelSelection } from "./contracts.ts";

const primary: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const image: ModelSelection = { instanceId: "codex", model: "gpt-6" };
const engines: Record<string, ImageRouteEngine> = {
  claude: { driverKind: "claudeAgent", capabilities: { sessionModelSwitch: "unsupported", images: true, nativeImageInput: true } },
  codex: { driverKind: "codex", capabilities: { sessionModelSwitch: "unsupported", images: true, nativeImageInput: true } },
  text: { driverKind: "claudeAgent", capabilities: { sessionModelSwitch: "unsupported", images: true } },
};
const input = (overrides: Partial<Parameters<typeof imageRouteChoice>[0]> = {}) => ({
  bot: { modelSelection: primary, imageModelSelection: image },
  task: {},
  images: 1,
  engine: (id: string) => engines[id],
  supportsApproval: () => true,
  compatible: () => true,
  ...overrides,
});

describe("image route choice", () => {
  it.each([
    { extraToolOn: image.instanceId, selection: image, fallback: false },
    { extraToolOn: primary.instanceId, selection: primary, fallback: true },
  ])("keeps the primary's required tools when only $extraToolOn has a browser", ({ extraToolOn, selection, fallback }) => {
    const host = {
      engine: (id: string) => id === extraToolOn
        ? { ...engines[id], capabilities: { ...engines[id].capabilities, browserMcp: true } }
        : engines[id],
      changing: () => false,
      refusal: () => null,
    };
    expect(chooseImageRoute(input().bot, {}, 1, host, "ask")).toEqual({ selection, fallback });
  });

  it("uses the route only for an image turn that follows the bot's model", () => {
    expect(imageRouteChoice(input())).toEqual({ kind: "route", selection: image });
    expect(imageRouteChoice(input({ images: 0 }))).toEqual({ kind: "none" });
    expect(imageRouteChoice(input({ task: { modelSelection: primary } }))).toEqual({ kind: "none" });
    expect(imageRouteChoice(input({ bot: { modelSelection: primary } }))).toEqual({ kind: "none" });
  });

  it("checks the selected model on both sides of a fallback", () => {
    const local = { id: image.model, local: { vision: false } };
    const engine = (id: string) => id === image.instanceId ? { ...engines.codex, models: [local] } : engines[id];
    expect(imageRouteChoice(input({ engine })).kind).toBe("fallback");
    const text = { id: primary.model, imageInput: false as const };
    expect(imageRouteChoice(input({ engine: (id) => id === primary.instanceId
      ? { ...engines.claude, models: [text] } : engine(id) })).kind).toBe("refuse");
    expect(imageRouteChoice(input({ engine: (id) => id === image.instanceId
      ? { ...engines.codex, models: [{ id: image.model }] } : engines[id] })).kind).toBe("route");
  });

  it("treats a route equal to the main model as none", () => {
    expect(imageRouteChoice(input({ bot: { modelSelection: primary, imageModelSelection: { ...primary } } }))).toEqual({ kind: "none" });
  });

  it("falls back to a main model that can receive images", () => {
    expect(imageRouteChoice(input({ engine: (id) => id === "codex" ? undefined : engines[id] }))).toEqual({
      kind: "fallback", selection: primary, reason: "its engine is unavailable",
    });
    expect(imageRouteChoice(input({ engine: (id) => id === "codex" ? { ...engines.codex, available: false } : engines[id] }))).toEqual({
      kind: "fallback", selection: primary, reason: "its engine is unavailable",
    });
    expect(imageRouteChoice(input({ engine: (id) => id === "codex" ? { ...engines.codex, models: [{ id: "gpt-7" }] } : engines[id] }))).toEqual({
      kind: "fallback", selection: primary, reason: "its model is no longer offered",
    });
    expect(imageRouteChoice(input({ engine: (id) => id === "codex" ? engines.text : engines[id] }))).toEqual({
      kind: "fallback", selection: primary, reason: "it does not receive images",
    });
    expect(imageRouteChoice(input({ supportsApproval: () => false }))).toEqual({
      kind: "fallback", selection: primary, reason: "it does not support this bot's approval level",
    });
    expect(imageRouteChoice(input({ compatible: () => false }))).toEqual({
      kind: "fallback", selection: primary, reason: "it cannot use this bot's project folder or tools",
    });
  });

  it("refuses when neither model can receive images", () => {
    const choice = imageRouteChoice(input({
      engine: (id) => id === "codex" ? engines.text : id === "claude" ? { ...engines.claude, capabilities: { sessionModelSwitch: "unsupported", images: true } } : undefined,
    }));
    expect(choice).toEqual({
      kind: "refuse",
      reason: "The image model cannot take this turn (it does not receive images), and the main model cannot receive images.",
    });
  });
});
