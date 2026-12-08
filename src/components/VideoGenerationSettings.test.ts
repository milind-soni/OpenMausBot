// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConfigStatus } from "@/state/store";

const fixture = vi.hoisted(() => ({ config: null as ConfigStatus | null, api: vi.fn(), dispatch: vi.fn(), go: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));
const { VideoGenerationSettings: Page } = await import("./VideoGenerationSettings");
const { SettingsShellContext } = await import("./settings/settings-shell");
const { useKeyFocus } = await import("./keys/key-focus");
// The pages live in Settings, whose shell their connection cards navigate with.
const VideoGenerationSettings = () => createElement(SettingsShellContext.Provider, { value: { go: fixture.go } as never }, createElement(Page));
let asked: ReturnType<typeof useKeyFocus> = null;
const KeyFocusProbe = () => { asked = useKeyFocus(); return null; };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLElement;

const MODELS = { source: "openrouter", models: [
  { id: "google/gemini-omni-1.2-flash", name: "Google: Gemini Omni 1.2 Flash", usdPerSecond: 0.069504 },
  { id: "google/veo-3.1", name: "Google: Veo 3.1", usdPerSecond: 0.4 },
] };

async function mount(videoGen: NonNullable<ConfigStatus["videoGen"]>, answers: Record<string, unknown> = {}) {
  fixture.config = { videoGen } as ConfigStatus;
  fixture.api.mockImplementation(async (path: string) => answers[path] ?? (path === "/api/videos/models" ? MODELS : {}));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(VideoGenerationSettings)); });
}

const CONNECTED = { openai: false, gemini: false, openrouter: true, xai: true, modelgo: false };
const READY = { provider: "openrouter" as const, model: "google/gemini-omni-1.2-flash", ready: true, maxPerTurn: 12, dailyUsd: 20, connections: CONNECTED };
const select = (label: string) => container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
const sentPatches = () => fixture.api.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT")
  .map(([path, init]) => [path, JSON.parse(String((init as RequestInit).body))]);
async function choose(label: string, value: string) {
  await act(async () => {
    select(label).value = value;
    select(label).dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => { fixture.api.mockReset(); fixture.dispatch.mockReset(); fixture.go.mockReset(); });
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container.remove();
});

it("lists the live catalog's models with a second's price, and saves the model, the clips per reply and the daily cap", async () => {
  await mount(READY);
  expect(container.querySelector('[data-testid="video-gen-status"]')?.textContent).toBe("Ready · clips are made with OpenRouter");
  expect([...select("Model").options].map((option) => option.textContent)).toEqual(["Google: Gemini Omni 1.2 Flash · $0.07/s", "Google: Veo 3.1 · $0.40/s"]);
  expect(container.textContent).toContain("About $0.07 a second at 720p.");
  await choose("Model", "google/veo-3.1");
  await choose("Clips per reply", "3");
  const cap = container.querySelector<HTMLInputElement>('input[aria-label="Daily spend cap"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cap, "50");
    cap.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { cap.dispatchEvent(new Event("focusout", { bubbles: true })); });
  expect(sentPatches()).toEqual([
    ["/api/config", { videoGen: { provider: "openrouter", model: "google/veo-3.1" } }],
    ["/api/config", { videoGen: { maxPerTurn: 3 } }],
    ["/api/config", { videoGen: { dailyUsd: 50 } }],
  ]);
});

it("offers to connect the provider instead of asking for a key, keeps a saved model the catalog lacks, and never saves a cap outside 1 to 1000", async () => {
  await mount({ ...READY, ready: false, model: "acme/gone", connections: { ...CONNECTED, openrouter: false } });
  expect(container.querySelector('[data-testid="video-gen-status"]')?.textContent).toBe("Not set up. Connect a provider below.");
  expect(select("Model").value).toBe("acme/gone");
  expect(container.textContent).toContain("No OpenRouter connection yet");
  expect(container.querySelector('input[type="password"]')).toBeNull();
  expect([...container.querySelectorAll("button:not([aria-haspopup=\"listbox\"])")].map((button) => button.textContent)).toEqual(["Connect OpenRouter"]);
  await act(async () => { container.querySelector<HTMLButtonElement>("[data-media-connection] button")!.click(); });
  expect(fixture.go).toHaveBeenCalledWith("ai", "ai-keys");
  const cap = container.querySelector<HTMLInputElement>('input[aria-label="Daily spend cap"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cap, "0");
    cap.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { cap.dispatchEvent(new Event("focusout", { bubbles: true })); });
  expect(sentPatches()).toEqual([]);
});

it("tests the key without making a clip and shows a fixed sentence for the verdict", async () => {
  await mount(READY, { "/api/videos/test": { ok: false, reason: "model_missing", model: "google/gemini-omni-1.2-flash" } });
  const test = [...container.querySelectorAll("button")].find((button) => button.textContent === "Test")!;
  await act(async () => { test.click(); });
  expect(container.textContent).toContain("OpenRouter has no model google/gemini-omni-1.2-flash. Pick one from the list.");
  expect(fixture.api.mock.calls.map(([path]) => path)).toEqual(["/api/videos/models", "/api/videos/test"]);
});

it("opens the Gemini key's own row, further down the keys, for a Gemini connection", async () => {
  await mount({ ...READY, provider: "gemini", model: "gemini-omni-1.2-flash", ready: false, connections: { ...CONNECTED, gemini: false } });
  await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "Connect Gemini")!.click(); });
  expect(fixture.go).toHaveBeenCalledWith("ai", "keys-focus");
  await act(async () => { root!.render(createElement(KeyFocusProbe)); });
  expect(asked).toMatchObject({ row: "geminiTts" });
});

it("says which connection makes the clips, and starts another provider on its own models", async () => {
  await mount(READY);
  expect(container.querySelector('[data-media-connection="openrouter"]')?.textContent).toContain("Uses your OpenRouter connection");
  expect([...select("Provider").options].map((option) => option.textContent)).toEqual(["Automatic (best model for each request)", "OpenRouter", "Gemini", "Grok (xAI)", "ModelGo"]);
  await choose("Provider", "xai");
  expect(sentPatches()).toEqual([["/api/config", { videoGen: { provider: "xai", model: "" } }]]);

  await act(async () => { root?.unmount(); });
  container.remove();
  const xai = { source: "xai", models: [{ id: "grok-imagine-video-1.5", name: "Grok Imagine Video 1.5", usdPerSecond: 0.08 }] };
  await mount({ ...READY, provider: "xai", model: "grok-imagine-video-1.5" }, { "/api/videos/models": xai, "/api/videos/test": { ok: true } });
  expect(container.querySelector('[data-testid="video-gen-status"]')?.textContent).toBe("Ready · clips are made with Grok (xAI)");
  expect([...select("Model").options].map((option) => option.textContent)).toEqual(["Grok Imagine Video 1.5 · $0.08/s"]);
  await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "Test")!.click(); });
  expect(container.textContent).toContain("Works: the key is accepted and Grok (xAI) has the chosen model. No clip was made.");
});

it("shows Automatic when nothing was chosen, with every connection, and goes back to it from a chosen provider", async () => {
  await mount({ ...READY, auto: true });
  expect(container.querySelector('[data-testid="video-gen-status"]')?.textContent).toBe("Ready · each clip uses the best connected model");
  expect(select("Provider").selectedOptions[0]?.textContent).toBe("Automatic (best model for each request)");
  expect(select("Model")).toBeNull();
  expect([...container.querySelectorAll("[data-media-connection]")].map((card) => card.getAttribute("data-media-connection"))).toEqual(["openrouter", "gemini", "xai", "modelgo"]);
  await choose("Provider", "xai");
  await act(async () => { root?.unmount(); });
  container.remove();
  await mount(READY);
  await choose("Provider", select("Provider").options[0]!.value);
  expect(sentPatches()).toEqual([["/api/config", { videoGen: { provider: "xai", model: "" } }], ["/api/config", { videoGen: { provider: null, model: null } }]]);
});

it("makes clips with a ModelGo connection: the key's priced models, its key row, and a model not on an API it can use", async () => {
  const modelgo = { source: "modelgo", models: [{ id: "veo-3.1-lite", name: "Google: Veo 3.1 Lite", usdPerSecond: 0.0508 }, { id: "heygen-video-1", name: "HeyGen: HeyGen Video", usdPerSecond: 0.0365 }] };
  await mount({ ...READY, provider: "modelgo", model: "veo-3.1-lite", connections: { ...CONNECTED, modelgo: true } }, {
    "/api/videos/models": modelgo, "/api/videos/test": { ok: false, reason: "protocol_missing", model: "veo-3.1-lite" },
  });
  expect(container.querySelector('[data-testid="video-gen-status"]')?.textContent).toBe("Ready · clips are made with ModelGo");
  expect([...select("Model").options].map((option) => option.textContent)).toEqual(["Google: Veo 3.1 Lite · $0.05/s", "HeyGen: HeyGen Video · $0.04/s"]);
  expect(container.querySelector('[data-media-connection="modelgo"]')?.textContent).toContain("Uses your ModelGo connection");
  await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "Test")!.click(); });
  expect(container.textContent).toContain("ModelGo has veo-3.1-lite, but not on an API MausBot can make clips with (it needs ModelGo's task API). Pick another model.");
  await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "Change key")!.click(); });
  expect(fixture.go).toHaveBeenCalledWith("ai", "ai-keys");
  await act(async () => { root!.render(createElement(KeyFocusProbe)); });
  expect(asked).toMatchObject({ row: "modelgo" });
});
