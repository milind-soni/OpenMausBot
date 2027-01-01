// @vitest-environment happy-dom
// The accounts sheet signed out: a server's page has no other sign-in, so the sheet itself offers one.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { AccountsSheet } from "./AccountMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;

async function mount(view: { active: { id: string; email: string } | null; accounts: unknown[] }, addStart = vi.fn(), adding: string | null = null, addBrowser = vi.fn()) {
  const accounts = { list: vi.fn(async () => view), onChanged: () => () => {}, signOut: vi.fn(), addStart, addBrowser, addCancel: vi.fn(async () => {}) };
  Object.assign(window, { ogb: { accounts } });
  root = createRoot(host);
  await act(async () => { root!.render(createElement(AccountsSheet, { onClose: () => {}, adding })); });
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
}

beforeEach(() => { setLocale("en"); host = document.createElement("div"); document.body.append(host); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); delete (window as { ogb?: unknown }).ogb; });

it("signed out, the sheet offers Sign in, which opens the email step; it is no empty pill", async () => {
  await mount({ active: null, accounts: [] });
  const signIn = document.querySelector<HTMLButtonElement>("[data-accounts-sign-in]");
  expect(signIn?.textContent).toBe("Sign in");
  expect(document.querySelector("[data-accounts-sign-out]")).toBeNull();
  await act(async () => { signIn!.click(); });
  expect(document.querySelector("[data-accounts-sign-in]")).toBeNull();
  const email = document.querySelector<HTMLInputElement>("input[type=email], input[type=text]");
  expect(email?.value).toBe("");
});

it("signed in, the sheet is as it was: who is signed in and Sign out, no Sign in", async () => {
  await mount({ active: { id: "a1", email: "a@example.test" }, accounts: [] });
  expect(document.querySelector("[data-accounts-active]")?.textContent).toContain("a@example.test");
  expect(document.querySelector("[data-accounts-sign-out]")).not.toBeNull();
  expect(document.querySelector("[data-accounts-sign-in]")).toBeNull();
});

const click = async (name: string) => {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(entry => entry.textContent === name);
  await act(async () => { button!.click(); });
};
const problem = () => document.querySelector("[role=alert]")?.textContent;

it("a misspelled address: the suggested one takes its place and gets the code", async () => {
  const addStart = vi.fn()
    .mockResolvedValueOnce({ outcome: "check-email", suggestion: "person@gmail.com" })
    .mockResolvedValueOnce({ outcome: "sent", email: "person@gmail.com", expiresAt: Date.now() + 600_000, resendAt: Date.now(), signupOpen: true })
    .mockResolvedValueOnce({ outcome: "unreachable" });
  await mount({ active: null, accounts: [] }, addStart, "person@gmial.com");
  await click("Send code");
  expect(problem()).toContain("Did you mean person@gmail.com?");
  await click("Use it and send the code");
  expect(document.body.textContent).toContain("Enter the 8-digit code sent to person@gmail.com");
  await click("Didn't get it? Resend code");
  expect(addStart.mock.calls).toEqual([["person@gmial.com"], ["person@gmail.com"], ["person@gmail.com"]]);
  expect(problem()).toContain("Can't reach MausBot Cloud right now.");
});

it("the browser's way with the Cloud out of reach blames the connection, and doesn't send the person to the browser again", async () => {
  await mount({ active: null, accounts: [] }, vi.fn().mockResolvedValue({ outcome: "failed" }), "person@example.test", vi.fn().mockResolvedValue({ outcome: "unreachable" }));
  await click("Send code");
  await click("Continue in browser");
  expect(problem()).toBe("Can't reach MausBot Cloud right now. Check your connection and try again.");
});

it("a suggested address goes away once the person edits their own", async () => {
  await mount({ active: null, accounts: [] }, vi.fn().mockResolvedValue({ outcome: "check-email", suggestion: "person@gmail.com" }), "person@gmial.com");
  await click("Send code");
  expect(problem()).toContain("Did you mean person@gmail.com?");
  const field = document.querySelector<HTMLInputElement>("#cloud-add-email")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "someone@example.test");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field.value).toBe("someone@example.test");
  expect(problem()).toBeUndefined();
});
