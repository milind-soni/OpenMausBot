// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ApiError, BotEditorStore, initialState } from "@/state/store";
import { AppBotsSheet, RemoveAppSheet, type BotsTarget } from "./AppSheets";

const bot = (name: string, more: object = {}) => ({ id: name.toLowerCase(), name, tasks: [], createdBy: "ada@acme.test", modelSelection: { instanceId: "claude" }, access: { everyone: "none", people: {} }, ...more });
const BOTS = [
  bot("Refunds"), bot("Contracts", { modelSelection: { instanceId: "plain" } }), bot("Ads"), bot("Old", { hidden: true }),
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

it("keeps the question when an app was not removed, says so plainly, and tries again", async () => {
  const onConfirm = vi.fn<() => Promise<unknown>>().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new ApiError("Slack is set up by your admin.", 403)).mockResolvedValue({});
  const onClose = vi.fn();
  await draw(createElement(RemoveAppSheet, { app: "Slack", title: "Disconnect Slack?", action: "Disconnect", line: "The team's bots can't use it any more.", onConfirm, onClose }));
  const said = () => document.querySelector("[data-app-remove] [role=alert]")?.textContent;
  await press("Disconnect");
  expect(said()).toBe("That did not go through. Try again");
  expect(document.querySelector("[data-app-remove]")!.textContent).toContain("The team's bots can't use it any more.");
  await press("Try again");
  expect(said(), "asking again changes nothing here").toBe("Slack is set up by your admin.");
  await press("Disconnect");
  expect(onClose).toHaveBeenCalledOnce();
});
