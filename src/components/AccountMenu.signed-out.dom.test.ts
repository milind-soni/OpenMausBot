// @vitest-environment happy-dom
// The accounts sheet signed out: a server's page has no other sign-in, so the sheet itself offers one.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { AccountsSheet } from "./AccountMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;

async function mount(view: { active: { id: string; email: string } | null; accounts: unknown[] }) {
  const accounts = { list: vi.fn(async () => view), onChanged: () => () => {}, signOut: vi.fn(), addCancel: vi.fn(async () => {}) };
  Object.assign(window, { ogb: { accounts } });
  root = createRoot(host);
  await act(async () => { root!.render(createElement(AccountsSheet, { onClose: () => {} })); });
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
