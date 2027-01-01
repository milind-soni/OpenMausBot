// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  services: {} as Record<string, unknown>,
  memory: null as { services: Record<string, unknown>; authoritative: boolean } | null,
}));

vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/connectors/catalog") {
      return { cards: [{ slug: "apollo", label: "Apollo", blurb: "leads", logo: null, domain: null }], source: "api", configured: true, mode: "self-hosted" };
    }
    if (path.startsWith("/api/connectors?services=")) return { services: fixture.services };
    if (init?.method === "DELETE") return {};
    throw new Error(`unexpected ${path}`);
  }),
  useStore: () => ({
    state: { pluginsSurface: "apps", bots: [], instances: [], config: null },
    dispatch: vi.fn(),
  }),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/connected-apps", () => ({
  preloadConnectedApps: vi.fn(async () => ({ services: fixture.services, authoritative: true })),
  connectorStatusMemory: () => fixture.memory,
  rememberConnectorStatus: () => {},
}));
vi.mock("@/lib/connected-apps-cache", () => ({ readCachedInventory: () => null, writeCachedInventory: () => {} }));
vi.mock("@/lib/connector-oauth", () => ({
  reserveConnectionPage: () => ({ open: async () => true, cancel: () => {} }),
  reusableConnectionUrl: () => null,
}));
vi.mock("@/lib/product-events", () => ({ connectorConnect: vi.fn() }));
vi.mock("./McpServersPanel", () => ({ McpServersPanel: () => null }));
vi.mock("./github/GithubAppCard", () => ({ GITHUB_CARD_SEARCH: "github git", GITHUB_CARD_CATEGORIES: ["Developer tools"], GithubAppCard: () => null }));
vi.mock("@/lib/github-sign-in", () => ({ useGithubConnected: () => null, useGithubShown: () => true }));
vi.mock("./XCard", () => ({ X_CARD_SEARCH: "x", XCard: () => null }));
vi.mock("./PostizCard", () => ({ PostizCard: () => null }));
vi.mock("./EmailCard", () => ({ EmailCard: () => null }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

import { api } from "@/state/store";
import { preloadConnectedApps } from "@/lib/connected-apps";
const { PluginsPanel } = await import("./PluginsPanel");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const open = async () => {
  await act(async () => root.render(createElement(PluginsPanel)));
  await flush();
};
const tile = () => host.querySelector<HTMLElement>('[data-app-tile="apollo"]')!;
const byLabel = (scope: ParentNode, label: string) =>
  Array.from(scope.querySelectorAll("button")).find((candidate) => candidate.textContent === label || candidate.getAttribute("aria-label") === label);
const deletes = () => vi.mocked(api).mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === "DELETE");

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fixture.services = { apollo: { connected: true, accounts: [{ id: "ca_old", alias: "work", status: "ACTIVE" }] } };
  fixture.memory = null;
  vi.mocked(api).mockClear();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await act(async () => root.unmount());
  host.remove();
  document.body.querySelector("[role=alertdialog]")?.closest(".fixed")?.remove();
});

it("calls an account without a label by its name in the app and its id, for the eye and for a screen reader, and sends no label when it is connected again", async () => {
  fixture.services = { apollo: { connected: true, accounts: [
    { id: "ca_1", name: "ada@example.com", status: "ACTIVE" }, { id: "ca_2", name: "grace@example.com", status: "EXPIRED" }, { id: "ca_3", alias: "work", name: "ada@acme.com", status: "ACTIVE" },
  ] } };
  await open();
  const rows = [...tile().querySelectorAll<HTMLElement>("span[title*=ca_]")];
  expect(rows.map((row) => [row.textContent, row.title])).toEqual([
    ["ada@example.com (ca_1) · active", "ada@example.com · ca_1 · active"], ["work · active", "work · ada@acme.com · ca_3 · active"], ["grace@example.com (ca_2) · expired", "grace@example.com · ca_2 · expired"],
  ]);
  // Two of them can differ only at the end, so a narrow tile shows them whole.
  for (const row of rows) for (let box: HTMLElement | null = row; box && box !== tile(); box = box.parentElement) expect(box.className).not.toMatch(/truncate|line-clamp|overflow-hidden|nowrap/);
  expect(byLabel(tile(), "Disconnect ada@example.com (ca_1) from Apollo")).toBeTruthy();
  await act(async () => { byLabel(tile(), "Reconnect grace@example.com (ca_2) to Apollo")!.click(); });
  await flush();
  expect(vi.mocked(api).mock.calls.slice(-2)).toEqual([["/api/connectors/apollo/accounts/ca_2", { method: "DELETE" }], ["/api/connectors/apollo/authorize", { method: "POST" }]]);
});

it("calls an app's only account by its name alone", async () => {
  fixture.services = { apollo: { connected: true, accounts: [{ id: "ca_1", name: "ada@example.com", status: "ACTIVE" }] } };
  await open();
  const row = tile().querySelector<HTMLElement>("span[title*=ca_]")!;
  expect([row.textContent, row.title]).toEqual(["ada@example.com · active", "ada@example.com · ca_1 · active"]);
  expect(byLabel(tile(), "Disconnect ada@example.com from Apollo")).toBeTruthy();
});

describe("disconnecting an app account", () => {
  it("asks in the page, and removes only that account after the confirm button", async () => {
    const nativeConfirm = vi.fn(() => true);
    vi.stubGlobal("confirm", nativeConfirm);
    await open();
    await act(async () => { byLabel(tile(), "Disconnect work from Apollo")!.click(); });
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(deletes()).toEqual([]);
    const dialog = document.body.querySelector("[role=alertdialog]");
    expect(dialog?.textContent).toContain("“work” (ca_old)");
    expect(dialog?.textContent).toContain("Only this Apollo account will be disconnected");
    await act(async () => { byLabel(dialog!, "Disconnect")!.click(); });
    await flush();
    expect(deletes()).toEqual([["/api/connectors/apollo/accounts/ca_old", { method: "DELETE" }]]);
    expect(document.body.querySelector("[role=alertdialog]")).toBeNull();
  });

  it("keeps the account gone when a list asked for before arrives after", async () => {
    let arrive = () => {};
    const before = fixture.services;
    vi.mocked(preloadConnectedApps).mockImplementationOnce(() => new Promise((resolve) => { arrive = () => resolve({ services: before as never, authoritative: true }); }));
    fixture.memory = { services: before, authoritative: true };
    await open();
    await act(async () => { byLabel(tile(), "Disconnect work from Apollo")!.click(); });
    fixture.services = { apollo: { connected: false, accounts: [] } };
    await act(async () => { byLabel(document.body.querySelector("[role=alertdialog]")!, "Disconnect")!.click(); });
    await flush();
    expect(byLabel(tile(), "Disconnect work from Apollo")).toBeUndefined();
    await act(async () => { arrive(); });
    await flush();
    expect(byLabel(tile(), "Disconnect work from Apollo")).toBeUndefined();
  });

  it("leaves the account connected when the confirm is cancelled", async () => {
    await open();
    await act(async () => { byLabel(tile(), "Disconnect work from Apollo")!.click(); });
    const dialog = document.body.querySelector("[role=alertdialog]")!;
    await act(async () => { byLabel(dialog, "Cancel")!.click(); });
    expect(deletes()).toEqual([]);
    expect(document.body.querySelector("[role=alertdialog]")).toBeNull();
    expect(byLabel(tile(), "Disconnect work from Apollo")).toBeTruthy();
  });
});
