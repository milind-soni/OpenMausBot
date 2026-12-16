// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanionState } from "@/lib/companion-types";
import { setLocale } from "@/lib/i18n";
import { resetPlaceMovesForTest } from "@/lib/place-move";
import { forgetSharedSession } from "@/lib/session-reuse";
import { initialState, StoreContext } from "@/state/store";
import { fullContext } from "../settings/settings-index";
import { SettingsShellContext, type SettingsShell } from "../settings/settings-shell";
import { DevicesPage } from "../settings/pages/DevicesPage";
import { SshHostCombobox } from "./SshHostCombobox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const NOW = Date.now();
const off = { on: false, since: null };

let host: HTMLDivElement;
let root: Root;

const settle = async () => { for (let i = 0; i < 12; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const $ = <T extends Element = HTMLElement>(selector: string) => document.body.querySelector<T & HTMLElement>(selector);
const click = async (selector: string) => { await act(async () => $(selector)!.click()); await settle(); };
const type = async (selector: string, value: string) => {
  const input = $<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};

beforeEach(() => {
  setLocale("en");
  forgetSharedSession();
  resetPlaceMovesForTest();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  delete (window as unknown as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

function setupDevicesWorld(opts: {
  probeTailscale?: () => Promise<{ state: "ready" | "not-installed"; name?: string | null; https?: boolean }>;
  tailscalePeers?: () => Promise<{ tailnet: { name: string | null; magicDnsSuffix: string | null } | null; peers: Array<{ id: string; hostName: string; dnsName: string | null; addresses: string[]; os: string | null; online: boolean }> }>;
  probe?: (address: string, code: string) => Promise<unknown>;
  placeMove?: Record<string, unknown>;
  homeOffers?: string[];
  bots?: Array<Record<string, unknown>>;
} = {}) {
  const companion: CompanionState = {
    enabled: true, keepAwake: false, port: 8810, pairing: null,
    devices: [], connectedDeviceIds: [],
    routes: { wifi: { on: true, since: NOW }, relay: off, tailscale: off, https: off },
  };
  const bridge = {
    state: vi.fn(async () => companion),
    start: vi.fn(async () => companion),
    stop: vi.fn(async () => companion),
    keepAwake: vi.fn(async () => companion),
    refreshTailscale: vi.fn(async () => companion),
    ...(opts.probeTailscale ? { probeTailscale: vi.fn(opts.probeTailscale) } : {}),
    pairing: vi.fn(async () => companion),
    cloudDesktop: vi.fn(async () => companion),
    browserControl: vi.fn(async () => companion),
    routes: vi.fn(async () => companion),
    setRoute: vi.fn(async () => companion),
    setTailscale: vi.fn(async () => companion),
    setTailscaleComputers: vi.fn(async () => companion),
    revoke: vi.fn(async () => companion),
  };
  const saved = [
    { id: "local", kind: "local", name: "This computer" },
    { id: "s12345678", kind: "remote", name: "Studio Mac mini", origin: "https://studio.tail1.ts.net" },
  ];
  const environments = {
    state: vi.fn(async () => ({ localOrigin: "http://127.0.0.1:8799", remote: false, packaged: true, activeId: "local", environments: saved })),
    status: vi.fn(async () => [{ id: "s12345678", state: "connected", since: NOW, version: "0.1.200", behind: false }]),
    switch: vi.fn(async () => {}),
    forget: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
  };
  const workspaces = {
    probe: vi.fn(opts.probe ?? (async () => ({ outcome: "problem", problem: "unreachable", host: "" }))),
    add: vi.fn(async () => ({ outcome: "connected" })),
    ...(opts.tailscalePeers ? { tailscalePeers: vi.fn(opts.tailscalePeers) } : {}),
    ...(opts.homeOffers ? { homeOffers: vi.fn(async () => opts.homeOffers) } : {}),
  };
  (window as unknown as { ogb: unknown }).ogb = {
    platform: "darwin",
    app: { version: "0.1.200" },
    companion: bridge,
    environments,
    workspaces,
    companionAccount: { state: async () => ({ available: true, status: "ready", email: "ada@example.com" }) },
    ...(opts.placeMove ? { placeMove: opts.placeMove } : {}),
  };
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://127.0.0.1").pathname;
    if (path === "/api/auth/session") return Response.json({ kind: "loopback", trust: "owner" });
    if (path === "/api/auth/sessions") return Response.json({ sessions: [], current: null });
    if (path === "/api/auth/pairing") return Response.json({ pairings: [] });
    if (path === "/api/phones") return Response.json({ phones: [] });
    if (path === "/api/computers/bots") return Response.json({ now: NOW, rows: [] });
    if (path === "/api/config") return Response.json({ membership: { authority: "local", pairingCodes: true } });
    return Response.json({});
  }));

  const shell: SettingsShell = {
    ctx: fullContext({ here: true }),
    place: { kind: "computer", name: "This computer", color: null, named: false },
    page: "devices",
    anchor: null,
    go: vi.fn(),
    narrow: false,
  };
  const bots = (opts.bots ?? []) as unknown as typeof initialState.bots;
  const storeState = { ...initialState, bots, config: { profile: { email: "ada@example.com" }, managedPolicy: null } as unknown as typeof initialState.config };
  const storeValue = { state: storeState, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}) };
  const render = async () => {
    await act(async () => root.render(createElement(StoreContext.Provider, { value: storeValue },
      createElement(SettingsShellContext.Provider, { value: shell }, createElement(DevicesPage)))));
    await settle();
  };
  return { bridge, workspaces, render };
}

describe("Clean Devices UX", () => {
  it("passively detects a running Tailscale on open without enabling any route", async () => {
    const { bridge, render } = setupDevicesWorld({
      probeTailscale: async () => ({ state: "ready", name: "ada-mac.tail1.ts.net", https: true }),
    });
    await render();
    expect(bridge.probeTailscale).toHaveBeenCalledOnce();
    expect(bridge.setTailscaleComputers).not.toHaveBeenCalled();
    expect(bridge.refreshTailscale).not.toHaveBeenCalled();

    await click("[data-devices-tab=this-computer]");
    expect($("[data-network-state]")?.getAttribute("data-network-state")).toBe("ready");
    expect($("[data-network-line]")?.textContent).toContain("Tailscale is running as ada‑mac");
    expect($("[data-network-share]")?.getAttribute("aria-checked")).toBe("false");
  });

  it("lets people switch device modes in one click via mode cards and surfaces live-probed Tailscale peers first", async () => {
    const { render } = setupDevicesWorld({
      tailscalePeers: async () => ({
        tailnet: { name: "tail1.ts.net", magicDnsSuffix: "tail1.ts.net" },
        peers: [
          { id: "p-nas", hostName: "nas-box", dnsName: "nas-box.tail1.ts.net", addresses: ["100.64.0.2"], os: "linux", online: true },
          { id: "p-mac", hostName: "office-mac", dnsName: "office-mac.tail1.ts.net", addresses: ["100.64.0.3"], os: "macos", online: true },
        ],
      }),
      probe: async (address: string) =>
        address.includes("office-mac")
          ? { outcome: "found", label: "Office Mac", version: "0.1.200", transport: "tailscale" }
          : { outcome: "problem", problem: "unreachable", host: address },
    });
    await render();
    await click("[data-add-device]");
    await click("[data-add-kind=phone]");
    expect($("[data-add-panel]")?.getAttribute("data-add-step")).toBe("phone");

    // Switch straight to Computer in one click via the mode cards strip without pressing Back.
    await click("[data-add-kind=computer]");
    expect($("[data-add-panel]")?.getAttribute("data-add-step")).toBe("computer");
    expect($("[data-add-computer-mode=connect]")?.getAttribute("aria-pressed")).toBe("true");

    const peerButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-tailscale-peer]")];
    expect(peerButtons.map((btn) => btn.getAttribute("data-tailscale-peer"))).toEqual([
      "office-mac.tail1.ts.net",
      "nas-box.tail1.ts.net",
    ]);
    expect(peerButtons[0]!.hasAttribute("data-tailscale-peer-ready")).toBe(true);
    expect(peerButtons[0]!.textContent).toContain("Office Mac");

    // Clicking the ready peer selects it immediately with its found label shown.
    await click("[data-tailscale-peer='office-mac.tail1.ts.net']");
    expect($<HTMLInputElement>("[data-own-server-link]")?.value).toBe("office-mac.tail1.ts.net");
    expect($("[data-connect-found]")?.textContent).toContain("Office Mac");
  });

  it("moves bots directly from a device's details and supports moving moved bots back", async () => {
    const start = vi.fn(async () => ({ started: true }));
    const facts = vi.fn(async (botId: string, key: string) => ({
      bot: { id: botId, name: botId === "b1" ? "Scout" : "Writer" },
      to: { key, name: key === "computer" ? "This computer" : "Studio Mac mini" },
      from: key === "computer" ? { key: "s12345678", name: "Studio Mac mini" } : undefined,
      ai: null,
      folder: null,
    }));
    const { render } = setupDevicesWorld({
      homeOffers: ["s12345678"],
      bots: [
        { id: "b1", name: "Scout", color: "green" },
        { id: "b2", name: "Writer", color: "purple" },
        { id: "b3", name: "RemoteBot", color: "orange", movedTo: { state: "moved", team: { id: "place-s12345678", name: "Studio Mac mini" } } },
      ],
      placeMove: {
        state: vi.fn(async () => ({
          on: true,
          places: [{ key: "s12345678", name: "Studio Mac mini", state: "ready" }],
          sources: [{ key: "s12345678", name: "Studio Mac mini", state: "ready" }],
          moves: [],
          here: { name: "This computer" },
        })),
        facts,
        start,
        cancel: vi.fn(async () => ({ cancelled: true, moves: [] })),
        retry: vi.fn(async () => ({ moves: [] })),
        seen: vi.fn(async () => ({ moves: [] })),
        open: vi.fn(async () => ({ opened: true })),
        onChanged: vi.fn(() => () => {}),
      },
    });
    await render();
    await click("[data-device-node='place:s12345678']");

    // Shows Move a bot here, Make home, and Move back for the bot already living there.
    expect($("[data-device-move-bot]")).not.toBeNull();
    expect($("[data-device-make-home='s12345678']")).not.toBeNull();
    expect($("[data-device-move-back='b3']")).not.toBeNull();

    // Open inline bot picker, pick Scout, and confirm.
    await click("[data-device-move-bot]");
    expect($("[data-device-move-picker]")).not.toBeNull();
    await click("[data-device-move-choice='b1']");
    expect(facts).toHaveBeenCalledWith("b1", "s12345678");
    expect($("[data-place-move-confirm='s12345678']")).not.toBeNull();
    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button, [role=dialog] button")].at(-1)!;
    await act(async () => confirmBtn.click());
    await settle();
    expect(start).toHaveBeenCalledWith("b1", "s12345678");

    // Move RemoteBot back to this computer.
    await click("[data-device-move-back='b3']");
    expect(facts).toHaveBeenCalledWith("b3", "computer");
    expect($("[data-move-back-confirm='s12345678']")).not.toBeNull();
  });

  it("filters SSH config hosts live in SshHostCombobox and falls back to typing a custom address", async () => {
    const hosts = [
      { name: "prod-eu", hostname: "10.0.0.1", user: "ops", port: 22 },
      { name: "mac-mini", hostname: "mini.local", user: "ada", port: 22 },
      { name: "gpu-box", hostname: "gpu.tail1.ts.net", user: "ml", port: 2222 },
      { name: "staging", hostname: "10.0.0.2", user: "ops", port: 22 },
    ];
    let chosen = "prod-eu";
    let typed = "";
    const rerender = async () => {
      await act(async () => root.render(createElement(SshHostCombobox, {
        hosts,
        chosen,
        onChoose: (next) => { chosen = next; },
        typed,
        onType: (next) => { typed = next; },
        disabled: false,
      })));
      await settle();
    };
    await rerender();
    expect($("[data-setup-host-search]")).not.toBeNull();

    await type("[data-setup-host-search]", "gpu");
    await rerender();
    expect(chosen).toBe("gpu-box");
    expect([...document.querySelectorAll("[data-setup-host]")].map((el) => el.getAttribute("data-setup-host"))).toEqual(["gpu-box", "other"]);

    await type("[data-setup-host-search]", "root@new.example.com");
    await rerender();
    expect(typed).toBe("root@new.example.com");
    expect($("[data-setup-address]")).not.toBeNull();
  });
});
