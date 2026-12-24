// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RELAY_INVITE = "openmausbot://pair?address=relay-only.invalid%3A443&token=t0k&name=VPS&e2e=eyJoIjoiaCJ9";
let offer: Record<string, unknown> = {};
vi.mock("@/state/api", () => ({
  api: async (path: string, init?: { method?: string }) => path === "/api/auth/pairing" && init?.method === "POST" ? offer
    : path === "/api/auth/pairing" ? { pairings: [{ id: "p1" }] } : path === "/api/config" ? {} : { sessions: [] },
}));
vi.mock("@/state/store-select", () => ({ useStoreSelector: (pick: (state: { config: null }) => unknown) => pick({ config: null }) }));
vi.mock("@/lib/shared-session", () => ({ readSharedSessionState: async () => ({ kind: "loopback" }) }));
const { PairCodePanel } = await import("./PairCodePanel");

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function showPhoneCode(served: Record<string, unknown>) {
  offer = { id: "p1", code: "ABCD-EFGH-IJKL", expiresAt: Date.now() + 600_000, hint: null, ...served };
  act(() => root.render(createElement(PairCodePanel, { kind: "phone", address: null, onConnected: () => {} })));
  await settle();
  return host;
}

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("shows the relay invite as a QR when a relay-only server has no public address", async () => {
  const panel = await showPhoneCode({ url: null, inviteUrl: RELAY_INVITE });
  expect(panel.querySelector("[data-pair-qr]")).not.toBeNull();
  // Through the relay only the QR's credential pairs, so there is no code to type.
  expect(panel.querySelector("[data-pairing-code]")).toBeNull();
  expect(panel.querySelector("[data-pair-encrypted]")).not.toBeNull();
});

it("keeps the typed code when a server has neither a public address nor a relay", async () => {
  const panel = await showPhoneCode({ url: null, inviteUrl: null });
  expect(panel.querySelector("[data-pair-qr]")).toBeNull();
  expect(panel.querySelector("[data-pairing-code]")?.textContent).toBe("ABCD-EFGH-IJKL");
});

it("keeps the server's own link in the QR when it has a public address", async () => {
  const panel = await showPhoneCode({ url: "https://maus.example.com/pair#code=ABCD-EFGH-IJKL", inviteUrl: RELAY_INVITE });
  expect(panel.querySelector("[data-pair-qr]")).not.toBeNull();
  expect(panel.querySelector("[data-pairing-code]")?.textContent).toBe("ABCD-EFGH-IJKL");
});
