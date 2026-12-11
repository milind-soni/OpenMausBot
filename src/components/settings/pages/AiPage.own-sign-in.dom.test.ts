// @vitest-environment happy-dom
// Settings → AI for a Team Cloud member who isn't an admin: the admin's providers stay hidden, but the member's own
// Claude subscription sign-in is there, so they can connect their own account.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";

const fixture = vi.hoisted(() => ({ state: { instances: [] as InstanceInfo[], bots: [], config: {} as Record<string, unknown> }, admin: false as boolean | null, team: {} as object | null }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: () => {}, refreshInstances: async () => {}, refreshModels: async () => {} }),
  api: async () => ({}),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/team-people", async (original) => ({ ...await original<typeof import("@/state/team-people")>(), useTeamPeople: () => fixture.team }));
vi.mock("@/lib/companion-bridge", () => ({ pageIsThisComputer: () => true }));

const { AiPage } = await import("./AiPage");

// What the server sends a member: read-only, their own sign-in, no install details.
const memberClaude = (authenticated: boolean): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", readOnly: true, ownSignIn: true,
  authentication: { method: "paste-code" }, models: { default: "m", options: [] }, snapshot: { state: "available", authenticated },
} as InstanceInfo);
const shell = { ctx: { advanced: false }, place: { name: "Home" }, page: "ai", anchor: null, go: () => {} } as unknown as SettingsShell;

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.state = { instances: [memberClaude(false)], bots: [], config: {} };
  fixture.admin = false;
  fixture.team = {};
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const show = async () => {
  await act(async () => { root.render(createElement(SettingsShellContext.Provider, { value: shell }, createElement(AiPage))); });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};

describe("Settings → AI for a team member who isn't an admin", () => {
  it("offers the member's own Claude sign-in", async () => {
    await show();
    expect(container.querySelector('[data-own-sign-in="claude"]')).not.toBeNull();
    expect(container.textContent).toContain("Open Claude sign-in");
    expect(container.querySelector('[data-settings-block="providers"]')).toBeNull();
  });

  it("shows nothing extra to an owner or admin, who has the full Providers list", async () => {
    fixture.admin = true;
    await show();
    expect(container.querySelector("[data-own-sign-in-settings]")).toBeNull();
    expect(container.querySelector('[data-settings-block="providers"]')).not.toBeNull();
  });
});
