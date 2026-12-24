// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ExtensionLoginCard, ExtensionLoginPrompt, extensionLoginShown } from "./ExtensionLoginCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); });

const waiting = (over: Record<string, unknown> = {}) => ({
  id: "req_aaaaaaaaaaaaaaaaaaaaaa", deviceName: "Ada's MacBook", extensionVersion: "0.1.195", installation: "mbx_" + "A".repeat(22),
  renew: false, grantChallenge: "g".repeat(43), createdAt: Date.now(), expiresAt: Date.now() + 600_000, ...over,
});

async function render(element: ReturnType<typeof createElement>, requests: unknown[]) {
  setLocale("en");
  const fetchMock = vi.fn(async (_path: string, init?: RequestInit) => new Response(JSON.stringify(
    init?.method === "POST" ? { ok: true, state: "denied" } : { requests }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  await act(async () => { await Promise.resolve(); });
  return { fetchMock, root, card: () => document.querySelector<HTMLElement>("[data-notice='extension-login']"), button: (label: string) => [...document.querySelectorAll("button")].find((one) => one.textContent === label)! };
}

async function type(text: string) {
  const input = document.querySelector<HTMLInputElement>("[data-extension-login-code]")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, text); input.dispatchEvent(new Event("input", { bubbles: true })); });
}

it("never shows MausBot's code: the person types it, and Connect hands it to main rather than allowing from the page", async () => {
  const connect = vi.fn(async () => ({ ok: true as const }));
  const { fetchMock, root, card, button } = await render(createElement(ExtensionLoginPrompt, { connect }), [waiting()]);
  expect(card()!.textContent).toContain("Connect MausBot?");
  expect(card()!.textContent).toContain("Ada's MacBook");
  expect(card()!.textContent).not.toMatch(/[A-Z2-9]{4}-[A-Z2-9]{4}/);
  expect((button("Connect") as HTMLButtonElement).disabled, "no blind click: Connect waits for the code").toBe(true);
  await type("kq7m-x2pd");
  expect((button("Connect") as HTMLButtonElement).disabled).toBe(false);
  await act(async () => { button("Connect").click(); });
  expect(connect).toHaveBeenCalledWith("req_aaaaaaaaaaaaaaaaaaaaaa", "kq7m-x2pd");
  expect(fetchMock.mock.calls.some(([path]) => String(path).endsWith("/allow") || String(path).endsWith("/confirm"))).toBe(false);
  expect(card()).toBeNull();
  await act(async () => { root.unmount(); });
});

it("says when the typed code is wrong, then denies from the page, and says so when main could not connect", async () => {
  const connect = vi.fn(async () => ({ ok: false as const, reason: "wrong-code" as const, left: 2 }));
  const { fetchMock, root, card, button } = await render(createElement(ExtensionLoginPrompt, { connect }), [waiting()]);
  await type("AAAA-BBBB");
  await act(async () => { button("Connect").click(); });
  expect(card()!.querySelector("[role='alert']")!.textContent).toContain("isn't the code MausBot shows");
  connect.mockImplementation(async () => ({ ok: false as const, reason: "failed" as const }) as never);
  await act(async () => { button("Connect").click(); });
  expect(card()!.querySelector("[role='alert']")!.textContent).toContain("couldn't be connected");
  await act(async () => { button("Deny").click(); });
  expect(fetchMock).toHaveBeenCalledWith("/api/auth/extension-login/req_aaaaaaaaaaaaaaaaaaaaaa/deny", expect.objectContaining({ method: "POST" }));
  expect(card()).toBeNull();
  await act(async () => { root.unmount(); });
});

it("never shows a renewal or a request that ran out, and only the desktop app's own page shows a card", async () => {
  const now = Date.now();
  expect(extensionLoginShown([waiting({ renew: true }), waiting({ id: "old", expiresAt: now - 1 })] as never, now)).toBeNull();
  const { root, card } = await render(createElement(ExtensionLoginCard), [waiting()]);
  expect(card(), "no bridge, no card").toBeNull();
  await act(async () => { root.unmount(); });
});
