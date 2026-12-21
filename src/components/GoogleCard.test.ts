// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { GoogleConnectionStatus } from "../../shared/google-mcp";

const fixture = vi.hoisted(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return { api: vi.fn() };
});
vi.mock("@/state/store", () => ({ api: fixture.api }));

import { GoogleCard } from "./GoogleCard";

const IDS = ["gmail", "calendar", "drive", "docs", "sheets", "slides", "tasks", "chat", "contacts"] as const;
const REDIRECT = "http://127.0.0.1:24680/mcp-oauth/callback";
const authorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=own&state=s";

function statusOf(on: string[], signedIn: string[], app: GoogleConnectionStatus["app"]): GoogleConnectionStatus {
  const services = IDS.map((id) => ({ id, name: `google-${id}`, on: on.includes(id), signedIn: signedIn.includes(id) }));
  const chosen = services.filter((service) => service.on);
  return {
    account: !chosen.length ? "none" : chosen.every((service) => service.signedIn) ? "signed-in" : "needs-sign-in",
    app, redirectUri: REDIRECT, services,
  };
}

let status: GoogleConnectionStatus | null;
/** Services the person unticks on Google's consent screen. */
let withheld: string[];
let revokeFails: boolean;
let check: { ok: boolean; problem?: string };
let calls: Array<[string, string, unknown]>;
let host: HTMLDivElement;
let root: Root;
let openExternal: ReturnType<typeof vi.fn<(url: string) => Promise<boolean>>>;
let onConnection: ReturnType<typeof vi.fn<(connected: boolean | null) => void>>;

const settle = () => act(async () => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); });
const text = () => host.querySelector<HTMLElement>('[data-app-tile="google"]')?.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((element) => element.textContent?.trim() === label || element.getAttribute("aria-label") === label);
const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
const type = (input: HTMLInputElement, value: string) => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); };

function serve() {
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push([method, path, body]);
    if (path === "/api/mcp/google" && method === "GET") {
      if (status === null) throw Object.assign(new Error("Google isn't on a Team Cloud yet."), { status: 409 });
      return status;
    }
    if (path === "/api/mcp/google" && method === "PUT") {
      const app = body.app === null ? { source: "built-in" as const } : body.app ? { source: "own" as const, clientId: body.app.clientId } : status!.app;
      // A new app ends the sign-in, as the server does.
      const signedIn = body.app !== undefined ? [] : status!.services.filter((service) => service.signedIn).map((service) => service.id);
      status = { ...statusOf(body.services, signedIn, app), readOnly: body.readOnly };
      return status;
    }
    if (path === "/api/mcp/google" && method === "DELETE") {
      status = statusOf(status!.services.filter((s) => s.on).map((s) => s.id), [], status!.app);
      return revokeFails ? { ...status, revokeFailed: true } : status;
    }
    if (/^\/api\/mcp\/servers\/google-\w+\/sign-in$/.test(path) && method === "POST") {
      return { auth: { phase: "waiting", flowId: "flow-1", authorizationUrl, expiresAt: "2026-12-12T12:00:00Z" } };
    }
    if (/^\/api\/mcp\/servers\/google-\w+\/sign-in\/flow-1$/.test(path) && method === "GET") {
      status = { ...statusOf(status!.services.filter((s) => s.on).map((s) => s.id), status!.services.filter((s) => s.on && !withheld.includes(s.id)).map((s) => s.id), status!.app), readOnly: status!.readOnly, hasGrant: true, email: "ada@example.com" };
      return { auth: { phase: "succeeded", flowId: "flow-1", authorizationUrl: null } };
    }
    if (path === "/api/mcp/google/check") return check;
    throw new Error(`unexpected ${method} ${path}`);
  });
}

async function mount(initial: GoogleConnectionStatus | null, props: { onOpenEmail?: () => void } = {}) {
  status = initial;
  calls = [];
  serve();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(GoogleCard, { onConnection, ...props })));
  await settle();
}

const finishSignIn = async () => {
  await settle();
  await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
  await settle();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  setLocale("en");
  fixture.api.mockReset();
  check = { ok: true };
  withheld = [];
  revokeFails = false;
  openExternal = vi.fn<(url: string) => Promise<boolean>>(async () => true);
  onConnection = vi.fn<(connected: boolean | null) => void>();
  window.confirm = vi.fn(() => true);
  (window as unknown as { ogb: unknown }).ogb = { openExternal };
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("the Google card", () => {
  it("lists every Google service under one card, each with its own switch", async () => {
    await mount(statusOf([], [], { source: "built-in" }));
    expect(text()).toContain("Google");
    expect(text()).toContain("Gmail, Calendar, Drive and more");
    const switches = [...host.querySelectorAll<HTMLButtonElement>('[role="switch"]')].map((element) => element.getAttribute("aria-label"));
    expect(switches).toEqual(["Gmail", "Calendar", "Drive", "Docs", "Sheets", "Slides", "Tasks", "Chat", "Contacts"]);
    expect(button("Connect")!.disabled).toBe(true);
    // OpenMausBot's own app needs no setup: the own-app form stays behind its link.
    expect(host.querySelector("[data-google-own-app]")).toBeNull();
    expect(button("Use your own Google app")).toBeTruthy();
    expect(onConnection).toHaveBeenLastCalledWith(false);
  });

  it("chooses read-only access once for all services and locks it even on a partial grant", async () => {
    withheld = ["calendar"];
    await mount({ ...statusOf(["gmail", "calendar"], [], { source: "own", clientId: "own" }), readOnly: false, builtInOffers: ["calendar"] });
    const choice = () => button("Read only for all Google services")!;
    expect(button("Use MausBot’s Google app")).toBeTruthy();
    await act(async () => choice().click());
    expect(button("Use MausBot’s Google app")).toBeUndefined();
    await act(async () => button("Reconnect")!.click());
    await finishSignIn();
    expect(calls).toContainEqual(["PUT", "/api/mcp/google", { services: ["gmail", "calendar"], readOnly: true }]);
    expect(choice().getAttribute("aria-checked")).toBe("true");
    expect(choice().disabled).toBe(true);
    expect(text()).toContain("Disconnect Google to change access.");
  });

  it("asks for the person's own Google app while OpenMausBot's is empty, with the steps and the redirect address", async () => {
    await mount(statusOf([], [], { source: "none" }));
    const form = host.querySelector("[data-google-own-app]")!;
    expect(form.textContent).toContain("To connect, use your own Google app.");
    expect(form.querySelectorAll("ol li")).toHaveLength(5);
    expect(form.textContent).toContain("Use this client for an AI-powered agent");
    expect(host.querySelector("[data-google-redirect]")!.textContent).toBe(REDIRECT);
    expect(host.querySelector<HTMLAnchorElement>('a[href^="https://docs.openmausbot.com/"]')).toBeTruthy();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Client secret"]')!.type).toBe("password");
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Gmail"]')!.click());
    expect(button("Connect")!.disabled).toBe(true);
    type(host.querySelector<HTMLInputElement>('input[aria-label="Client ID"]')!, "own.apps.googleusercontent.com");
    type(host.querySelector<HTMLInputElement>('input[aria-label="Client secret"]')!, "GOCSPX-secret");
    await settle();
    expect(button("Connect")!.disabled).toBe(false);
  });

  it("signs in once for every service ticked, then checks Google's tools", async () => {
    await mount(statusOf([], [], { source: "none" }));
    for (const label of ["Gmail", "Calendar", "Drive"]) await act(async () => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!.click());
    type(host.querySelector<HTMLInputElement>('input[aria-label="Client ID"]')!, "own.apps.googleusercontent.com");
    type(host.querySelector<HTMLInputElement>('input[aria-label="Client secret"]')!, "GOCSPX-secret");
    await settle();
    await act(async () => button("Connect")!.click());
    await settle();
    expect(openExternal).toHaveBeenCalledWith(authorizationUrl);
    expect(text()).toContain("Finish signing in to Google in your browser.");
    await finishSignIn();
    expect(calls).toContainEqual(["PUT", "/api/mcp/google", { services: ["gmail", "calendar", "drive"], app: { clientId: "own.apps.googleusercontent.com", clientSecret: "GOCSPX-secret" } }]);
    expect(calls.filter(([method, path]) => method === "POST" && path.endsWith("/sign-in"))).toHaveLength(1);
    expect(calls).toContainEqual(["POST", "/api/mcp/google/check", undefined]);
    expect(text()).toContain("Signed in to Google as ada@example.com.");
    expect(text()).toContain("Signing in with your Google app own.apps.googleusercontent.com");
    expect(onConnection).toHaveBeenLastCalledWith(true);
  });

  it("says plainly when Google refuses an app not made for an AI agent", async () => {
    check = { ok: false, problem: "agent-app" };
    await mount(statusOf([], [], { source: "own", clientId: "own.apps.googleusercontent.com" }));
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Gmail"]')!.click());
    await act(async () => button("Connect")!.click());
    await finishSignIn();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Use this client for an AI-powered agent");
  });

  it("asks Google again when a service is turned on after connecting, and only saves when one is turned off", async () => {
    await mount(statusOf(["gmail"], ["gmail"], { source: "own", clientId: "own.apps.googleusercontent.com" }));
    expect(text()).toContain("Signed in to Google.");
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Tasks"]')!.click());
    await finishSignIn();
    expect(calls).toContainEqual(["PUT", "/api/mcp/google", { services: ["gmail", "tasks"] }]);
    expect(calls).toContainEqual(["POST", "/api/mcp/servers/google-tasks/sign-in", undefined]);
    const before = calls.length;
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Gmail"]')!.click());
    await settle();
    const after = calls.slice(before).map(([method, path]) => `${method} ${path}`);
    expect(after).toContain("PUT /api/mcp/google");
    expect(after.some((call) => call.endsWith("/sign-in"))).toBe(false);
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it("disconnects every service at once", async () => {
    await mount(statusOf(["gmail", "drive"], ["gmail", "drive"], { source: "built-in" }));
    await act(async () => button("Google options")!.click());
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], button')].find((element) => element.textContent?.trim() === "Disconnect");
    await act(async () => item!.click());
    await settle();
    expect(calls).toContainEqual(["DELETE", "/api/mcp/google", undefined]);
    expect(text()).toContain("Sign in to Google to use the services that are on.");
  });

  it("names the account, and each service Google did not allow", async () => {
    withheld = ["calendar"];
    await mount(statusOf([], [], { source: "built-in" }));
    for (const label of ["Gmail", "Calendar"]) await act(async () => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!.click());
    await act(async () => button("Connect")!.click());
    await finishSignIn();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Google didn’t allow Calendar. Connect again and tick every box Google shows, or turn those off.");
    expect(host.querySelector('[data-google-service="calendar"]')!.textContent).toContain("Needs sign-in");
    expect(host.querySelector('[data-google-service="gmail"]')!.textContent).not.toContain("Needs sign-in");
    expect(button("Reconnect")).toBeTruthy();
    withheld = [];
    status = { ...statusOf(["gmail"], ["gmail"], { source: "built-in" }), email: "ada@example.com" };
    await act(async () => root.render(createElement(GoogleCard, { onConnection, refreshKey: 1 })));
    await settle();
    expect(text()).toContain("Signed in to Google as ada@example.com.");
  });

  it("asks before the last switch going off signs out of Google", async () => {
    await mount(statusOf(["gmail"], ["gmail"], { source: "built-in" }));
    window.confirm = vi.fn(() => false);
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Gmail"]')!.click());
    await settle();
    expect(window.confirm).toHaveBeenCalledWith("Disconnect Google? Bots stop using every Google service until you connect again.");
    expect(calls.some(([method]) => method === "PUT")).toBe(false);
    expect(host.querySelector('[role="switch"][aria-label="Gmail"]')!.getAttribute("aria-checked")).toBe("true");
  });

  it("keeps saying what to fix while Google refuses every call", async () => {
    await mount({ ...statusOf(["gmail"], ["gmail"], { source: "own", clientId: "own" }), problem: "agent-app" });
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Use this client for an AI-powered agent");
    expect(host.querySelector('[aria-label="Connected"]')).toBeNull();
  });

  it("says how to remove access when Google can't be told", async () => {
    revokeFails = true;
    await mount(statusOf(["gmail"], ["gmail"], { source: "built-in" }));
    await act(async () => button("Google options")!.click());
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], button')].find((element) => element.textContent?.trim() === "Disconnect");
    await act(async () => item!.click());
    await settle();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("myaccount.google.com/permissions");
  });

  it("is not offered on a Team Cloud", async () => {
    await mount(null);
    expect(host.querySelector('[data-app-tile="google"]')).toBeNull();
  });

  it("with the built-in app, offers Gmail through Email or the person's own app, and says what a part-offered service can't do", async () => {
    const onOpenEmail = vi.fn();
    const base = statusOf(["drive", "chat"], ["drive", "chat"], { source: "built-in" });
    await mount({ ...base, services: base.services.map((service) => service.id === "gmail" ? { ...service, ownAppOnly: true as const }
      : ["drive", "docs", "sheets", "slides", "chat"].includes(service.id) ? { ...service, limited: true as const } : service) }, { onOpenEmail });
    const row = (id: string) => host.querySelector<HTMLElement>(`[data-google-service="${id}"]`)!;
    expect(row("gmail").querySelector("[data-google-own-app-only]")!.textContent).toBe("Use the Email app with a Gmail app password, or your own Google app.");
    expect(row("gmail").querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
    expect(row("drive").textContent).toContain("Only files the bot made");
    expect(row("docs").textContent).toContain("Can’t search your Drive; give the bot a link to the file");
    expect(row("chat").textContent).toContain("Can’t read message history");
    expect(row("calendar").textContent).toBe("Calendar");
    const [email, own] = [...row("gmail").querySelectorAll<HTMLButtonElement>("[data-google-own-app-only] button")];
    await act(async () => email!.click());
    expect(onOpenEmail).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-google-own-app]")).toBeNull();
    await act(async () => own!.click());
    expect(host.querySelector("[data-google-own-app]")).toBeTruthy();
  });

  it("lets someone who wants only Gmail save their own app from the Gmail row", async () => {
    const base = statusOf([], [], { source: "built-in" });
    await mount({ ...base, builtInOffers: ["calendar", "drive"], services: base.services.map((service) => service.id === "gmail" ? { ...service, ownAppOnly: true as const } : service) }, { onOpenEmail: vi.fn() });
    const own = [...host.querySelectorAll<HTMLButtonElement>('[data-google-service="gmail"] [data-google-own-app-only] button')].at(-1)!;
    await act(async () => own.click());
    const gmail = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Gmail"]')!;
    expect(gmail.disabled).toBe(false);
    expect(gmail.getAttribute("aria-checked")).toBe("true");
    type(host.querySelector<HTMLInputElement>('input[aria-label="Client ID"]')!, "own.apps.googleusercontent.com");
    type(host.querySelector<HTMLInputElement>('input[aria-label="Client secret"]')!, "GOCSPX-secret");
    await settle();
    await act(async () => button("Save and connect")!.click());
    await finishSignIn();
    expect(calls).toContainEqual(["PUT", "/api/mcp/google", { services: ["gmail"], app: { clientId: "own.apps.googleusercontent.com", clientSecret: "GOCSPX-secret" } }]);
    expect(calls).toContainEqual(["POST", "/api/mcp/servers/google-gmail/sign-in", undefined]);
  });

  it("goes back to MausBot's Google app with the services it offers", async () => {
    await mount({ ...statusOf(["gmail", "drive"], ["gmail", "drive"], { source: "own", clientId: "own.apps.googleusercontent.com" }), builtInOffers: ["calendar", "drive"] });
    await act(async () => button("Use MausBot’s Google app")!.click());
    await finishSignIn();
    expect(calls).toContainEqual(["PUT", "/api/mcp/google", { services: ["drive"], app: null }]);
    expect(calls).toContainEqual(["POST", "/api/mcp/servers/google-drive/sign-in", undefined]);
  });

  it("offers no way back without a built-in app, and tells built-in users a refusal is ours to fix", async () => {
    await mount(statusOf(["drive"], ["drive"], { source: "own", clientId: "own.apps.googleusercontent.com" }));
    expect(button("Use MausBot’s Google app")).toBeUndefined();
    await act(async () => root.unmount());
    host.remove();
    await mount({ ...statusOf(["drive"], ["drive"], { source: "built-in" }), problem: "agent-app" });
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Google turned down MausBot’s Google app. That’s a problem on our side: try again later, or use your own Google app.");
  });

  it("says MausBot's Google app isn't available right now, and offers the person's own", async () => {
    await mount({ ...statusOf([], [], { source: "none" }), builtInUnavailable: true });
    expect(host.querySelector("[data-google-built-in-unavailable]")!.textContent).toBe("MausBot's Google app isn't available right now.");
    expect(host.querySelector("[data-google-own-app]")).toBeTruthy();
  });
});
