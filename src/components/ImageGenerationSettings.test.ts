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
const { useKeyFocus } = await import("./keys/key-focus");
// The pages live in Settings, whose shell their connection cards navigate with.
const ImageGenerationSettings = () => createElement(SettingsShellContext.Provider, { value: { go: fixture.go } as never }, createElement(Page));
let asked: ReturnType<typeof useKeyFocus> = null;
const KeyFocusProbe = () => { asked = useKeyFocus(); return null; };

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

async function type(label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

const sentPatches = () => fixture.api.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT")
  .map(([path, init]) => [path, JSON.parse(String((init as RequestInit).body))]);
const options = (label: string) => [...container.querySelectorAll<HTMLOptionElement>(`select[aria-label="${label}"] option`)]
  .map((option) => [option.parentElement instanceof HTMLOptGroupElement ? option.parentElement.label : "", option.value]);
const OPENROUTER_CONNECTED = { openai: false, gemini: false, openrouter: true, xai: false, modelgo: false };
const LIVE = {
  source: "openrouter",
  models: [
    { id: "google/gemini-2.5-flash-image", name: "Google: Nano Banana", group: "recommended" },
    { id: "acme/painter-9", name: "Acme: Painter 9", group: "more" },
  ],
};

beforeEach(() => {
  fixture.instances = [];
  fixture.api.mockReset().mockResolvedValue({});
  fixture.dispatch.mockReset();
  fixture.go.mockReset();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

describe("Image generation settings", () => {
  it("shows Automatic when no base was chosen, with every connection, and goes back to it from a chosen base", async () => {
    await mount({ configured: true, ready: true, auto: true, primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: null, connections: OPENROUTER_CONNECTED });
    expect(container.querySelector('[data-testid="image-gen-status"]')?.textContent).toBe("Ready · each image uses the best connected model");
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Base provider"]')!.selectedOptions[0]?.textContent).toBe("Automatic (best model for each request)");
    expect(container.querySelector('select[aria-label="Backup provider"]')).toBeNull();
    expect([...container.querySelectorAll("[data-media-connection]")].map((card) => card.getAttribute("data-media-connection"))).toEqual(["openai", "gemini", "openrouter", "xai", "modelgo"]);
    act(() => root?.unmount());
    container.remove();
    await mount({ configured: true, ready: true, primary: { provider: "gemini", model: "gemini-2.5-flash-image", configured: true }, fallback: null, connections: OPENROUTER_CONNECTED });
    expect(options("Base provider")[0]).toEqual(["", "\u0000auto"]);
    await choose("Base provider", "\u0000auto");
    expect(sentPatches()).toEqual([["/api/config", { imageGen: { primary: null, provider: null } }]]);
  });

  it("says nothing is set up and offers to connect the base, with no key field, on a fresh install", async () => {
    const view = await mount({ configured: false, primary: { provider: "openai", model: "gpt-image-2", configured: false }, fallback: null, ready: false });
    expect(view.querySelector('[data-testid="image-gen-status"]')?.textContent).toBe("Not set up. Connect a provider below.");
    expect(view.textContent).toContain("Needs a connection: connect it below.");
    expect(view.textContent).toContain("No OpenAI connection yet");
    expect(view.querySelector('input[type="password"]')).toBeNull();
    expect(view.querySelector('a[href="https://platform.openai.com/api-keys"]')?.textContent).toBe("Get a key");
    const connect = [...view.querySelectorAll("button")].find((button) => button.textContent === "Connect OpenAI")!;
    await act(async () => { connect.click(); });
    expect(fixture.go).toHaveBeenCalledWith("ai", "ai-keys");
    await act(async () => { root!.render(createElement(KeyFocusProbe)); });
    expect(asked).toMatchObject({ id: "openai", row: "openai" });
  });

  it("names the backup when only the backup can run, and says which connection each chosen provider uses", async () => {
    const view = await mount({
      configured: false, ready: true, xaiConfigured: true, connections: { openai: false, gemini: false, openrouter: false, xai: true, modelgo: false },
      primary: { provider: "gemini", model: "gemini-2.5-flash-image", configured: false },
      fallback: { provider: "xai", model: "grok-imagine-image-2.0", configured: true },
    });
    expect(view.textContent).toContain("Ready with the backup only · images are made with Grok (xAI)");
    expect(view.querySelector('[data-media-connection="gemini"]')?.textContent).toContain("No Gemini connection yet");
    expect(view.querySelector('[data-media-connection="xai"]')?.textContent).toContain("Uses your Grok (xAI) connection");
    expect([...view.querySelectorAll('[data-media-connection="xai"] button')].map((button) => button.textContent)).toEqual(["Test", "Change key"]);
    expect(view.querySelector('input[type="password"]')).toBeNull();
  });

  it("says when a separate key saved for images is in use, and removes only that key", async () => {
    const view = await mount({
      configured: true, ready: true, openaiConfigured: true, connections: { openai: true, gemini: false, openrouter: false, xai: false, modelgo: false },
      primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: null,
    });
    expect(view.textContent).toContain("Uses a separate OpenAI key saved for images");
    await act(async () => { [...view.querySelectorAll("button")].find((button) => button.textContent === "Remove the separate key")!.click(); });
    expect(sentPatches()).toEqual([["/api/config", { imageGen: { key: "" } }]]);
  });

  it("keeps the address and key fields for a Custom endpoint", async () => {
    const view = await mount({ configured: false, ready: false, primary: { provider: "custom", model: "", configured: false }, fallback: null });
    const input = await type("Custom image API key", "gateway-key");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(sentPatches()).toEqual([["/api/config", { imageGen: { customApiKey: "gateway-key" } }]]);
    expect(view.querySelector('input[type="url"]')).not.toBeNull();
  });

  it("reads as the release before it under Automatic while the ChatGPT sign-in switch is off", async () => {
    const off = await mount({ auto: true, configured: false, ready: false, primary: { provider: "openai", model: "gpt-image-2", configured: false }, fallback: null });
    expect(off.textContent).toContain("Picks from your connected keys every time.");
    expect(off.textContent).not.toContain("ChatGPT sign-in");
    const on = await mount({ auto: true, configured: false, ready: false, chatgptSignIn: true, primary: { provider: "openai", model: "gpt-image-2", configured: false }, fallback: null });
    expect(on.textContent).toContain("then the ChatGPT sign-in");
  });

  it("offers every provider but the base as the backup, and None; ChatGPT sign-in only while its switch is on", async () => {
    const backups = (view: HTMLElement) => [...view.querySelectorAll<HTMLOptionElement>('select[aria-label="Backup provider"] option')].map((option) => option.value);
    const off = await mount({ configured: true, ready: true, primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: null });
    expect(backups(off)).toEqual(["", "xai", "gemini", "openrouter", "modelgo", "higgsfield", "custom"]);
    const on = await mount({ configured: true, ready: true, chatgptSignIn: true, primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: null });
    expect(backups(on)).toEqual(["", "xai", "gemini", "openrouter", "modelgo", "higgsfield", "chatgpt", "custom"]);
  });

  it("names the ChatGPT sign-in when Automatic resolves to it, and says to sign in to Codex when it is chosen signed out", async () => {
    const automatic = await mount({ auto: true, configured: true, ready: true, primary: { provider: "chatgpt", model: "gpt-image-2", configured: true }, fallback: null });
    expect(automatic.querySelector('[data-testid="image-gen-status"]')?.textContent).toBe("Ready · images are made with ChatGPT sign-in");
    const signedOut = await mount({ configured: false, ready: false, primary: { provider: "chatgpt", model: "gpt-image-2", configured: false }, fallback: null });
    expect(signedOut.querySelector('[data-testid="image-gen-status"]')?.textContent).toContain("Sign in to Codex with ChatGPT");
  });

  it("shows a Higgsfield card with its connection and no key field, and opens Plugins", async () => {
    const view = await mount({ configured: false, ready: false, primary: { provider: "higgsfield", model: "nano_banana_pro", configured: false }, fallback: null });
    expect(view.textContent).toContain("Needs Higgsfield connected: connect it below.");
    expect(view.textContent).toContain("Not connected, or the sign-in ended");
    expect(view.querySelector('input[type="password"]')).toBeNull();
    const open = [...view.querySelectorAll("button")].find((button) => button.textContent === "Open Plugins")!;
    await act(async () => { open.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: true, surface: "apps" });
  });

  it("says Higgsfield is connected once the slot can run", async () => {
    const view = await mount({ configured: false, ready: true, primary: { provider: "higgsfield", model: "nano_banana_pro", configured: true }, fallback: null });
    expect(view.textContent).toContain("Connected to your Higgsfield account");
    expect(view.textContent).toContain("Ready · images are made with Higgsfield");
  });

  it("offers Higgsfield's models", async () => {
    const view = await mount({ configured: false, ready: true, primary: { provider: "higgsfield", model: "nano_banana_pro", configured: true }, fallback: null });
    const models = [...view.querySelectorAll<HTMLOptionElement>('[data-testid="image-gen-primary-model"] option')].map((option) => option.value);
    expect(models).toEqual(expect.arrayContaining(["nano_banana_pro", "gpt_image_2_6", "seedream_v5_pro", "flux_3_image"]));
  });

  it("saves a chosen base, a cleared backup and the per-reply limit", async () => {
    await mount({ configured: true, ready: true, primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: { provider: "xai", model: "grok-imagine-image-2.0", configured: true } });
    await choose("Base provider", "openrouter");
    await choose("Backup provider", "");
    await choose("Images per reply", "2");
    expect(sentPatches()).toEqual([
      ["/api/config", { imageGen: { primary: { provider: "openrouter" } } }],
      ["/api/config", { imageGen: { fallback: null } }],
      ["/api/config", { imageGen: { maxPerTurn: 2 } }],
    ]);
  });

  it("drops the backup when the base becomes the backup's provider, so no hidden backup is kept", async () => {
    await mount({ configured: true, ready: true, primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: { provider: "xai", model: "grok-imagine-image-2.0", configured: true } });
    await choose("Base provider", "xai");
    expect(sentPatches()).toEqual([["/api/config", { imageGen: { primary: { provider: "xai" }, fallback: null } }]]);
  });

  it("lists OpenRouter's image models from its catalog and saves the one picked", async () => {
    fixture.api.mockImplementation(async (path: string) => (path === "/api/images/openrouter-models" ? LIVE : {}));
    await mount({ configured: true, ready: true, openrouterConfigured: true, primary: { provider: "openrouter", model: "google/gemini-2.5-flash-image", configured: true }, fallback: null });
    expect(options("Base provider model")).toEqual([
      ["Recommended", "google/gemini-2.5-flash-image"],
      ["More models", "acme/painter-9"],
      ["", "\u0000other"],
    ]);
    await choose("Base provider model", "acme/painter-9");
    expect(sentPatches()).toEqual([["/api/config", { imageGen: { primary: { provider: "openrouter", model: "acme/painter-9" } } }]]);
  });

  it("shows the built-in list and says so when OpenRouter's catalog cannot be loaded", async () => {
    fixture.api.mockImplementation(async (path: string) => { if (path === "/api/images/openrouter-models") throw new Error("offline"); return {}; });
    const view = await mount({ configured: true, ready: true, openrouterConfigured: true, primary: { provider: "openrouter", model: "google/gemini-2.5-flash-image", configured: true }, fallback: null });
    expect(view.textContent).toContain("built-in list");
    expect(options("Base provider model").map(([, id]) => id)).toContain("openai/gpt-image-2");
  });

  it("keeps a model typed by hand: Other opens a field for the ID", async () => {
    await mount({ configured: true, ready: true, primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: null });
    expect(container.querySelector('input[aria-label="Base provider model ID"]')).toBeNull();
    await choose("Base provider model", "\u0000other");
    const input = await type("Base provider model ID", "gpt-image-3-preview");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(sentPatches()).toEqual([["/api/config", { imageGen: { primary: { provider: "openai", model: "gpt-image-3-preview" } } }]]);
  });

  it("tests a saved key without saving anything and says what it found", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/images/test") return { ok: false, reason: "model_missing", model: "acme/nope-9" };
      return path === "/api/images/openrouter-models" ? LIVE : {};
    });
    const view = await mount({ configured: true, ready: true, connections: OPENROUTER_CONNECTED, primary: { provider: "openrouter", model: "acme/nope-9", configured: true }, fallback: null });
    const button = [...view.querySelectorAll("button")].find((item) => item.textContent === "Test")!;
    await act(async () => { button.click(); });
    expect(fixture.api).toHaveBeenCalledWith("/api/images/test", { method: "POST", body: JSON.stringify({ provider: "openrouter" }) });
    expect(view.textContent).toContain("OpenRouter has no model acme/nope-9. Pick one from the list.");
    expect(sentPatches()).toEqual([]);
  });

  it("hides an OpenRouter Test verdict once the image models it checked change", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/images/test") return { ok: false, reason: "model_missing", model: "acme/nope-9" };
      return path === "/api/images/openrouter-models" ? LIVE : {};
    });
    const tested = { configured: true, ready: true, connections: OPENROUTER_CONNECTED, primary: { provider: "openrouter" as const, model: "acme/nope-9", configured: true }, fallback: null };
    const view = await mount(tested);
    await act(async () => { [...view.querySelectorAll("button")].find((item) => item.textContent === "Test")!.click(); });
    expect(view.textContent).toContain("OpenRouter has no model acme/nope-9.");
    fixture.config = { imageGen: { ...tested, primary: { ...tested.primary, model: "acme/painter-9" } } } as ConfigStatus;
    await act(async () => { root!.render(createElement(ImageGenerationSettings)); });
    expect(view.textContent).not.toContain("OpenRouter has no model acme/nope-9.");
  });

  it("lists the image models the ModelGo key may call, connects ModelGo from its key row, and says when a model is not on an API it can use", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/images/test") return { ok: false, reason: "protocol_missing", model: "gpt-image-2" };
      return path === "/api/images/modelgo-models" ? { source: "modelgo", models: [{ id: "gpt-image-2", name: "gpt-image-2", group: "recommended" }, { id: "minimax-h3-image", name: "minimax-h3-image", group: "more" }] } : {};
    });
    const view = await mount({ configured: true, ready: true, connections: { ...OPENROUTER_CONNECTED, modelgo: true }, primary: { provider: "modelgo", model: "gpt-image-2", configured: true }, fallback: null });
    expect(options("Base provider model")).toEqual([["Recommended", "gpt-image-2"], ["More models", "minimax-h3-image"], ["", "\u0000other"]]);
    expect(view.querySelector('[data-media-connection="modelgo"]')?.textContent).toContain("Uses your ModelGo connection");
    await act(async () => { [...view.querySelectorAll("button")].find((item) => item.textContent === "Test")!.click(); });
    expect(view.textContent).toContain("ModelGo has gpt-image-2, but not on an API MausBot can make images with (it needs ModelGo's OpenAI Images or Gemini API). Pick another model.");

    await act(async () => { root?.unmount(); });
    container.remove();
    await mount({ configured: false, ready: false, connections: OPENROUTER_CONNECTED, primary: { provider: "modelgo", model: "gpt-image-2", configured: false }, fallback: null });
    expect(container.querySelector('a[href^="https://modelgo.ai/"]')?.textContent).toBe("Get a key");
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "Connect ModelGo")!.click(); });
    expect(fixture.go).toHaveBeenCalledWith("ai", "ai-keys");
    await act(async () => { root!.render(createElement(KeyFocusProbe)); });
    expect(asked).toMatchObject({ row: "modelgo" });
  });

  it("offers no Test before the provider is connected", async () => {
    const view = await mount({ configured: false, ready: false, primary: { provider: "openai", model: "gpt-image-2", configured: false }, fallback: null });
    expect([...view.querySelectorAll("button")].some((item) => item.textContent === "Test")).toBe(false);
  });

  describe("what signed-in AIs can do without a provider", () => {
    const signedIn = (instanceId: string, driverKind: string, displayName: string, snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo =>
      ({ instanceId, driverKind, displayName, models: { default: "", options: [] }, snapshot: { state: "available", authenticated: true, billing: "subscription", ...snapshot } }) as InstanceInfo;
    const NONE = { configured: false, primary: { provider: "openai", model: "gpt-image-2", configured: false }, fallback: null, ready: false } as const;
    const lines = () => [...container.querySelectorAll("[data-image-gen-engine]")].map((line) => line.textContent);

    it("names the Codex and Grok sign-ins that make images with their own tool, and the sign-ins that can't", async () => {
      fixture.instances = [
        signedIn("codex", "codex", "Codex", { account: { method: "login" } }),
        signedIn("chatgpt", "codex", "ChatGPT plan", { chatgptPlan: true }),
        signedIn("grok", "grokAgent", "Grok"),
        signedIn("claude", "claudeAgent", "Claude"),
        signedIn("gemini", "geminiAgent", "Gemini", { authenticated: false }),
        { ...signedIn("claudeApi", "claudeAgent", "Claude (API key)"), access: "api" },
      ];
      await mount(NONE);
      expect(lines()).toEqual([
        "Bots on Codex can make images with Codex's own image tool, counted against your ChatGPT plan. Free plans can't.",
        "Bots on Grok can make images with Grok's own image tool if the account has SuperGrok.",
        "Bots on ChatGPT plan and Claude need a provider set up here: those sign-ins can't make images in this app.",
      ]);
    });

    it("drops the line about sign-ins without images once a provider is set up", async () => {
      fixture.instances = [signedIn("codex", "codex", "Codex"), signedIn("claude", "claudeAgent", "Claude")];
      await mount({ configured: true, primary: { provider: "openai", model: "gpt-image-2", configured: true }, fallback: null, ready: true, openaiConfigured: true });
      expect(lines()).toEqual(["Bots on Codex can make images with Codex's own image tool, counted against your ChatGPT plan. Free plans can't."]);
    });

    it("says nothing for a Codex API key or a signed-out engine", async () => {
      fixture.instances = [signedIn("codex", "codex", "Codex", { account: { method: "api-key" } }), signedIn("grok", "grokAgent", "Grok", { authenticated: false })];
      await mount(NONE);
      expect(lines()).toEqual([]);
    });
  });
});
