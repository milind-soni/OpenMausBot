// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ApiError, BotEditorStore, initialState } from "@/state/store";
import { AppBotsSheet, RemoveAppSheet, type BotsTarget } from "./AppSheets";

const bot = (name: string, more: object = {}) => ({ id: name.toLowerCase(), name, tasks: [], createdBy: "ada@acme.test", modelSelection: { instanceId: "claude" }, access: { everyone: "none", people: {} }, ...more });
const BOTS = [
  bot("Refunds", { mcpOptIns: ["vinted"] }), bot("Contracts", { modelSelection: { instanceId: "plain" } }), bot("Ads"), bot("Old", { hidden: true }),
  bot("MausBot", { defaultBot: { person: "ada@acme.test" } }), bot("Seedling", { chiefOfStaff: true, createdBy: undefined }),
];
const INSTANCES = [{ instanceId: "claude", capabilities: { composioMcp: true } }, { instanceId: "plain", capabilities: { composioMcp: false } }];
const dispatch = vi.fn();
let host: HTMLDivElement, root: Root;
const draw = (view: ReactNode) => act(async () => root.render(createElement(BotEditorStore, {
  value: { state: { ...initialState, bots: BOTS, instances: INSTANCES }, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} } as never, children: view,
})));
const press = (name: string) => act(async () => [...document.querySelectorAll("button")].find((each) => each.textContent === name)!.click());

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); setLocale("en"); dispatch.mockReset(); host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("offers the team's own bots by name, and for an app only those whose AI can use one", async () => {
  const offered = async (target: BotsTarget) => {
    await draw(createElement(AppBotsSheet, { key: target.id, target, connected: ["slack"], servers: [], onClose: () => {} }));
    return [...document.querySelectorAll("[data-app-bots] li")].map((row) => row.textContent);
  };
  expect(await offered({ kind: "app", id: "slack", label: "Slack" })).toEqual(["Ads", "Refunds"]);
  expect(await offered({ kind: "mcp", id: "handbook", label: "Handbook" })).toEqual(["Ads", "Contracts", "Refunds"]);
});

it("shows a server for chosen bots as on for those only, sends the one switch, and puts it back with the reason when it was refused", async () => {
  const saves: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://x");
    if (init?.method !== "PATCH") return Response.json({ servers: [] });
    saves.push([pathname, JSON.parse(String(init.body))]);
    return Response.json({ error: "Ads is working right now." }, { status: 409 });
  }));
  await draw(createElement(AppBotsSheet, { target: { kind: "mcp", id: "vinted", label: "Vinted" }, connected: [], servers: [{ name: "vinted", enabled: true, optIn: true }], onClose: () => {} }));
  const switches = () => [...document.querySelectorAll<HTMLElement>('[data-app-bots] [role="switch"]')];
  const on = () => switches().filter((each) => each.getAttribute("aria-checked") === "true").map((each) => each.getAttribute("aria-label"));
  expect(on()).toEqual(["Refunds can use Vinted"]);
  await act(async () => switches()[0]!.click());
  await vi.waitFor(() => expect(document.querySelector("[data-app-bots] [role=alert]")?.textContent).toBe("Ads is working right now."));
  expect(saves).toEqual([["/api/bots/ads", { mcpSwitch: { name: "vinted", on: true } }]]);
  expect(on()).toEqual(["Refunds can use Vinted"]);
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps the question when an app was not removed, says so plainly, and tries again", async () => {
  const onConfirm = vi.fn<() => Promise<unknown>>().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new ApiError("Slack is set up by your admin.", 403)).mockResolvedValue({});
  const onClose = vi.fn();
  await draw(createElement(RemoveAppSheet, { app: "Slack", title: "Disconnect Slack?", action: "Disconnect", line: "The team's bots can't use it any more.", onConfirm, onClose }));
  const said = () => document.querySelector("[data-app-remove] [role=alert]")?.textContent;
  await press("Disconnect");
  expect(said()).toBe("That didn't work. Try again");
  expect(document.querySelector("[data-app-remove]")!.textContent).toContain("The team's bots can't use it any more.");
  await press("Try again");
  expect(said(), "asking again changes nothing here").toBe("Slack is set up by your admin.");
  await press("Disconnect");
  expect(onClose).toHaveBeenCalledOnce();
});
