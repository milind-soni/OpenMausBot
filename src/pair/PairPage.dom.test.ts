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

const IN_TERMINAL = "Enter the code shown in the terminal where MausBot is running.", FROM_SERVER = "Enter the pairing code from the server.";
it.each([
  ["openmausbot, or serve with a way in, in a terminal", { selfUpdate: "operator", install: "npx", terminalStart: true }, "http://127.0.0.1:8799", IN_TERMINAL, "On the server, run npx openmausbot pair"],
  ["the same on another port", { selfUpdate: "operator", install: "npx", terminalStart: true }, "http://127.0.0.1:9100", IN_TERMINAL, "run npx openmausbot pair --port 9100"],
  ["the same, opened from another computer", { selfUpdate: "operator", install: "npx", terminalStart: true }, "http://192.168.1.20:9100", FROM_SERVER, "run npx openmausbot pair --port 9100"],
  ["the same, through a proxy whose port is not the server's", { selfUpdate: "operator", install: "npx", terminalStart: true }, "https://maus.example.com:8443", FROM_SERVER, "On the server, run npx openmausbot pair"],
  ["serve with no way in, serve --no-pair or a service", { selfUpdate: "operator", install: "npx" }, "http://127.0.0.1:9100", FROM_SERVER, "run npx openmausbot pair --port 9100"],
  ["a checkout", { selfUpdate: "operator", install: "source" }, "http://127.0.0.1:8799", FROM_SERVER, "run pnpm omb pair"],
  ["Docker Compose", { selfUpdate: "operator", install: "docker" }, "http://localhost:8080", FROM_SERVER, "run docker compose exec omb openmausbot pair"],
  ["the Podman service", { selfUpdate: "operator", install: "podman-service" }, "http://127.0.0.1:9100", FROM_SERVER, "run podman exec -it openmausbot openmausbot pair"],
  ["the desktop app", { selfUpdate: "desktop-managed" }, "http://127.0.0.1:8799", FROM_SERVER, "make one in Settings → Devices."],
])("tells a new browser where its code is, and what makes one: %s", async (_case, capabilities, address, intro, noCode) => {
  const { protocol, hostname, port, origin } = new URL(address);
  vi.stubGlobal("location", { protocol, hostname, port, origin, search: "" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(descriptor({ label: "", capabilities })));
  flushSync(() => root.render(createElement(PairPage, { initialCode: null, reason: "unauthorized: this browser is not signed in", reasonKey: "serverError.auth.browserNotSignedIn" })));
  const hint = () => [...host.querySelectorAll("form p")].at(-1)?.textContent;
  await vi.waitFor(() => {
    expect(host.textContent).toContain(intro);
    expect(hint()?.endsWith(noCode), hint()).toBe(true);
  });
  expect(host.textContent).not.toContain("unauthorized");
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
  await vi.waitFor(() => {
    const input = host.querySelector("#pair-code");
    expect(input).not.toBeNull();
    expect(input?.closest(".invisible")).toBeNull();
  });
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

const LIMITED = { status: 429, body: { error: "no new code was sent because too many were asked for; try again at 14:05 UTC", errorKey: "serverError.email.sendLimited", errorParams: { time: "14:05" } } };
const NOT_SENT = { status: 502, body: { error: "the sign-in email could not be sent; try again in a moment", errorKey: "serverError.email.notSent" } };
const NO_CODE = { error: "no code was sent: the last email failed, and too many were asked for; try again at 14:05 UTC", errorKey: "serverError.email.notSentLimited", errorParams: { time: "14:05" } };
const SENT = { status: 200, body: { ok: true } };

async function emailPage(...sends: Array<{ status: number; body: object | string }>) {
  const posts: Array<[string, Record<string, unknown>]> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const step = /auth\/email\/(start|verify)$/.exec(url)?.[1];
    if (!step) return descriptor({ label: "studio-box" });
    posts.push([step, JSON.parse(String(init?.body))]);
    const answer = step === "start" ? sends.shift()! : SENT;
    return { ok: answer.status === 200, status: answer.status, json: async () => typeof answer.body === "string" ? JSON.parse(answer.body) : answer.body };
  }));
  flushSync(() => root.render(createElement(PairPage, { initialCode: null, initialEmail: "ada@example.com" })));
  const settled = () => new Promise((done) => setTimeout(done, 20));
  const press = async (label: string) => {
    flushSync(() => [...host.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
    await settled();
  };
  const type = async (id: string, value: string) => {
    const field = host.querySelector<HTMLInputElement>(id)!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settled();
  };
  await settled();
  return { posts, press, type, codeBox: () => host.querySelector("#signin-code"), text: () => host.textContent ?? "" };
}

it("over the send limit, a person signs in with a code they already have, and nothing claims a new one was sent", async () => {
  const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  const page = await emailPage(LIMITED);
  await page.press("Send code");
  expect(page.text()).toContain("no new code was sent because too many were asked for; try again at 14:05");
  expect(page.text()).not.toContain("We emailed");
  await page.type("#signin-code", "12345678");
  await page.press("Sign in");
  expect(page.posts).toEqual([["start", { email: "ada@example.com" }], ["verify", expect.objectContaining({ email: "ada@example.com", code: "12345678" })]]);
  expect(replace).toHaveBeenCalledOnce();
  replace.mockRestore();
});

it("a new code refused by the send limit leaves the code box for the one sent before", async () => {
  const page = await emailPage(SENT, LIMITED);
  await page.press("Send code");
  await page.press("Send a new code");
  await page.press("Send code");
  expect(page.codeBox()).not.toBeNull();
  expect(page.text()).toContain("no new code was sent");
  expect(page.text()).toContain("We emailed an 8-digit code to ada@example.com");
});

it("a new code refused by a mail failure offers no box for the cancelled one, nor says later that it was emailed", async () => {
  const page = await emailPage(SENT, NOT_SENT, LIMITED);
  await page.press("Send code");
  await page.press("Send a new code");
  await page.press("Send code");
  expect(page.codeBox()).toBeNull();
  expect(page.text()).toContain("the sign-in email could not be sent");
  expect(page.text()).not.toContain("We emailed");
  await page.press("Send code");
  expect(page.codeBox()).not.toBeNull();
  expect(page.text()).not.toContain("We emailed");
});

it("shows no code box when the first email did not go out, nor for another address", async () => {
  const page = await emailPage(NOT_SENT, LIMITED, NOT_SENT);
  await page.press("Send code");
  expect(page.text()).toContain("the sign-in email could not be sent");
  expect(page.codeBox()).toBeNull();
  await page.press("Send code");
  expect(page.codeBox()).not.toBeNull();
  await page.type("#signin-email", "bob@example.com");
  expect(page.codeBox()).toBeNull();
  await page.press("Send code");
  expect(page.codeBox()).toBeNull();
});

it.each([
  ["the server's sentence", NO_CODE, "no code was sent: the last email failed, and too many were asked for; try again at 14:05"],
  ["a plain sentence when a proxy replaced the answer's body", "<html><h1>409 Conflict</h1></html>", "No code was sent. Try again in 15 minutes."],
])("over the send limit with no code that works, offers no box and shows %s", async (_case, body, sentence) => {
  const page = await emailPage(SENT, NOT_SENT, { status: 409, body });
  await page.press("Send code");
  await page.press("Send a new code");
  await page.press("Send code");
  await page.press("Send code");
  expect(page.codeBox()).toBeNull();
  expect(page.text()).toContain(sentence);
  expect(page.text()).not.toMatch(/409|We emailed/);
});
