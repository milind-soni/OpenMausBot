// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ state: { config: null as unknown, instances: [] as unknown[], bots: [] as unknown[] } }));
vi.mock("@/state/store-select", async (original) => ({
  ...await original<typeof import("@/state/store-select")>(),
  useStoreSelector: (select: (state: unknown) => unknown) => select(fixture.state),
}));

const { WhoDoesWhat } = await import("./WhoDoesWhat");

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.state = {
    config: {
      live: { configured: true, voice: "marin", readTypedReplies: false, idleMinutes: 5 },
      imageGen: { configured: true, ready: true, auto: true },
    },
    instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { default: "opus", options: [] }, snapshot: { state: "available" } }],
    bots: [
      { name: "Pepper", modelSelection: { instanceId: "claude", model: "opus" } },
      { name: "Scout", modelSelection: { instanceId: "claude", model: "sonnet" } },
    ],
  };
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const cells = (job: string) => [...container.querySelectorAll(`[data-who-job="${job}"] > *`)].map((cell) => cell.textContent);

describe("Settings → AI → Who does what", () => {
  it("shows one row per job with its provider and model, and a fallback where nothing is set", async () => {
    await act(async () => { root.render(createElement(WhoDoesWhat)); });
    expect(container.querySelectorAll("[data-who-job]")).toHaveLength(7);
    expect(cells("chat")).toEqual(["ChatPer bot", "ClaudeOwn choice: Scout", "opus"]);
    expect(cells("calls")).toEqual(["Calls", "OpenAI", "gpt-live-1"]);
    expect(cells("images")).toEqual(["Images", "Automatic", "Automatic"]);
    expect(cells("video")).toEqual(["Video", "Not set up", ""]);
    expect(cells("dictation")).toEqual(["DictationThis computer", "Not set up", ""]);
  });

  it("names the model this computer hears with, from the desktop app", async () => {
    vi.stubGlobal("ogb", { pointAndAsk: { voice: async () => ({ available: true, inUse: "whisper-small", models: [{ id: "whisper-small", installed: true }] }) } });
    await act(async () => { root.render(createElement(WhoDoesWhat)); });
    await act(async () => { await Promise.resolve(); });
    expect(cells("dictation")).toEqual(["DictationThis computer", "This computer", expect.stringMatching(/Whisper/)]);
  });
});
