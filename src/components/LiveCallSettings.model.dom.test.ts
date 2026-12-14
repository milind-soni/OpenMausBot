// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fx = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  api: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return {
    ...actual,
    api: (...args: unknown[]) => fx.api(...args),
    useStore: () => ({ state: { ...actual.initialState, config: fx.config }, dispatch: fx.dispatch }),
  };
});

const { LiveCallSettings } = await import("./LiveCallSettings");

let host: HTMLDivElement;
let root: Root;
const openAi = { configured: true, keySource: "openai", voice: "cedar", readTypedReplies: true, idleMinutes: 5 };

function labeledSelect(name: string): HTMLSelectElement | null {
  for (const label of host.querySelectorAll("label")) {
    if (label.querySelector(":scope > span")?.textContent !== name) continue;
    const select = label.querySelector("select");
    if (select) return select;
  }
  return null;
}

beforeEach(() => {
  setLocale("en");
  fx.api.mockReset();
  fx.dispatch.mockReset();
  fx.api.mockResolvedValue({ live: openAi });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("Call settings for the built-in OpenAI model", () => {
  it("offers gpt-live-1 and gpt-live-1.1 beside the voice, and saves only the model", async () => {
    fx.config = { live: openAi };
    flushSync(() => root.render(createElement(LiveCallSettings, { onClose: vi.fn() })));
    const model = labeledSelect("Model");
    const voice = labeledSelect("Voice");
    expect(model?.value).toBe("gpt-live-1");
    expect([...model!.options].map((option) => option.value)).toEqual(["gpt-live-1", "gpt-live-1.1"]);
    expect(voice?.value).toBe("cedar");
    model!.value = "gpt-live-1.1";
    flushSync(() => model!.dispatchEvent(new Event("change", { bubbles: true })));
    await vi.waitFor(() => expect(fx.api).toHaveBeenCalledWith("/api/live/settings", {
      method: "PATCH", body: JSON.stringify({ openaiModel: "gpt-live-1.1" }),
    }));
    expect(voice?.value).toBe("cedar");
    model!.value = "gpt-live-1";
    flushSync(() => model!.dispatchEvent(new Event("change", { bubbles: true })));
    await vi.waitFor(() => expect(fx.api).toHaveBeenLastCalledWith("/api/live/settings", {
      method: "PATCH", body: JSON.stringify({ openaiModel: "gpt-live-1" }),
    }));
  });

  it("keeps an explicit choice selected, and hides the list for another service", () => {
    fx.config = { live: { ...openAi, openaiModel: "gpt-live-1.1" } };
    flushSync(() => root.render(createElement(LiveCallSettings, { onClose: vi.fn() })));
    expect(labeledSelect("Model")?.value).toBe("gpt-live-1.1");
    for (const provider of ["azure", "custom", "fish", "gemini", "elevenlabs", "codex"]) {
      fx.config = { live: { ...openAi, provider } };
      flushSync(() => root.render(createElement(LiveCallSettings, { key: provider, onClose: vi.fn() })));
      expect(labeledSelect("Model"), provider).toBeNull();
    }
  });

  it("follows a bot's own Live service, not the workspace one", () => {
    const bot = { id: "b1", name: "Ada", liveOverride: { provider: "openai" as const } };
    for (const provider of ["fish", "elevenlabs", "custom"]) {
      fx.config = { live: { ...openAi, provider } };
      flushSync(() => root.render(createElement(LiveCallSettings, { key: provider, bot, onClose: vi.fn() })));
      expect(labeledSelect("Model"), provider).not.toBeNull();
    }
    fx.config = { live: openAi };
    flushSync(() => root.render(createElement(LiveCallSettings, { key: "fish-bot", bot: { id: "b2", name: "Bo", liveOverride: { provider: "fish" as const, fishAgentId: "agent_9" } }, onClose: vi.fn() })));
    expect(labeledSelect("Model")).toBeNull();
  });
});
