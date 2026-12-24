// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceModelView, VoiceState } from "../../shared/point-and-ask";
import { setLocale } from "@/lib/i18n";
import { LocalVoiceModels } from "./LocalVoiceModels";
import { SettingsGroup, SettingsLook, SettingsRows } from "./SettingsPrimitives";

const model = (id: VoiceModelView["id"], over: Partial<VoiceModelView> = {}): VoiceModelView => ({
  id, engine: id === "parakeet-v3" ? "parakeet" : "whisper", bytes: 147_000_000, languages: id === "parakeet-v3" ? "european" : "many",
  licence: id === "parakeet-v3" ? "CC-BY-4.0" : "MIT", installed: false, ...over,
});
const IDS: VoiceModelView["id"][] = ["whisper-base", "whisper-small", "whisper-medium", "whisper-large", "parakeet-v3"];

let host: HTMLDivElement;
let root: Root;
let state: VoiceState;
let asked: Array<[string, string | null | undefined]>;

async function render(advanced: boolean) {
  await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true },
    createElement(SettingsGroup, { label: "Speech to text", children: createElement(SettingsRows, { children: createElement(LocalVoiceModels, { advanced }) }) }))); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const rows = () => [...host.querySelectorAll("[data-setting-row]")].map((row) => (row as HTMLElement).textContent ?? "");

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  asked = [];
  state = { available: true, inUse: null, models: IDS.map((id) => model(id)) };
  vi.stubGlobal("ogb", {
    pointAndAsk: {
      state: async () => ({ available: true, enabled: false, accessibility: true }), set: async () => ({}),
      voice: async (action: string, id?: string | null) => { asked.push([action, id]); return state; },
    },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

describe("Settings › Voice", () => {
  it("in Simple, with no model, offers one Install, for the default, and downloads nothing until it is pressed", async () => {
    await render(false);
    expect(rows()).toHaveLength(1);
    expect(asked).toEqual([["state", undefined]]);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-voice-install]")!.click(); });
    expect(asked.at(-1)).toEqual(["install", "whisper-base"]);
  });

  it("in Simple, names the model in use; in Advanced, lists every model with its size and lets the mics choose", async () => {
    state = { available: true, inUse: "whisper-base", models: IDS.map((id) => model(id, { installed: id === "whisper-base" })) };
    await render(false);
    expect(rows()[0]).toContain("Every mic in the app hears with Whisper Base");
    await render(true);
    expect(rows()).toHaveLength(6);
    expect(rows()[1]).toContain("In use");
    expect(rows()[1]).toContain("Delete");
    expect(rows()[5]).toContain("by NVIDIA, CC BY 4.0");
    const select = host.querySelector<HTMLSelectElement>("[data-voice-in-use]")!;
    expect([...select.options].map((option) => option.value)).toEqual(["system", "whisper-base"]);
    await act(async () => { select.value = "system"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(asked.at(-1)).toEqual(["use", null]);
  });

  it("offers only system speech to recover a restored link on unsupported Macs", async () => {
    state = { ...state, available: false, external: "whisper" };
    await render(false);
    expect(host.querySelector("[data-voice-in-use]")).not.toBeNull();
    await render(true);
    expect(host.querySelector("[data-voice-install]")).toBeNull();
    const select = host.querySelector<HTMLSelectElement>("[data-voice-in-use]")!;
    expect([...select.options].map(option => option.value)).toEqual(["external", "system"]);
    await act(async () => { select.value = "system"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(asked.at(-1)).toEqual(["use", null]);
  });

  it("shows a restored choice without offering new links", async () => {
    state = { ...state, external: "whisper" };
    await render(true);
    expect(host.querySelector("[data-voice-link]")).toBeNull();
    expect(host.querySelector<HTMLSelectElement>("[data-voice-in-use]")!.value).toBe("external");
    await render(false);
    expect(rows()[0]).toContain("WhisperKit");
  });

  it("shows an install's progress with Cancel", async () => {
    state = { available: true, inUse: null, models: IDS.map((id) => model(id, id === "parakeet-v3" ? { installing: { done: 50, total: 200 } } : {})) };
    await render(true);
    expect(host.querySelector("[data-voice-progress='parakeet-v3']")?.getAttribute("value")).toBe("25");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-voice-cancel='parakeet-v3']")!.click(); });
    expect(asked.at(-1)).toEqual(["cancel", "parakeet-v3"]);
  });

  it("offers Retry after a download failed, and says the first use downloads the default", async () => {
    state = { available: true, inUse: null, models: IDS.map((id) => model(id, id === "whisper-small" ? { error: "failed" } : {})) };
    await render(false);
    expect(rows()[0]).toContain("The first time you talk while pointing, the default model (140 MB) downloads.");
    await render(true);
    expect(host.querySelector("[data-voice-install='whisper-small']")?.textContent).toBe("Retry");
    expect(rows()[2]).toContain("Could not download it. Try again.");
  });
});
