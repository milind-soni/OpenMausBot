// @vitest-environment happy-dom
// A saved server's sign-in page in the app: its way back to This computer goes there on the person's click.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

vi.mock("../lib/session", async original => ({ ...await original<typeof import("../lib/session")>(), readSessionState: vi.fn().mockResolvedValue({ kind: "unauthenticated", error: "" }) }));
vi.mock("../components/DesktopWorkspaceSwitcher", () => ({ DesktopWorkspaceSwitcher: () => null }));
const { PairPage } = await import("./PairPage");
const { readSessionState } = await import("../lib/session");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

it("the pairing page of a saved server, in the app, goes back to This computer on click", () => {
  const thisComputer = vi.fn().mockResolvedValue(undefined);
  (window as { ogb?: unknown }).ogb = { app: { version: "1", ownPage: false }, workspaces: { thisComputer } };
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  const back = host.querySelector<HTMLButtonElement>("[data-pair-this-computer]");
  expect(back?.textContent).toBe("Back to This computer");
  back!.click();
  expect(thisComputer).toHaveBeenCalledOnce();
});

const descriptor = (fields: object) => ({ ok: true, json: async () => ({ environmentId: "e1", version: "0.1.200", capabilities: { remoteSessions: true, selfUpdate: "operator", emailSignIn: true }, ...fields }) });

it("tells a signed-out visitor of an unnamed server no host name, version or OS", async () => {
  // What the server sends a visitor not signed in: an unnamed server's label is "", and no platform.
  const fetch = vi.fn().mockResolvedValue(descriptor({ label: "", capabilities: { remoteSessions: true, selfUpdate: "operator", emailSignIn: false } }));
  vi.stubGlobal("fetch", fetch);
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((settled) => setTimeout(settled, 20));
  expect(host.querySelector("h1")?.textContent).toBe("Connect to this MausBot");
  expect(host.textContent).not.toContain("0.1.200");
  expect(host.textContent).not.toMatch(/Version /);
});

it("says the version and OS, as before, when the server sends them", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(descriptor({ label: "studio-box", platform: "linux", capabilities: { remoteSessions: true, selfUpdate: "operator", emailSignIn: false } })));
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  await vi.waitFor(() => expect(host.textContent).toContain("Version 0.1.200 on linux."));
  expect(host.querySelector("h1")?.textContent).toBe("Connect to studio-box");
});

it("a server that lets people in by email opens on that, with no code form beside it", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(descriptor({ label: "studio-box" })));
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  expect(host.querySelector("form")?.parentElement?.className, "kept out of sight until the server says what it is").toContain("invisible");
  await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("Sign in to studio-box"));
  expect(host.querySelector("form")?.parentElement?.className).not.toContain("invisible");
  expect(host.querySelector("#signin-email")).not.toBeNull();
  expect(host.querySelector("#pair-code")).toBeNull();
  expect(host.textContent).not.toContain("Have a pairing code instead?");
  expect(host.textContent).not.toContain("No code?");
  expect(host.textContent).not.toContain("npx openmausbot pair");
});

it("the app's own page keeps the code first, with the email beside it, and each reaches the other", async () => {
  (window as { ogb?: unknown }).ogb = { app: { version: "1", ownPage: true } };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(descriptor({ label: "studio-box" })));
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  await vi.waitFor(() => expect(host.querySelector("#pair-code")).not.toBeNull());
  const link = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === text);
  await vi.waitFor(() => expect(link("Sign in with email")).toBeDefined());
  expect(host.textContent).toContain("No code?");
  link("Sign in with email")!.click();
  await vi.waitFor(() => expect(host.querySelector("#signin-email")).not.toBeNull());
  link("Have a pairing code instead?")!.click();
  await vi.waitFor(() => expect(host.querySelector("#pair-code")).not.toBeNull());
});

it("a server that cannot say what it is opens on the code", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  flushSync(() => root.render(createElement(PairPage, { initialCode: null })));
  await vi.waitFor(() => expect(host.querySelector("#pair-code")).not.toBeNull());
  expect(host.querySelector("h1")?.textContent).toBe("Connect to this MausBot");
  expect(host.textContent).not.toContain("Sign in with email");
});

it("takes a link made on the person's own server in a browser that is already signed in", async () => {
  vi.mocked(readSessionState).mockResolvedValueOnce({ kind: "session", id: "s1", label: "", scopes: ["admin"], expiresAt: 0 });
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => url.endsWith("/api/auth/pair") ? { ok: false, status: 401, json: async () => ({ error: "That code was already used." }) } : descriptor({ label: "studio-box" }));
  vi.stubGlobal("fetch", fetch);
  flushSync(() => root.render(createElement(PairPage, { initialCode: "ABCD-EFGH-JK23" })));
  await vi.waitFor(() => expect(host.textContent).toContain("This browser is already connected. Open the app"));
  await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("Connect to studio-box"));
  expect(host.querySelector<HTMLInputElement>("#pair-code")?.value).toBe("ABCD-EFGH-JK23");
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/api/auth/pair")), "nothing is signed in before the person presses").toBe(false);
  host.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("That code was already used."));
  const [, init] = fetch.mock.calls.find(([url]) => url.endsWith("/api/auth/pair"))!;
  expect(JSON.parse(String(init?.body))).toMatchObject({ code: "ABCD-EFGH-JK23", cookie: true });
});

it.each([
  ["Customers in Settings, when it may change them now", "", { shown: true, locked: null }, "/?connect=customers"],
  ["Customers, for the link that was made for them", "?connect=customers", { shown: true, locked: "admin_origin_required" }, "/?connect=customers"],
  ["the app, when it still may not", "", { shown: true, locked: "admin_origin_required" }, "/"],
  ["the app, where there are none", "", { shown: false }, "/"],
  ["the chat that a link asked for", "?thread=t-1", { shown: true, locked: null }, "/?thread=t-1"],
])("a browser that signs in once more opens %s", async (_case, search, customers, to) => {
  window.history.replaceState(null, "", `/pair${search}`);
  const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  vi.mocked(readSessionState).mockResolvedValueOnce({ kind: "session", id: "s1", label: "", scopes: ["admin"], expiresAt: 0 });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/api/auth/pair") ? { ok: true, status: 200, json: async () => ({ ok: true }) }
    : url.endsWith("/api/customers") ? { ok: true, json: async () => customers } : descriptor({ label: "studio-box" })));
  flushSync(() => root.render(createElement(PairPage, { initialCode: "ABCD-EFGH-JK23" })));
  await vi.waitFor(() => expect(host.textContent).toContain("This browser is already connected. Open the app"));
  await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("Connect to studio-box"));
  host.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
  await vi.waitFor(() => expect(host.querySelector("[data-pair-joined] a")?.getAttribute("href")).toBe(to));
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith(to), { timeout: 5_000 });
  replace.mockRestore();
  window.history.replaceState(null, "", "/");
});

it.each([
  ["without a code", null, {}],
  ["with a Cloud's link", "ABCD-EFGH-JK23", { cloudHome: true }],
  ["with a team Cloud's link", "ABCD-EFGH-JK23", { cloudTeam: true }],
])("only opens the app in a signed-in browser %s", async (_case, initialCode, capabilities) => {
  vi.mocked(readSessionState).mockResolvedValueOnce({ kind: "session", id: "s1", label: "", scopes: ["admin"], expiresAt: 0 });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(descriptor({ label: "studio-box", capabilities: { remoteSessions: true, selfUpdate: "operator", emailSignIn: false, ...capabilities } })));
  flushSync(() => root.render(createElement(PairPage, { initialCode })));
  await vi.waitFor(() => expect(host.textContent).toContain("This browser is already connected. Open the app"));
  await vi.waitFor(() => expect(host.querySelector("form")).toBeNull());
});

it("offers a signed-in browser no code before the page knows where it is", async () => {
  vi.mocked(readSessionState).mockResolvedValueOnce({ kind: "session", id: "s1", label: "", scopes: ["admin"], expiresAt: 0 });
  let answer!: (value: unknown) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => { answer = resolve; })));
  flushSync(() => root.render(createElement(PairPage, { initialCode: "ABCD-EFGH-JK23" })));
  await vi.waitFor(() => expect(host.textContent).toContain("This browser is already connected. Open the app"));
  expect(host.querySelector("form")).toBeNull();
  answer(descriptor({ label: "studio-box" }));
  await vi.waitFor(() => expect(host.querySelector<HTMLInputElement>("#pair-code")?.value).toBe("ABCD-EFGH-JK23"));
});
