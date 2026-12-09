// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { AppState, Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  state: null as AppState | null,
  calls: [] as Array<[string, unknown]>,
  requestPermission: vi.fn(async () => "granted" as NotificationPermission),
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: async (path: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      fixture.calls.push([path, body]);
      const botId = path.split("/").pop() ?? "";
      const existing = (fixture.state?.bots ?? []).find((one) => one.id === botId) ?? {};
      return { bot: { ...existing, ...body } };
    },
    useStore: () => ({
      state: fixture.state ?? original.initialState,
      dispatch: fixture.dispatch,
    }),
  };
});

vi.mock("@/lib/notify", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/notify")>(),
  requestNotificationPermission: () => fixture.requestPermission(),
}));

const { initialState } = await import("@/state/store");
const { TeamSettingsDialog } = await import("./TeamSettingsDialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const makeBot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  id,
  threadId: `${id}-t`,
  name,
  title: "",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "claude", model: "opus" },
  section: "Ops",
  messages: [],
  ...extra,
}) as Bot;

const stateWith = (bots: Bot[], teamName?: string): AppState => ({
  ...initialState,
  config: teamName ? { team: { id: "acme", name: teamName } } : null,
  bots,
}) as unknown as AppState;

let root: Root;
let host: HTMLDivElement;

const renderDialog = (team = "Ops") =>
  act(() => {
    root.render(createElement(TeamSettingsDialog, { team, onClose: () => {} }));
  });

const dialog = () => document.querySelector<HTMLElement>('[data-testid="team-settings-dialog"]')!;
const tabButton = (label: string) =>
  [...dialog().querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => el.textContent === label)!;
const radioByLabel = (label: string) =>
  [...dialog().querySelectorAll<HTMLLabelElement>("label")]
    .find((el) => el.textContent?.includes(label))!
    .querySelector<HTMLInputElement>('input[type="radio"]')!;
const applyButton = () =>
  [...dialog().querySelectorAll<HTMLButtonElement>("button")]
    .find((el) => el.textContent?.startsWith("Apply to "))!;
const previewRows = () =>
  [...dialog().querySelectorAll<HTMLLIElement>('[data-testid="team-settings-rows"] li')]
    .map((li) => [...li.querySelectorAll("span")].map((span) => span.textContent ?? ""));

beforeEach(() => {
  setLocale("en");
  fixture.dispatch.mockReset();
  fixture.calls.length = 0;
  fixture.requestPermission.mockClear();
  fixture.state = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
  document.body.innerHTML = "";
});

describe("TeamSettingsDialog Notifications tab", () => {
  it("turns notifications Off without requesting browser permission and patches only changed bots", async () => {
    const bots = [
      makeBot("quiet", "Quiet", { notifications: false }),
      makeBot("scout", "Scout", { notifications: true }),
      makeBot("ada", "Ada", { notifications: true, busy: true }),
    ];
    fixture.state = stateWith(bots);

    await renderDialog();
    await act(async () => {
      tabButton("Notifications").click();
    });

    expect(tabButton("Notifications").getAttribute("aria-selected")).toBe("true");
    expect(applyButton().disabled).toBe(true);
    expect(dialog().querySelector('[data-testid="team-settings-rows"]')).toBeNull();

    await act(async () => {
      radioByLabel("Off").click();
    });

    expect(previewRows()).toEqual([
      ["Quiet", "Already set"],
      ["Scout", "Will change"],
      ["Ada", "Will change"],
    ]);
    expect(applyButton().textContent).toBe("Apply to 2 bots");
    expect(applyButton().disabled).toBe(false);

    await act(async () => {
      applyButton().click();
    });

    expect(fixture.requestPermission).toHaveBeenCalledTimes(0);
    expect(fixture.calls).toEqual([
      ["/api/bots/scout", { notifications: false }],
      ["/api/bots/ada", { notifications: false }],
    ]);
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "botPatched",
      bot: expect.objectContaining({ id: "scout", notifications: false }),
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "botPatched",
      bot: expect.objectContaining({ id: "ada", notifications: false }),
    });
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe("2 applied · 1 already set · 0 skipped");
  });

  it("turns notifications On and requests browser permission once when applying > 0", async () => {
    const bots = [
      makeBot("quiet", "Quiet", { notifications: false }),
      makeBot("scout", "Scout", { notifications: false }),
      makeBot("ada", "Ada", { notifications: true }),
    ];
    fixture.state = stateWith(bots);

    await renderDialog();
    await act(async () => {
      tabButton("Notifications").click();
    });
    await act(async () => {
      radioByLabel("On").click();
    });

    expect(previewRows()).toEqual([
      ["Quiet", "Will change"],
      ["Scout", "Will change"],
      ["Ada", "Already set"],
    ]);
    expect(applyButton().textContent).toBe("Apply to 2 bots");

    await act(async () => {
      applyButton().click();
    });

    expect(fixture.requestPermission).toHaveBeenCalledTimes(1);
    expect(fixture.calls).toEqual([
      ["/api/bots/quiet", { notifications: true }],
      ["/api/bots/scout", { notifications: true }],
    ]);
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe("2 applied · 1 already set · 0 skipped");
  });

  it("does not request permission or patch when all bots already have notifications On", async () => {
    const bots = [
      makeBot("scout", "Scout", { notifications: true }),
      makeBot("unset", "Unset", { notifications: undefined as unknown as boolean }),
    ];
    fixture.state = stateWith(bots);

    await renderDialog();
    await act(async () => {
      tabButton("Notifications").click();
    });
    await act(async () => {
      radioByLabel("On").click();
    });

    expect(previewRows()).toEqual([
      ["Scout", "Already set"],
      ["Unset", "Already set"],
    ]);
    expect(applyButton().disabled).toBe(true);

    await act(async () => {
      applyButton().click();
    });

    expect(fixture.calls).toEqual([]);
    expect(fixture.requestPermission).toHaveBeenCalledTimes(0);
  });

  it("uses wrapping flex in 3-tab personal mode and a 2x2 mobile grid in 4-tab Team Cloud mode", async () => {
    const bots = [makeBot("scout", "Scout")];
    fixture.state = stateWith(bots);

    await renderDialog();
    const personalTablist = dialog().querySelector<HTMLElement>('[role="tablist"]')!;
    expect([...personalTablist.querySelectorAll('[role="tab"]')].map((el) => el.textContent)).toEqual([
      "Approval level",
      "Model and effort",
      "Notifications",
    ]);
    expect(personalTablist.classList.contains("flex")).toBe(true);
    expect(personalTablist.classList.contains("flex-wrap")).toBe(true);
    expect(personalTablist.classList.contains("grid-cols-2")).toBe(false);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    fixture.state = stateWith(bots, "Acme");
    await renderDialog();

    const teamTablist = dialog().querySelector<HTMLElement>('[role="tablist"]')!;
    expect([...teamTablist.querySelectorAll('[role="tab"]')].map((el) => el.textContent)).toEqual([
      "Approval level",
      "Model and effort",
      "Notifications",
      "Access",
    ]);
    expect(teamTablist.classList.contains("grid")).toBe(true);
    expect(teamTablist.classList.contains("grid-cols-2")).toBe(true);
    expect(teamTablist.classList.contains("sm:flex")).toBe(true);
  });
});
