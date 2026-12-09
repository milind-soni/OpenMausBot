// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  config: { tts: { configured: false, provider: "elevenlabs", voice: "" } } as Record<string, unknown>,
}));

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: vi.fn() }),
}));

vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => true,
}));

const { VoiceSettings } = await import("./VoiceSettings");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: Bot = {
  id: "pepper", threadId: "t", name: "pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, messages: [], modelSelection: { instanceId: "codex", model: "m" },
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  fixture.config = { tts: { configured: false, provider: "elevenlabs", voice: "" } };
  fixture.api.mockReset();
  fixture.api.mockResolvedValue({ voices: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render() {
  await act(async () => root.render(createElement(VoiceSettings, { bot, onPatch: vi.fn() })));
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(input: HTMLInputElement, init: KeyboardEventInit) {
  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
}

function configPuts() {
  return fixture.api.mock.calls.filter((call) => call[0] === "/api/config" && (call[1] as { method?: string } | undefined)?.method === "PUT");
}

const IME = [
  { name: "composition", init: { isComposing: true } },
  { name: "IME key code", init: { keyCode: 229 } },
];

describe("saving a voice key with an input method", () => {
  it.each(IME)("does not save on the Enter that belongs to the $name", async ({ init }) => {
    await render();
    const input = host.querySelector<HTMLInputElement>('[aria-label="ElevenLabs key"]')!;
    type(input, "sk-half");
    press(input, { key: "Enter", ...init });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(configPuts()).toHaveLength(0);
    expect(input.value).toBe("sk-half");
  });

  it("still saves on a plain Enter", async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>('[aria-label="ElevenLabs key"]')!;
    type(input, "sk-half");
    press(input, { key: "Enter" });
    await vi.waitFor(() => expect(configPuts()).toHaveLength(1));
    expect(JSON.parse((configPuts()[0][1] as { body: string }).body)).toEqual({ tts: { key: "sk-half" } });
  });
});

describe("saving a Chatterbox server with an input method", () => {
  beforeEach(() => {
    fixture.config = { tts: { configured: false, provider: "chatterbox", voice: "" } };
  });

  it.each(IME)("does not save on the Enter that belongs to the $name", async ({ init }) => {
    await render();
    const input = host.querySelector<HTMLInputElement>('[aria-label="Chatterbox server address"]')!;
    type(input, "http://127.0.0.1:4123");
    press(input, { key: "Enter", ...init });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(configPuts()).toHaveLength(0);
    expect(input.value).toBe("http://127.0.0.1:4123");
  });

  it("still saves on a plain Enter", async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>('[aria-label="Chatterbox server address"]')!;
    type(input, "http://127.0.0.1:4123");
    press(input, { key: "Enter" });
    await vi.waitFor(() => expect(configPuts()).toHaveLength(1));
    expect(JSON.parse((configPuts()[0][1] as { body: string }).body)).toEqual({ tts: { baseUrl: "http://127.0.0.1:4123", model: "" } });
  });
});
