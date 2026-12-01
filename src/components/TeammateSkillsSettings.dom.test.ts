// @vitest-environment happy-dom
// Settings → You and your bots → Limits: "Lead bot can change teammates' skills", the server's teammateSkills, shown in
// Advanced mode to its owner or admins only, saved with PUT /api/config.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  advanced: true,
  admin: true as boolean | null,
  config: { rooms: { turnTimeoutMinutes: 5 }, features: { skillAuthoring: true }, teammateSkills: "apply" } as Record<string, unknown>,
  api: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("./settings/settings-shell", () => ({ useSettingsShell: () => ({
  ctx: { desktop: true, advanced: fixture.advanced, client: false, home: true, here: true, cloud: false, team: false, admin: true },
  page: "bots", place: { kind: "here", name: "This computer", color: null, named: true }, go: vi.fn(),
}) }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), api: fixture.api }));
vi.mock("@/state/store-select", async (original) => ({
  ...(await original<object>()),
  useStoreSelector: (selector: (state: unknown) => unknown) => selector({ config: fixture.config, instances: [] }),
  useStoreDispatch: () => fixture.dispatch,
}));
// The page's other rows read stores and routes of their own; this test is about the one row.
const none = () => null;
vi.mock("./ProfileSettings", () => ({ ProfileFields: none }));
vi.mock("./DisplayNameSetting", () => ({ DisplayNameSetting: none }));
vi.mock("./AwayEmailsSetting", () => ({ AwayEmailsSetting: none }));
vi.mock("./NewBotDialog", () => ({ DefaultBotSettings: none }));
vi.mock("./RemoteTeammatesSettings", () => ({ RemoteTeammatesSettings: none }));
vi.mock("./RoomTurnTimeoutSettings", () => ({ RoomTurnTimeoutSettings: none }));
vi.mock("./McpCallTimeoutSettings", () => ({ McpCallTimeoutSettings: none }));
vi.mock("./ThreadConcurrencySettings", () => ({ ThreadConcurrencySettings: none }));
vi.mock("./CacheKeepWarmSettings", () => ({ CacheKeepWarmSettings: none }));
vi.mock("./SkillsSection", () => ({ SkillsSection: none }));
vi.mock("./AppSettingsRows", async (original) => ({ ...(await original<object>()), NewBotEffortRow: none, ExperimentalFeaturesRow: none }));
const { BotsPage } = await import("./settings/pages/PlacePages");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
const mount = async () => {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(BotsPage)); });
};
const select = () => host.querySelector<HTMLSelectElement>("#teammate-skills");

beforeEach(() => {
  setLocale("en");
  fixture.advanced = true;
  fixture.admin = true;
  fixture.config = { rooms: { turnTimeoutMinutes: 5 }, features: { skillAuthoring: true }, teammateSkills: "apply" };
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); });

it("shows in Advanced mode under Limits, with Yes, Ask me first and No, Yes by default", async () => {
  await mount();
  const row = host.querySelector("[data-settings-block=\"limits\"] [data-settings-block=\"teammate-skills\"]");
  expect(row?.textContent).toContain("Lead bot can change teammates' skills");
  expect([...select()!.options].map((option) => [option.value, option.textContent])).toEqual([["apply", "Yes"], ["ask", "Ask me first"], ["off", "No"]]);
  expect(select()!.value).toBe("apply");
});

it("is not on the page in Simple mode", async () => {
  fixture.advanced = false;
  await mount();
  expect(select()).toBeNull();
});

it("is hidden from someone who is not the owner or an admin, and from an older server that does not say", async () => {
  fixture.admin = false;
  await mount();
  expect(select()).toBeNull();
  await act(async () => root!.unmount());
  fixture.admin = true;
  fixture.config = { rooms: { turnTimeoutMinutes: 5 }, features: { skillAuthoring: true } };
  await mount();
  expect(select()).toBeNull();
});

it("saves the choice to config.json through PUT /api/config", async () => {
  const saved = { ...fixture.config, features: { skillAuthoring: true }, teammateSkills: "ask" };
  fixture.api.mockResolvedValue(saved);
  await mount();
  await act(async () => {
    select()!.value = "ask";
    select()!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(fixture.api).toHaveBeenCalledWith("/api/config", { method: "PUT", body: JSON.stringify({ teammateSkills: "ask" }) });
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved });
});
