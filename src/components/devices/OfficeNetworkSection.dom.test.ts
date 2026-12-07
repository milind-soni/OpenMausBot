// @vitest-environment happy-dom
// The Office network section over a fake server: only a Team Cloud's admin sees it; it lists each connector's state,
// adding one shows the program's one-time command, and Remove asks first.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { fullContext, type SettingsContext } from "../settings/settings-index";
import { SettingsShellContext, type SettingsShell } from "../settings/settings-shell";
import { OfficeNetworkSection } from "./OfficeNetworkSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const RUN = "node network-connector.mjs --cloud https://acme.example --code ncc_one-time";
let host: HTMLDivElement, root: Root;
let requests: Array<{ method: string; path: string; body?: unknown }>;
let connectors: Array<Record<string, unknown>>;

beforeEach(() => {
  setLocale("en");
  requests = [];
  connectors = [{ id: "nc_head-office01", name: "Head office", sites: ["snipeit.corp:443"], enrolled: true, online: true, reaches: ["snipeit.corp:443"] }];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://x").pathname, method = init?.method ?? "GET";
    requests.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === "/api/network-connectors" && method === "POST") {
      const made = { id: "nc_warehouse001", name: "Warehouse", sites: ["helpdesk.corp:443"], enrolled: false, online: false, reaches: null };
      connectors = [...connectors, made];
      return Response.json({ connector: made, install: { download: "https://acme.example/network-connector.mjs", run: RUN } }, { status: 201 });
    }
    if (path === "/api/network-connectors") return Response.json({ connectors });
    if (method === "DELETE") { connectors = connectors.filter((one) => path !== `/api/network-connectors/${one.id}`); return Response.json({ ok: true }); }
    return Response.json({ error: "not here" }, { status: 404 });
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function render(over: Partial<SettingsContext>) {
  const shell: SettingsShell = { ctx: fullContext({ cloud: true, here: false, desktop: false, ...over }), place: { name: "Acme", kind: "cloud", color: null, named: true }, page: "devices", anchor: null, go: vi.fn() };
  await act(async () => { root.render(createElement(SettingsShellContext.Provider, { value: shell }, createElement(OfficeNetworkSection))); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const button = (label: string) => [...document.querySelectorAll("button")].find((one) => one.textContent?.trim() === label)!;
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

it("shows nothing to a member, or off a Team Cloud, and asks the server nothing", async () => {
  await render({ team: true, admin: false });
  await render({ team: false, admin: true });
  expect(host.textContent).toBe("");
  expect(requests).toEqual([]);
});

it("lists a team admin's connectors, adds one with its one-time command, and removes one only once confirmed", async () => {
  await render({ team: true, admin: true });
  expect(host.querySelector("[data-office-connector=nc_head-office01]")?.textContent).toContain("Online");

  await act(async () => button("Add connector").click());
  type(host.querySelector("[data-office-network-form] input")!, "Warehouse");
  type(host.querySelector("[data-office-network-form] textarea")!, "helpdesk.corp:443\n");
  await act(async () => button("Add").click());
  expect(requests.find((one) => one.method === "POST")?.body).toEqual({ name: "Warehouse", sites: ["helpdesk.corp:443"] });
  expect(host.querySelector("[data-office-network-install]")?.textContent).toContain(RUN);
  expect(host.querySelector("[data-office-connector=nc_warehouse001]")?.textContent).toContain("Not set up yet");

  await act(async () => [...host.querySelectorAll<HTMLButtonElement>("[data-office-connector=nc_warehouse001] button")].find((one) => one.textContent === "Remove")!.click());
  expect(requests.some((one) => one.method === "DELETE"), "nothing is removed before it is confirmed").toBe(false);
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((one) => !host.contains(one) && one.textContent?.trim() === "Remove")!.click());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(requests.filter((one) => one.method === "DELETE").map((one) => one.path)).toEqual(["/api/network-connectors/nc_warehouse001"]);
  expect(host.querySelector("[data-office-connector=nc_warehouse001]")).toBeNull();
});
