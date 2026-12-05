import { expect, it } from "vitest";

import type { ProviderInstance } from "./contracts.ts";
import { botForInitialMedia, modelAcceptsImageInput, selectionForInitialMedia } from "./image-model-route.ts";

const text = { instanceId: "text", model: "general" };
const image = { instanceId: "vision", model: "image-specialist", effort: "high" as const };

it("keeps the text route for text turns and for turns without an image override", () => {
  expect(selectionForInitialMedia({ modelSelection: text }, true)).toBe(text);
  expect(selectionForInitialMedia({ modelSelection: text, imageModelSelection: image }, false)).toBe(text);
});

it("uses the image route only when initial media is present", () => {
  expect(selectionForInitialMedia({ modelSelection: text, imageModelSelection: image }, true)).toBe(image);
});

it("clones the image selection without changing the bot's text model", () => {
  const bot = { modelSelection: text, imageModelSelection: image, name: "Scout" };
  const routed = botForInitialMedia(bot, true);
  expect(routed).not.toBe(bot);
  expect(routed.modelSelection).toEqual(image);
  expect(routed.modelSelection).not.toBe(image);
  expect(bot.modelSelection).toBe(text);
  expect(botForInitialMedia(bot, false)).toBe(bot);
});

it("rejects a saved image model the provider catalog no longer lists", () => {
  const instance = (options: ProviderInstance["models"]["options"], nativeImageInput = true) => ({
    adapter: { capabilities: { nativeImageInput } },
    models: { options },
  }) as unknown as ProviderInstance;
  expect(modelAcceptsImageInput(instance([{ id: "vision", label: "Vision" }]), "vision")).toBe(true);
  expect(modelAcceptsImageInput(instance([{ id: "vision", label: "Vision", local: { vision: false } }]), "vision")).toBe(false);
  expect(modelAcceptsImageInput(instance([{ id: "other", label: "Other" }]), "vision")).toBe(false);
  expect(modelAcceptsImageInput(instance([{ id: "vision", label: "Vision" }], false), "vision")).toBe(false);
});
