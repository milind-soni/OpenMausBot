// @vitest-environment happy-dom
// The real controller and view run against a fake preload bridge.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { CompanionAccountState } from "../types/ogb";
import { PhoneSetupFlowView, usePhoneSetupController, type CompanionState } from "./PhoneSetupFlow";

function PhoneSetupFlow() {
  return createElement(PhoneSetupFlowView, { controller: usePhoneSetupController("ada@example.com") });
}

const account: CompanionAccountState = { available: true, status: "signed-out" };
const companion: CompanionState = { enabled: false, keepAwake: false, port: 8810, devices: [], pairing: null };
const limitedFor = (minutes: number) => `Too many attempts were made. Wait ${minutes} minutes, then try again.`;
const rejected = (message: string) => new Error(`Error invoking remote method 'companion-account:request-code': Error: ${message}`);

let host: HTMLDivElement;
let root: Root;
let retryAt: number;
let verifyCode: ReturnType<typeof vi.fn<(email: string, code: string) => Promise<CompanionAccountState>>>;
let requestCode: ReturnType<typeof vi.fn<(email: string) => Promise<CompanionAccountState>>>;
const text = () => host.textContent ?? "";
const button = (label: string | RegExp) =>
  [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim().match(label)) ?? null;
const codeField = () => host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]');
const alertText = () => host.querySelector('[role="alert"]')?.textContent;
const state = async (): Promise<CompanionAccountState> => {
  const left = retryAt - Date.now();
  return left > 0 ? { ...account, message: limitedFor(Math.ceil(left / 60_000)), retryAt } : account;
};
const refuseNextRequest = (minutes: number) =>
  requestCode.mockImplementationOnce(async () => {
    retryAt = Date.now() + minutes * 60_000;
    throw rejected(limitedFor(minutes));
  });
const settle = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync(() => {});
};
const jumpAhead = async (ms: number) => {
  vi.setSystemTime(Date.now() + ms);
  await settle(2_000);
};
const click = async (label: string | RegExp) => {
  flushSync(() => button(label)!.click());
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers();
  setLocale("en");
  retryAt = 0;
  requestCode = vi.fn(async () => account);
  verifyCode = vi.fn(() => new Promise<CompanionAccountState>(() => {}));
  (globalThis as { ogb?: unknown }).ogb = {
    companion: { state: async () => companion },
    companionAccount: { state, requestCode, verifyCode },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(PhoneSetupFlow)));
  await settle();
  await click(/^Pair/);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (globalThis as { ogb?: unknown }).ogb;
  vi.useRealTimers();
});

describe("asking for another sign-in code", () => {
  it("waits a minute, then sends one to the same address and waits again", async () => {
    await click("Email me a code");
    expect(button(/^Resend code in 1:00$/)?.disabled).toBe(true);
    await settle(59_000);
    expect(button(/^Resend code in/)?.disabled).toBe(true);
    await settle(2_000);
    await click(/Resend code$/);
    expect(requestCode.mock.calls).toEqual([["ada@example.com"], ["ada@example.com"]]);
    expect(button(/^Resend code in/)?.disabled).toBe(true);
  });

  it("stays on the code step with the wait when the resend is refused", async () => {
    await click("Email me a code");
    await settle(61_000);
    refuseNextRequest(12);
    await click(/Resend code$/);
    expect(alertText()).toBe(limitedFor(12));
    expect(codeField()).not.toBeNull();
  });

  it("counts a refused request's wait down, on the page and after Back, until it is over", async () => {
    refuseNextRequest(12);
    await click("Email me a code");
    expect(alertText()).toBe(limitedFor(12));
    await jumpAhead(10 * 60_000);
    expect(alertText()).toBe(limitedFor(2));
    await click("Back");
    await click(/^Pair/);
    expect(alertText()).toBe(limitedFor(2));
    await jumpAhead(3 * 60_000);
    expect(alertText()).toBeUndefined();
    expect(button("I already have a code")).toBeNull();
    expect(button("Email me a code")?.disabled).toBe(false);
  });

  it("lets a person over the limit enter a code they already have, without sending another", async () => {
    refuseNextRequest(12);
    await click("Email me a code");
    await click("I already have a code");
    expect(requestCode).toHaveBeenCalledOnce();
    expect(alertText()).toBeUndefined();
    expect(button(/^Resend code in 12:00$/)?.disabled).toBe(true);
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(codeField(), "12345678");
      codeField()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Verify and continue");
    expect(verifyCode.mock.calls).toEqual([["ada@example.com", "12345678"]]);
  });

  it("follows a wait that was shortened after the clock was set back, on the code step too", async () => {
    refuseNextRequest(12);
    await click("Email me a code");
    await click("I already have a code");
    vi.setSystemTime(Date.now() - 3 * 60 * 60_000);
    retryAt = Date.now() + 12 * 60_000;
    await settle(2_000);
    expect(button(/^Resend code in 11:5\d$/)?.disabled).toBe(true);
    expect(alertText()).toBeUndefined();
  });

  it("never shows the code step when the email did not go out", async () => {
    requestCode.mockRejectedValueOnce(rejected("We could not send the code. Try again."));
    await click("Email me a code");
    expect(text()).toContain("We could not send the code. Try again.");
    expect(codeField()).toBeNull();
    expect(button("Email me a code")?.disabled).toBe(false);
  });
});
