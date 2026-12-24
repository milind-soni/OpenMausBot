// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigStatus, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ config: null as ConfigStatus | null, instances: [] as InstanceInfo[], api: vi.fn(), dispatch: vi.fn(), go: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config, instances: fixture.instances }, dispatch: fixture.dispatch }),
}));
const { ImageGenerationSettings: Page } = await import("./ImageGenerationSettings");
const { SettingsShellContext } = await import("./settings/settings-shell");
const ImageGenerationSettings = () => createElement(SettingsShellContext.Provider, { value: { go: fixture.go } as never }, createElement(Page));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLElement;

async function mount(config: NonNullable<ConfigStatus["imageGen"]>) {
  fixture.config = { imageGen: config } as ConfigStatus;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(ImageGenerationSettings)); });
  return container;
}

async function choose(label: string, value: string) {
  const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(input: HTMLInputElement, init: KeyboardEventInit) {
  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
}

const sentPatches = () => fixture.api.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT")
  .map(([path, init]) => [path, JSON.parse(String((init as RequestInit).body))]);

const IME = [
  { name: "composition", init: { isComposing: true } },
  { name: "IME key code", init: { keyCode: 229 } },
];

const CUSTOM = { configured: false, ready: false, primary: { provider: "custom" as const, model: "", configured: false }, fallback: null };
const OPENAI = { configured: true, ready: true, primary: { provider: "openai" as const, model: "gpt-image-2", configured: true }, fallback: null };

beforeEach(() => {
  fixture.instances = [];
  fixture.api.mockReset().mockResolvedValue({});
  fixture.dispatch.mockReset();
  fixture.go.mockReset();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
});

describe("saving image generation settings with an input method", () => {
  it.each(IME)("does not save a hand-typed model ID on the Enter that belongs to the $name", async ({ init }) => {
    await mount(OPENAI);
    await choose("Base provider model", "\u0000other");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Base provider model ID"]')!;
    typeInto(input, "gpt-image-3");
    press(input, { key: "Enter", ...init });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(sentPatches()).toEqual([]);
    expect(input.value).toBe("gpt-image-3");
  });

  it("still saves a hand-typed model ID on a plain Enter", async () => {
    await mount(OPENAI);
    await choose("Base provider model", "\u0000other");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Base provider model ID"]')!;
    typeInto(input, "gpt-image-3");
    press(input, { key: "Enter" });
    await vi.waitFor(() => expect(sentPatches()).toEqual([["/api/config", { imageGen: { primary: { provider: "openai", model: "gpt-image-3" } } }]]));
  });

  it.each(IME)("does not save the custom endpoint address on the Enter that belongs to the $name", async ({ init }) => {
    await mount(CUSTOM);
    const input = container.querySelector<HTMLInputElement>('input[type="url"]')!;
    typeInto(input, "http://127.0.0.1:4000");
    press(input, { key: "Enter", ...init });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(sentPatches()).toEqual([]);
    expect(input.value).toBe("http://127.0.0.1:4000");
  });

  it("still saves the custom endpoint address on a plain Enter", async () => {
    await mount(CUSTOM);
    const input = container.querySelector<HTMLInputElement>('input[type="url"]')!;
    typeInto(input, "http://127.0.0.1:4000");
    press(input, { key: "Enter" });
    await vi.waitFor(() => expect(sentPatches()).toEqual([["/api/config", { imageGen: { customUrl: "http://127.0.0.1:4000" } }]]));
  });

  it.each(IME)("does not save the custom image key on the Enter that belongs to the $name", async ({ init }) => {
    await mount(CUSTOM);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Custom image API key"]')!;
    typeInto(input, "gateway-half");
    press(input, { key: "Enter", ...init });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(sentPatches()).toEqual([]);
    expect(input.value).toBe("gateway-half");
  });

  it("still saves the custom image key on a plain Enter", async () => {
    await mount(CUSTOM);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Custom image API key"]')!;
    typeInto(input, "gateway-half");
    press(input, { key: "Enter" });
    await vi.waitFor(() => expect(sentPatches()).toEqual([["/api/config", { imageGen: { customApiKey: "gateway-half" } }]]));
  });
});
