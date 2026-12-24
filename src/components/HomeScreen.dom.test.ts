// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HomeBridge, HomeView } from "../../electron/home-window.mjs";
import { setLocale } from "@/lib/i18n";
import { HomeScreen } from "./HomeScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
function bridgeOf(view: HomeView, remove?: HomeBridge["remove"]) {
  return { state: vi.fn(async () => view), onState: vi.fn(() => () => {}), retry: vi.fn(async () => view), signIn: vi.fn(async () => {}), repair: vi.fn(async () => {}),
    ...(remove ? { remove } : {}) } satisfies HomeBridge;
}
async function mount(bridge: HomeBridge, manage?: () => Promise<void>) {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(HomeScreen, { bridge, ...(manage ? { manage } : {}) })); });
  await settle();
}
const click = async (selector: string) => { const element = host.querySelector<HTMLElement>(selector); expect(element, selector).toBeTruthy(); await act(async () => { element!.click(); }); await settle(); };
beforeEach(() => { setLocale("en"); host = document.createElement("div"); document.body.append(host); Object.assign(window, { ogb: {} }); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); });

it("an ended Cloud: Buy again on the Cloud page, and Remove from list asked first in plain words; the Admin's no is said", async () => {
  const remove = vi.fn(async () => "refused" as const), manage = vi.fn(async () => {});
  await mount(bridgeOf({ screen: "ended", name: "My Cloud", deleteAt: Date.now() + 2 * 86_400_000, removable: true }, remove), manage);
  expect(host.querySelector("[data-home-screen]")?.getAttribute("data-home-screen")).toBe("ended");
  expect(host.querySelector("[role='status'] span"), "no spinner for a Cloud that isn't running").toBeNull();
  expect(host.querySelector("[data-home-action='buy']")?.textContent).toBe("Buy again");
  await click("[data-home-action='buy']");
  expect(manage).toHaveBeenCalledTimes(1);
  await click("[data-home-remove-ask]");
  expect(host.querySelector("[data-home-remove] [role='alertdialog'] p")?.textContent).toBe("Remove “My Cloud” from your list? You can buy a new Cloud any time.");
  expect(remove, "nothing removed before the person says yes").not.toHaveBeenCalled();
  await click("[data-home-remove-confirm]");
  expect(remove).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-home-remove] [role='alert']")?.textContent).toBe("It can't be removed right now: it is running again, or still has a plan.");
});

it("Remove from list shows only where the Admin says so and the app can; a Cloud that didn't answer offers Try again", async () => {
  await mount(bridgeOf({ screen: "ended", name: "Old" }), async () => {});
  expect(host.querySelector("[data-home-remove]"), "not removable: no such choice").toBeNull();
  await act(async () => root?.unmount());
  await mount(bridgeOf({ screen: "ended", name: "Old", removable: true }), async () => {});
  expect(host.querySelector("[data-home-remove]"), "an older app without the channel: no such choice").toBeNull();
  await act(async () => root?.unmount());
  const offline = bridgeOf({ screen: "offline", name: "Acme" });
  await mount(offline);
  expect(host.querySelector("[role='status'] span"), "no spinner going on for ever").toBeNull();
  const retried = offline.retry.mock.calls.length;
  expect(retried, "it looks again as it opens").toBeGreaterThan(0);
  await act(async () => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("online")); });
  await settle();
  const looks = offline.retry.mock.calls.length;
  await click("[data-home-action='retry']");
  expect(host.querySelector("[data-home-action='retry']")?.textContent).toBe("Try again");
  expect(offline.retry.mock.calls.length).toBe(looks + 1);
  // Only the press says so: the looks (opening, focus, back online) never clear the wait for the next sign-in code.
  expect(offline.retry.mock.calls.map((call: unknown[]) => call[0] === true)).toEqual([...Array(looks).fill(false), true]);
  // The window coming to the front says so (a new ask of the person's); the look as it opens and back online do not.
  expect(offline.retry.mock.calls.slice(0, looks).map((call: unknown[]) => call[0] ?? null)).toEqual([null, "focus", null]);
});

it("a checkout that wasn't finished continues where this app keeps its page, else on the Cloud page", async () => {
  const reopen = vi.fn(async () => false), manage = vi.fn(async () => {});
  Object.assign(window, { ogb: { cloudAdd: { reopen } } });
  await mount(bridgeOf({ screen: "checkout", name: "Client B" }), manage);
  await click("[data-home-action='continue']");
  expect([reopen.mock.calls.length, manage.mock.calls.length]).toEqual([1, 1]);
  reopen.mockResolvedValue(true);
  await click("[data-home-action='continue']");
  expect([reopen.mock.calls.length, manage.mock.calls.length]).toEqual([2, 1]);
});

it("Try again is pressed once at a time: off while its look runs, so a held key or fast clicks never stack looks", async () => {
  const offline = bridgeOf({ screen: "offline" });
  await mount(offline);
  let finish: (view: HomeView) => void = () => {};
  offline.retry.mockImplementation(() => new Promise<HomeView>((resolve) => { finish = resolve; }));
  const before = offline.retry.mock.calls.length;
  const button = () => host.querySelector<HTMLButtonElement>("[data-home-action='retry']")!;
  await act(async () => { button().click(); button().click(); });
  await settle();
  expect(offline.retry.mock.calls.length).toBe(before + 1);
  expect(button().disabled).toBe(true);
  await click("[data-home-action='retry']");
  expect(offline.retry.mock.calls.length, "a press while it runs does nothing").toBe(before + 1);
  await act(async () => { finish({ screen: "offline" }); });
  await settle();
  expect(button().disabled).toBe(false);
  await click("[data-home-action='retry']");
  expect(offline.retry.mock.calls.length).toBe(before + 2);
});

it("the person's own server their bots moved to doesn't answer: Use this computer instead, asked first, and a failure is said", async () => {
  const view: HomeView = { screen: "offline", name: "Garage server", reason: "Your bots are on Garage server.", here: true };
  const useHere = vi.fn(async () => false);
  await mount({ ...bridgeOf(view), useHere });
  expect(host.querySelector("[data-home-action='retry']")?.textContent, "Try again stays").toBe("Try again");
  expect(host.querySelector("[data-home-use-here-ask]")?.textContent).toBe("Use this computer instead");
  await click("[data-home-use-here-ask]");
  expect(host.querySelector("[data-home-use-here] [role='alertdialog'] p")?.textContent)
    .toBe("Use this computer instead of Garage server? Your bots open here as they were when they moved. Anything they did on Garage server since stays there, and their automations stay off here until you turn them on.");
  expect(useHere, "nothing changes before the person says yes").not.toHaveBeenCalled();
  expect(document.activeElement, "the question takes focus, on Cancel").toBe(host.querySelector("[data-home-use-here-cancel]"));
  await click("[data-home-use-here-cancel]");
  expect(document.activeElement, "Cancel gives focus back to the choice").toBe(host.querySelector("[data-home-use-here-ask]"));
  await click("[data-home-use-here-ask]");
  await click("[data-home-use-here-confirm]");
  expect(useHere).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-home-use-here] [role='alert']")?.textContent).toBe("This computer couldn't open your bots. Try again in a moment.");
  await act(async () => root?.unmount());
  await mount(bridgeOf(view));
  expect(host.querySelector("[data-home-use-here]"), "an older app without the channel: no such choice").toBeNull();
  await act(async () => root?.unmount());
  await mount({ ...bridgeOf({ screen: "offline", name: "Acme" }), useHere });
  expect(host.querySelector("[data-home-use-here]"), "a Cloud that didn't answer: Try again only").toBeNull();
});

it("My Cloud left asleep: no promise of how fast it wakes, and Wake it now asks main as a press, which wakes it", async () => {
  const asleep = bridgeOf({ screen: "asleep" });
  await mount(asleep);
  expect(host.querySelector("[role='status']")?.textContent).toBe("My Cloud");
  expect(host.textContent).toContain("Asleep or off");
  expect(host.textContent).not.toContain("about a second");
  expect(host.querySelector("[role='status'] span"), "nothing spins: it waits for the person").toBeNull();
  const looks = asleep.retry.mock.calls.length;
  await click("[data-home-action='wake']");
  expect(host.querySelector("[data-home-action='wake']")?.textContent).toBe("Wake it now");
  expect(asleep.retry.mock.calls.slice(looks)).toEqual([[true]]);
});
