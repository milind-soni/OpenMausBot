// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { setAdvancedMode } from "@/lib/interface-mode";
import { setLocale } from "@/lib/i18n";
import { RailFoot } from "./RailFoot";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.body.innerHTML = "";
  delete (window as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

it("the rail's own page draws its foot once the page beside can open what it asks for, and asks only by name", async () => {
  setLocale("en");
  // The rail's page has no server session of its own to read here: whatever it asks the server, the answer is no.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "no" }), { status: 401, headers: { "content-type": "application/json" } })));
  let tell: (unread: boolean | null) => void = () => {};
  const railAct = vi.fn(async () => {});
  Object.assign(window, { ogb: {
    rail: { act: railAct, onUnread: (callback: (unread: boolean | null) => void) => { tell = callback; return () => {}; } },
    cloudAccount: {
      state: async () => ({ status: "connected", entitlement: { plan: "pro", status: "active", expiresAt: null, version: 1 } }),
      onState: () => () => {},
    },
    cloudPlan: { state: async () => ({ status: "paid", tier: "pro", usage: { tier: "pro", resetsAt: Date.UTC(2026, 11, 8), upgrades: [], meters: [{ kind: "computerHours", used: 270, max: 300 }] } }) },
  } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), onMenu = vi.fn();
  await act(async () => { root.render(createElement(RailFoot, { onMenu, computerId: null })); });
  expect(host.querySelector("[data-rail-shortcuts]"), "nothing until the page beside says it can open them").toBeNull();
  expect(onMenu).toHaveBeenLastCalledWith(false);

  await act(async () => { tell(false); });
  const plan = host.querySelector<HTMLButtonElement>('[data-sidebar-shortcut="plan"]');
  expect(plan).not.toBeNull();
  expect(plan!.querySelector("[data-usage-dial]")?.getAttribute("data-usage-dial")).toBe("near");
  expect(host.querySelector('[data-sidebar-shortcut="announcements"] [data-shortcut-dot]')).toBeNull();
  expect(host.querySelector('[data-sidebar-shortcut="help"]')).not.toBeNull();
  expect(host.querySelector("[data-rail-usage]"), "no ring while another place is on screen").toBeNull();
  await act(async () => { plan!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-sidebar-shortcut="announcements"]')!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-sidebar-shortcut="team-map"]')!.click(); });
  expect(railAct.mock.calls).toEqual([["plan"], ["announcements"], ["team-map"]]);

  await act(async () => { tell(true); });
  expect(host.querySelector('[data-sidebar-shortcut="announcements"] [data-shortcut-dot]')).not.toBeNull();

  await act(async () => { tell(null); });
  expect(host.querySelector("[data-rail-shortcuts]"), "a page beside that can't open them: the foot goes").toBeNull();
  await act(async () => { root.unmount(); });
});

it("keeps the rail expanded when Help closes while usage is still open", async () => {
  setLocale("en");
  setAdvancedMode(true);
  const engines = [{ engine: "claude", name: "Claude", driver: "claude", window: "weekly", usedPercent: 41, resetsAt: Date.now() + 60000, blocked: false }];
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).includes("/api/limit-resets") ? { workspaceRun: "first", checkedAt: Date.now(), engines } : {})));
  vi.stubGlobal("ogb", { rail: { onUnread: (tell: (unread: boolean) => void) => { tell(false); return () => {}; } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host), onMenu = vi.fn();
  try {
    await act(async () => { root.render(createElement(RailFoot, { onMenu, computerId: "local" })); });
    const ring = host.querySelector<HTMLButtonElement>('[data-rail-usage="claude"] button')!;
    const help = host.querySelector('[data-sidebar-shortcut="help"]')!.closest("button")!;
    await act(async () => { ring.click(); });
    expect(onMenu).toHaveBeenLastCalledWith(true);
    await act(async () => { help.click(); });
    expect(help.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { help.click(); });
    expect(help.getAttribute("aria-expanded")).toBe("false");
    expect(ring.getAttribute("aria-expanded")).toBe("true");
    expect(onMenu).toHaveBeenLastCalledWith(true);
    await act(async () => { ring.click(); });
    expect(onMenu).toHaveBeenLastCalledWith(false);
  } finally { await act(async () => { root.unmount(); }); }
});

it("drops the first workspace's provider controls even when the readiness reset and ready signal arrive together", async () => {
  setAdvancedMode(true);
  let tell: (value: boolean | null) => void = () => {};
  vi.stubGlobal("ogb", { rail: { onUnread: (listener: typeof tell) => { tell = listener; return () => {}; } } });
  const engines = [{ engine: "codex", name: "Codex", driver: "codex", window: "weekly", usedPercent: 100, blocked: true, held: true, resetsAt: null }];
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).includes("/api/limit-resets") ? { workspaceRun: "first", engines } : {})));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host), onMenu = vi.fn();
  try {
    await act(async () => { root.render(createElement(RailFoot, { onMenu, computerId: "local" })); });
    await act(async () => { tell(false); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-rail-usage="codex"] button')!.click(); });
    expect(host.querySelector("[data-rail-usage-release]")).not.toBeNull();
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    await act(async () => { tell(null); tell(false); });
    expect(host.querySelector("[data-rail-shortcuts]")).not.toBeNull();
    expect(host.querySelector("[data-rail-usage]")).toBeNull();
    expect(onMenu).toHaveBeenLastCalledWith(false);
  } finally { await act(async () => { root.unmount(); }); }
});
