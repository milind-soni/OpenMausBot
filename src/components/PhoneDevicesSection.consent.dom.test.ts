// @vitest-environment happy-dom
// The real controller runs against a fake preload bridge.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { CompanionAccountState } from "../types/ogb";
import { usePhoneSetupController, type CompanionState } from "./PhoneSetupFlow";

vi.mock("@/state/store", () => ({ useStore: () => ({ state: { config: {} } }) }));
const { PairPhoneSteps } = await import("./PhoneDevicesSection");

const off = { on: false, since: null };
const closed: CompanionState = { enabled: false, keepAwake: false, port: 8810, devices: [], pairing: null,
  routes: { wifi: off, relay: off, tailscale: off, https: off } };

function Page() {
  const c = usePhoneSetupController();
  return c.state ? createElement("div", { "data-steps": "" }, createElement(PairPhoneSteps, { c, state: c.state, codeView: createElement("div", { "data-code": "" }) })) : null;
}

let host: HTMLDivElement;
let root: Root;
const steps = () => document.querySelector<HTMLElement>("[data-steps]");
const turnOn = () => document.querySelector<HTMLButtonElement>("[data-pair-turn-on]");

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (globalThis as { ogb?: unknown }).ogb;
});

it("stays on the choice and says why when the chosen way in could not be turned on", async () => {
  const companion = {
    state: vi.fn(async () => closed),
    setRoute: vi.fn(async () => { throw new Error("settings not writable"); }),
    start: vi.fn(async () => ({ ...closed, enabled: true })),
    pairing: vi.fn(async () => closed),
    refreshTailscale: vi.fn(async () => closed),
  };
  (globalThis as { ogb?: unknown }).ogb = { companion };
  flushSync(() => root.render(createElement(Page)));
  await vi.waitFor(() => expect(turnOn()?.disabled).toBe(false));
  turnOn()!.click();
  await vi.waitFor(() => expect(companion.setRoute).toHaveBeenCalledWith("wifi", true));
  await vi.waitFor(() => expect(steps()?.querySelector('[role="alert"]')?.textContent).toBe(
    "Remote access could not be updated. Open Advanced & troubleshooting and try again.",
  ));
  expect(steps()?.querySelector("[data-code]")).toBeNull();
  expect(turnOn()).not.toBeNull();
  expect(companion.pairing).not.toHaveBeenCalled();
});

it("keeps the typed code through a slow check that fails, and signs in with it on the next try", async () => {
  let account: CompanionAccountState = { available: true, status: "signed-out" };
  let answer!: (next: CompanionAccountState | Error) => void;
  const verifyCode = vi.fn((_email: string, _code: string) => {
    account = { available: true, status: "connecting" };
    return new Promise<CompanionAccountState>((resolve, reject) => {
      answer = (next) => {
        if (next instanceof Error) { account = { available: true, status: "signed-out" }; reject(next); }
        else resolve(account = next);
      };
    });
  });
  (globalThis as { ogb?: unknown }).ogb = {
    companion: { state: async () => closed },
    companionAccount: { state: async () => account, requestCode: async () => account, verifyCode },
  };
  const button = (label: string) => [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === label);
  const type = (selector: string, value: string) => flushSync(() => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const code = 'input[autocomplete="one-time-code"]';
  const settle = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); flushSync(() => {}); };
  vi.useFakeTimers();
  try {
    flushSync(() => root.render(createElement(Page)));
    await settle();
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-pair-sign-in]")!.click());
    await settle();
    type('input[autocomplete="email"]', "ada@example.com");
    button("Email me a code")!.click();
    await settle();
    type(code, "12345678");
    button("Verify and continue")!.click();
    await settle(18_000);
    expect(turnOn()).toBeNull();
    answer(new Error("OpenMausBot could not reach its secure connection service. Check your internet and try again."));
    await settle(2_000);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not reach its secure connection service");
    expect(host.querySelector<HTMLInputElement>(code)?.value).toBe("12345678");

    button("Verify and continue")!.click();
    await settle(18_000);
    answer({ available: true, status: "ready", email: "ada@example.com" });
    await settle(2_000);
    expect(verifyCode.mock.calls).toEqual([["ada@example.com", "12345678"], ["ada@example.com", "12345678"]]);
    expect(turnOn()?.disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
