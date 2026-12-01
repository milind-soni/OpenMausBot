// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConfigStatus } from "@/state/store";

const fixture = vi.hoisted(() => ({ config: null as ConfigStatus | null, api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));
const { VideoGenerationSettings } = await import("./VideoGenerationSettings");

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

const READY = { provider: "openrouter" as const, model: "google/gemini-omni-1.2-flash", ready: true, maxPerTurn: 12, dailyUsd: 20 };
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

beforeEach(() => { fixture.api.mockReset(); fixture.dispatch.mockReset(); });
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
    ["/api/config", { videoGen: { model: "google/veo-3.1" } }],
    ["/api/config", { videoGen: { maxPerTurn: 3 } }],
    ["/api/config", { videoGen: { dailyUsd: 50 } }],
  ]);
});

it("says a key is needed, keeps a saved model the catalog lacks, and never saves a cap outside 1 to 1000", async () => {
  await mount({ ...READY, ready: false, model: "acme/gone" });
  expect(container.querySelector('[data-testid="video-gen-status"]')?.textContent).toBe("Not set up. Add a key below.");
  expect(select("Model").value).toBe("acme/gone");
  expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Open AI › Other services", "Save"]);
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
