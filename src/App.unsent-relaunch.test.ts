// @vitest-environment happy-dom
// The whole page against a fake server that stops answering: what a person sees after closing the app and opening it again.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "./state/store";

vi.mock("./lib/analytics", async (original) => ({ ...await original<typeof import("./lib/analytics")>(), initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));

class FixtureEventSource {
  static current: FixtureEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() { FixtureEventSource.current = this; }
  close() {}
}

const bot = (id: string, name: string): Bot => ({
  id, threadId: `${id}-old`, name, title: "", description: "", notifications: false, unread: false, color: "green",
  modelSelection: { instanceId: "claude", model: "sonnet" },
  tasks: [{ threadId: `${id}-old`, title: "Old", createdAt: 1 }],
  messages: [{ id: `${id}-hello`, role: "bot", kind: "text", text: `${name} said hello`, at: 1 }], activeLeafId: `${id}-hello`,
});
const LOOPBACK = { kind: "loopback", environmentId: "this-computer" };
const signedIn = (email: string) => ({ kind: "session", id: `session-${Math.random()}`, label: "", scopes: ["client"], expiresAt: Date.now() + 1e9, environmentId: "acme", email });

let session: object;
let stuck: boolean;
let creates: object[];
let sends: Array<{ text: string; threadId: string; sendId: string }>;
let page: { root: Root; host: HTMLElement } | null = null;

beforeEach(() => {
  localStorage.clear();
  session = LOOPBACK;
  stuck = false;
  creates = [];
  sends = [];
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (stuck) return new Promise(() => {});
    const path = String(url);
    if (path.startsWith("/api/bots?")) return Response.json({ bots: [bot("pepper", "Pepper"), bot("sage", "Sage")], groups: [] });
    if (path === "/api/auth/session") return Response.json(session);
    if (path === "/api/bots/pepper/tasks") {
      const body = JSON.parse(String(init?.body));
      if (body.prepare) return Response.json({ prepared: null });
      creates.push(body);
      const task = { threadId: "made", title: "", createdAt: 2 };
      return Response.json({ bot: { ...bot("pepper", "Pepper"), threadId: "made", tasks: [...bot("pepper", "Pepper").tasks!, task], messages: [], activeLeafId: null }, task }, { status: 201 });
    }
    if (path === "/api/bots/pepper/messages") {
      const body = JSON.parse(String(init?.body));
      sends.push(body);
      return Response.json({ threadId: body.threadId, message: { id: body.sendId, role: "user", kind: "text", text: body.text, at: 2, parentId: null, sendId: body.sendId } });
    }
    if (path === "/api/config") return Response.json({ onboarding: { completedAt: "2026-01-01", version: 99, hintsSeen: [] } });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet" }] }, snapshot: { state: "available", authenticated: true } }] });
    if (path.startsWith("/api/routines?since=")) return Response.json({ routines: [], runs: [] });
    if (path === "/api/webhooks") return Response.json({ webhooks: [], attempts: [] });
    return Response.json({});
  });
});
afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

function close() {
  page?.root.unmount();
  page?.host.remove();
  page = null;
}

async function launch() {
  close();
  vi.resetModules();
  stuck = false;
  const { default: App } = await import("./App");
  const host = document.body.appendChild(document.createElement("div"));
  page = { root: createRoot(host), host };
  flushSync(() => page!.root.render(createElement(App)));
  await vi.waitFor(() => expect(FixtureEventSource.current.onmessage).toBeTruthy());
  FixtureEventSource.current.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "run:0" }) });
  await vi.waitFor(() => expect(box()).toBeTruthy(), 10_000);
  await settle();
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const box = () => page!.host.querySelector<HTMLTextAreaElement>("main textarea");
const notSent = () => [...page!.host.querySelectorAll("main button")].filter((button) => button.textContent === "Retry").map((button) => button.parentElement!.textContent);
const open = async (id: string) => {
  flushSync(() => page!.host.querySelector<HTMLElement>(`[data-sidebar-bot-row="${id}"]`)!.click());
  await settle();
};
const newThread = async () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "N", metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  await settle();
};
async function sendInto(text: string) {
  const area = box()!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
  area.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  stuck = true;
  box()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
}

it("opens again on the new chat whose first message never left, and Retry sends it once", async () => {
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("Compare flights to Porto");

  await launch();
  expect(notSent()).toEqual([expect.stringContaining("Compare flights to Porto")]);
  expect(page!.host.querySelector("main")!.textContent).not.toContain("Pepper said hello");

  flushSync(() => [...page!.host.querySelectorAll<HTMLElement>("main button")].find((button) => button.textContent === "Retry")!.click());
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  expect(sends[0]).toMatchObject({ text: "Compare flights to Porto", threadId: "made" });
  expect(creates).toHaveLength(1);
  expect(notSent()).toEqual([]);
});

it("offers it only to the person who sent it", async () => {
  session = signedIn("rui@acme.test");
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("My salary question");

  session = signedIn("marta@acme.test");
  await launch();
  await open("sage");
  await open("pepper");
  await newThread();
  expect(notSent()).toEqual([]);
  expect(page!.host.textContent).not.toContain("My salary question");

  session = signedIn("Rui@acme.test");
  await launch();
  expect(notSent()).toEqual([expect.stringContaining("My salary question")]);
});
