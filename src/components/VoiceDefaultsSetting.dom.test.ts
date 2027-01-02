// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { BotEditorStore, initialState, type AppState, type Bot } from "@/state/store";
import type { LiveSettings } from "../../shared/wire";

const fx = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: (...args: unknown[]) => fx.api(...args) }));

const { LiveDefaultVoiceSetting, ReadAloudDefaultVoiceSetting } = await import("./VoiceDefaultsSetting");

const bot = (name: string, extra: Partial<Bot> = {}): Bot => ({
  id: name.toLowerCase(), threadId: `t-${name}`, name, title: "", description: "", notifications: true, color: "green",
  unread: false, modelSelection: { instanceId: "claude", model: "test" }, messages: [], ...extra,
});
const openAiTts = { configured: true, ready: true, provider: "openai" as const, voice: "alloy" };
const openAiLive: LiveSettings = { configured: true, provider: "openai", voice: "marin", readTypedReplies: true, idleMinutes: 5 };

let host: HTMLDivElement;
let root: Root;
const dispatch = vi.fn();
const show = async (component: () => null | ReturnType<typeof createElement>, config: Partial<NonNullable<AppState["config"]>>, bots: Bot[] = []) => {
  const value = { state: { ...initialState, bots, config: config as AppState["config"] }, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => root.render(createElement(BotEditorStore, { value, children: createElement(component) })));
};
const choose = async (select: HTMLSelectElement, value: string) => {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fx.api.mockReset();
  dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the read-aloud voice for all bots", () => {
  it("picks the default voice outside any call and names the bots that keep their own", async () => {
    fx.api.mockImplementation(async (path: string) => path === "/api/tts/voices"
      ? { voices: [{ id: "alloy", label: "Alloy" }, { id: "nova", label: "Nova" }] }
      : { tts: { ...openAiTts, voice: "nova" } });
    await show(ReadAloudDefaultVoiceSetting, { tts: openAiTts }, [bot("Atlas", { voice: "echo" }), bot("Pepper")]);
    const row = host.querySelector("[data-voice-default-read-aloud]")!;
    expect(row.textContent).toContain("Default read-aloud voice");
    expect(row.textContent).toContain("with OpenAI");
    expect(row.textContent).toContain("Bots with their own voice keep it: Atlas.");
    const select = row.querySelector("select")!;
    expect(select.value).toBe("alloy");
    expect([...select.options].map((option) => option.textContent)).toEqual(["No default voice", "Alloy", "Nova"]);
    expect(row.querySelector<HTMLButtonElement>("button[aria-label='Hear Alloy']")?.disabled).toBe(false);

    await choose(select, "nova");
    expect(fx.api).toHaveBeenLastCalledWith("/api/config", { method: "PUT", body: JSON.stringify({ tts: { voice: "nova" } }) });
    expect(dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { tts: { ...openAiTts, voice: "nova" } } });
  });

  it("asks for a voice service first, and says when every bot follows the default", async () => {
    await show(ReadAloudDefaultVoiceSetting, { tts: { configured: false, ready: false, voice: "" } });
    const row = host.querySelector("[data-voice-default-read-aloud]")!;
    expect(row.textContent).toContain("Set up a voice service above");
    expect(row.querySelector("select")).toBeNull();
    expect(fx.api).not.toHaveBeenCalled();

    fx.api.mockResolvedValue({ voices: [] });
    await show(ReadAloudDefaultVoiceSetting, { tts: openAiTts }, [bot("Pepper")]);
    expect(host.textContent).toContain("Every bot uses it.");
  });
});

describe("the Live call voice for all bots", () => {
  it("saves the default call voice and names the bots that keep their own", async () => {
    fx.api.mockResolvedValue({ live: { ...openAiLive, voice: "cedar" } });
    const bots = [bot("Atlas", { liveVoice: "ash" }), bot("Pepper", { liveVoice: "Kore" }), bot("Salt", { liveVoice: "coral" }), bot("Echo", { liveVoice: "sage" }), bot("Nova", { liveVoice: "verse" })];
    await show(LiveDefaultVoiceSetting, { live: openAiLive }, bots);
    const row = host.querySelector("[data-voice-default-live]")!;
    expect(row.textContent).toContain("Default Live call voice");
    expect(row.textContent).toContain("Bots with their own voice keep it: Atlas, Salt, Echo and 1 more.");
    const select = row.querySelector("select")!;
    expect(select.value).toBe("marin");

    await choose(select, "cedar");
    expect(fx.api).toHaveBeenLastCalledWith("/api/live/settings", { method: "PATCH", body: JSON.stringify({ voice: "cedar" }) });
    expect(dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { live: { ...openAiLive, voice: "cedar" } } });
  });

  it("saves Gemini's own voice for Gemini calls", async () => {
    const gemini: LiveSettings = { ...openAiLive, provider: "gemini", geminiVoice: "Kore" };
    fx.api.mockResolvedValue({ live: { ...gemini, geminiVoice: "Puck" } });
    await show(LiveDefaultVoiceSetting, { live: gemini });
    const select = host.querySelector<HTMLSelectElement>("[data-voice-default-live] select")!;
    expect(select.value).toBe("Kore");
    await choose(select, "Puck");
    expect(fx.api).toHaveBeenLastCalledWith("/api/live/settings", { method: "PATCH", body: JSON.stringify({ geminiVoice: "Puck" }) });
  });

  it("saves Codex's own voice for Codex calls", async () => {
    const codex: LiveSettings = { ...openAiLive, provider: "codex", voice: "marin", codexVoice: "cove" };
    fx.api.mockResolvedValue({ live: { ...codex, codexVoice: "sol" } });
    await show(LiveDefaultVoiceSetting, { live: codex });
    const select = host.querySelector<HTMLSelectElement>("[data-voice-default-live] select")!;
    expect(select.value).toBe("cove");
    expect([...select.options].map((option) => option.value)).toContain("juniper");
    expect([...select.options].map((option) => option.value)).not.toContain("marin");
    await choose(select, "sol");
    expect(fx.api).toHaveBeenLastCalledWith("/api/live/settings", { method: "PATCH", body: JSON.stringify({ codexVoice: "sol" }) });
  });

  it("is not there when the call service speaks in its agent's own voice", async () => {
    await show(LiveDefaultVoiceSetting, { live: { ...openAiLive, provider: "fish" } });
    expect(host.querySelector("[data-voice-default-live]")).toBeNull();
    await show(LiveDefaultVoiceSetting, { live: { ...openAiLive, provider: "elevenlabs" } });
    expect(host.querySelector("[data-voice-default-live]")).toBeNull();
  });
});
