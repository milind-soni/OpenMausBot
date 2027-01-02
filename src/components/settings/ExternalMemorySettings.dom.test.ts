// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

type Hindsight = { enabled: boolean; configured: boolean; last4?: string; rejected?: true; connect?: true; replacesMemory?: true; bank?: "shared"; saveAllChats?: true };
const fixture = vi.hoisted(() => ({
  state: { instances: [], bots: [], config: {} as { hindsight?: Hindsight } },
  patches: [] as unknown[],
  dispatched: [] as Array<{ type: string }>,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: (action: { type: string }) => fixture.dispatched.push(action), refreshInstances: async () => {}, refreshModels: async () => {} }),
  api: async (_path: string, init: { body: string }) => {
    const patch = JSON.parse(init.body);
    fixture.patches.push(patch);
    return { hindsight: { ...fixture.state.config.hindsight, ...patch.hindsight } };
  },
}));

vi.mock("@/state/api", () => ({ api: async () => ({ state: "idle" }) }));

const { ExternalMemorySettings } = await import("./ExternalMemorySettings");
const { SettingsLook } = await import("../SettingsPrimitives");

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.patches.length = 0;
  fixture.dispatched.length = 0;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const show = async (hindsight?: Hindsight) => {
  fixture.state.config = hindsight ? { hindsight } : {};
  await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true }, createElement(ExternalMemorySettings))); });
};
const toggle = () => container.querySelector<HTMLButtonElement>("[data-hindsight-switch]");
const stateLine = () => container.querySelector("[data-hindsight-state]")?.getAttribute("data-hindsight-state") ?? null;
const keyRow = () => container.querySelector('[data-api-key-row="hindsight"]');

it("is not there where the server offers no Hindsight (a Team Cloud)", async () => {
  await show();
  expect(container.innerHTML).toBe("");
});

it("off: a switch and nothing else, and turning it on saves only that", async () => {
  await show({ enabled: false, configured: false });
  expect(container.textContent).toContain("External memory");
  expect(container.textContent).toContain("Partner");
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  expect(keyRow()).toBeNull();
  expect(stateLine()).toBeNull();
  await act(async () => { toggle()!.click(); });
  expect(fixture.patches).toEqual([{ hindsight: { enabled: true } }]);
  expect(fixture.dispatched).toEqual([{ type: "configStatus", config: { hindsight: { enabled: true, configured: false } } }]);
});

it("on without a key asks for one right there, with where to get it", async () => {
  await show({ enabled: true, configured: false });
  expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  expect(stateLine()).toBe("needsKey");
  expect(keyRow()).not.toBeNull();
  expect(container.querySelector<HTMLAnchorElement>('a[href="https://ui.hindsight.ai/connect"]')).not.toBeNull();
});

it("says it is on for every bot once keyed, and says so when Hindsight refused the key", async () => {
  await show({ enabled: true, configured: true, last4: "abcd" });
  expect(stateLine()).toBe("on");
  expect(container.textContent).toContain("On for every bot.");
  await show({ enabled: true, configured: true, last4: "abcd", rejected: true });
  expect(stateLine()).toBe("rejected");
  expect(container.textContent).toContain("Hindsight didn't accept this key.");
});

it("offers Connect with Hindsight beside Save where the server offers it, and not where it does not", async () => {
  await show({ enabled: true, configured: false });
  expect(container.querySelector("[data-hindsight-connect]")).toBeNull();
  await show({ enabled: true, configured: false, connect: true });
  const connect = container.querySelector("[data-hindsight-connect]");
  expect(connect?.textContent).toBe("Connect with Hindsight");
  expect(connect?.closest("[data-key-row]")?.querySelector("[data-key-save]")).not.toBeNull();
  expect(container.querySelector("[data-key-input]")).not.toBeNull();
});

it("a saved key shows no Connect button until it is being replaced", async () => {
  await show({ enabled: true, configured: true, last4: "abcd", connect: true });
  expect(container.querySelector("[data-hindsight-connect]")).toBeNull();
  await act(async () => { container.querySelector<HTMLButtonElement>("[data-key-replace]")!.click(); });
  expect(container.querySelector("[data-hindsight-connect]")).not.toBeNull();
});

const replaceSwitch = () => container.querySelector<HTMLButtonElement>("[data-hindsight-replace]");
const sharedSwitch = () => container.querySelector<HTMLButtonElement>("[data-hindsight-shared]");
const allChatsSwitch = () => container.querySelector<HTMLButtonElement>("[data-hindsight-all-chats]");

it("offers replacing the bot's own memory, one shared bank and saving all one-to-one chats only once it is on, all off by default", async () => {
  await show({ enabled: false, configured: false });
  expect(replaceSwitch()).toBeNull();
  expect(sharedSwitch()).toBeNull();
  expect(allChatsSwitch()).toBeNull();
  await show({ enabled: true, configured: true, last4: "abcd" });
  expect(replaceSwitch()?.getAttribute("aria-checked")).toBe("false");
  expect(sharedSwitch()?.getAttribute("aria-checked")).toBe("false");
  expect(allChatsSwitch()?.getAttribute("aria-checked")).toBe("false");
  expect(container.textContent).toContain("Use instead of each bot's own memory");
  expect(container.textContent).toContain("One shared bank for all bots");
  expect(container.textContent).toContain("Save from all one-to-one chats");
  expect(container.textContent).toContain("For one-to-one chats.");
  expect(container.textContent).toContain("what is saved can be recalled in the others");
});

it("saves each of the three choices on its own and shows them when set", async () => {
  await show({ enabled: true, configured: true, last4: "abcd" });
  await act(async () => { replaceSwitch()!.click(); });
  await act(async () => { sharedSwitch()!.click(); });
  await act(async () => { allChatsSwitch()!.click(); });
  expect(fixture.patches).toEqual([{ hindsight: { replaceMemory: true } }, { hindsight: { bank: "shared" } }, { hindsight: { saveAllChats: true } }]);
  await show({ enabled: true, configured: true, last4: "abcd", replacesMemory: true, bank: "shared", saveAllChats: true });
  expect(replaceSwitch()?.getAttribute("aria-checked")).toBe("true");
  expect(sharedSwitch()?.getAttribute("aria-checked")).toBe("true");
  expect(allChatsSwitch()?.getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).toContain("aren't used until you switch this off");
  await act(async () => { sharedSwitch()!.click(); });
  await act(async () => { allChatsSwitch()!.click(); });
  expect(fixture.patches.at(-2)).toEqual({ hindsight: { bank: "perBot" } });
  expect(fixture.patches.at(-1)).toEqual({ hindsight: { saveAllChats: false } });
});
