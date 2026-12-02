// @vitest-environment happy-dom
// The "Cloud desktop from" row: Boat is the default and stays picked; picking Simular Box says what it is and its state.
// The server list is a stand-in: nothing here reaches a server, Boat or Simular.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { McpServerSummary } from "@/lib/mcp-servers";

let servers: McpServerSummary[] = [];
vi.mock("@/lib/mcp-servers", () => ({ useMcpServers: () => ({ servers, error: false, refresh: async () => servers }) }));
const { CloudProviderCards } = await import("./CloudProviderCards");
const { BotEditorStore, initialState } = await import("@/state/store");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
beforeEach(() => { setLocale("en"); servers = []; host = document.createElement("div"); document.body.append(host); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); });

async function show(value: "box" | "simular" | "vps", onChange = vi.fn(), config: object = { box: { configured: true } }) {
  root ??= createRoot(host);
  const store = { state: { ...initialState, config }, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => { root!.render(createElement(BotEditorStore, { value: store as never }, createElement(CloudProviderCards, { value, onChange }))); });
  return onChange;
}
const card = (backend: string) => host.querySelector(`[data-cloud-provider=${backend}]`) as HTMLButtonElement;

it("shows both providers, Boat picked and signed in, Simular Box to connect", async () => {
  await show("box");
  expect(host.textContent).toContain("Cloud desktop from");
  expect(card("box").getAttribute("aria-pressed")).toBe("true");
  expect(card("simular").getAttribute("aria-pressed")).toBe("false");
  expect(card("box").textContent).toBe("BoatA desktop for each botSigned in");
  expect(card("simular").textContent).toBe("Simular BoxYour own Box, shared by your botsConnect");
  expect(host.querySelector("[data-testid=simular-live-view]")).toBeNull();
});

it("picking Simular Box hands the choice back; picking Boat does too", async () => {
  const onChange = await show("box");
  await act(async () => { card("simular").click(); });
  expect(onChange).toHaveBeenLastCalledWith("simular");
  await act(async () => { card("box").click(); });
  expect(onChange).toHaveBeenLastCalledWith("box");
});

it("Simular Box picked and signed in: its state, and a live view that opens Simular's own page, with no token", async () => {
  servers = [{ name: "simular-box", enabled: true, type: "http", url: "https://mcp.box.simular.ai/mcp", auth: "signed-in" }];
  await show("simular");
  expect(card("simular").getAttribute("aria-pressed")).toBe("true");
  expect(card("simular").querySelector("[data-provider-account]")?.getAttribute("data-provider-account")).toBe("signed-in");
  const link = host.querySelector("[data-testid=simular-live-view]") as HTMLAnchorElement;
  expect(link.href).toBe("https://box.simular.ai/box");
  expect(link.rel).toBe("noopener noreferrer");
});

it("Sign in when Box's card is added but signed out; and hidden where the plan's computers are the only kind", async () => {
  servers = [{ name: "simular-box", enabled: true, type: "http", url: "https://mcp.box.simular.ai/mcp", auth: "needs-sign-in" }];
  await show("simular", vi.fn(), { box: { configured: false } });
  expect(card("simular").textContent).toMatch(/Sign in$/);
  expect(card("box").textContent).toMatch(/Connect$/);
  await show("box", vi.fn(), { cloudHome: true });
  expect(host.querySelector("[data-testid=cloud-from]")).toBeNull();
});
