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
  send(frame: object) { this.onmessage!({ data: JSON.stringify(frame) }); }
}

const bot = (id: string, name: string): Bot => ({
  id, threadId: `${id}-old`, name, title: "", description: "", notifications: false, unread: false, color: "green",
  modelSelection: { instanceId: "claude", model: "sonnet" },
  tasks: [{ threadId: `${id}-old`, title: "Old", createdAt: 1 }],
  messages: [{ id: `${id}-hello`, role: "bot", kind: "text", text: `${name} said hello`, at: 1 }], activeLeafId: `${id}-hello`,
});
const FOLDERS = [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }];
const LOOPBACK = { kind: "loopback", environmentId: "this-computer" };
const signedIn = (person: string) => ({ kind: "session", id: `session-${Math.random()}`, label: "", scopes: ["client"], expiresAt: Date.now() + 1e9, environmentId: "acme", person });

let session: object;
let stuck: boolean;
/** The server makes the conversation, and its answer never arrives. */
let creationUnheard: boolean;
let creationRefused: boolean;
let creates: Array<{ sendId: string; projectId?: string }>;
let sends: Array<{ text: string; threadId: string; sendId: string }>;
let page: { root: Root; host: HTMLElement } | null = null;

beforeEach(() => {
  localStorage.clear();
  session = LOOPBACK;
  stuck = false;
  creationUnheard = creationRefused = false;
  creates = [];
  sends = [];
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (stuck) return new Promise(() => {});
    const path = String(url);
    if (path.startsWith("/api/bots?")) return Response.json({ bots: [{ ...bot("pepper", "Pepper"), projects: FOLDERS }, bot("sage", "Sage")], groups: [] });
    if (path === "/api/auth/session") return Response.json(session);
    if (path === "/api/bots/pepper/tasks") {
      const body = JSON.parse(String(init?.body));
      if (body.prepare) return Response.json({ prepared: null });
      if (creationRefused) return Response.json({ error: "no room" }, { status: 500 });
      // One conversation per key, as the server makes them.
      if (!creates.some((made) => made.sendId === body.sendId)) creates.push(body);
      if (creationUnheard) return new Promise(() => {});
      const threadId = `made-${creates.findIndex((made) => made.sendId === body.sendId) + 1}`, task = { threadId, title: "", createdAt: 2 };
      return Response.json({ bot: { ...bot("pepper", "Pepper"), threadId, tasks: [...bot("pepper", "Pepper").tasks!, task], messages: [], activeLeafId: null }, task }, { status: 201 });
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
  stuck = creationUnheard = false;
  const { default: App } = await import("./App");
  const host = document.body.appendChild(document.createElement("div"));
  page = { root: createRoot(host), host };
  flushSync(() => page!.root.render(createElement(App)));
  await vi.waitFor(() => expect(FixtureEventSource.current.onmessage).toBeTruthy());
  FixtureEventSource.current.send({ kind: "hello", resumed: false, cursor: "run:0" });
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
const newThreadIn = async (folder: string) => {
  const bots = page!.host.querySelector<HTMLElement>('[data-sidebar-bot-row="pepper"]')!.parentElement!;
  const shown = () => page!.host.querySelector<HTMLElement>(`[aria-label="New thread in ${folder}"]`);
  if (!shown()) flushSync(() => bots.querySelector<HTMLElement>('button[aria-expanded="false"]')!.click());
  await vi.waitFor(() => expect(shown()).toBeTruthy());
  flushSync(() => shown()!.click());
  await settle();
};
async function write(text: string) {
  const area = box()!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
  area.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  return async () => {
    box()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
  };
}
async function sendInto(text: string) {
  const enter = await write(text);
  stuck = true;
  await enter();
}
const retry = () => flushSync(() => [...page!.host.querySelectorAll<HTMLElement>("main button")].find((button) => button.textContent === "Retry")!.click());
const arrives = async (sent: { text: string; threadId: string; sendId: string }) => {
  flushSync(() => FixtureEventSource.current.send({ kind: "message", threadId: sent.threadId, message: { id: `m-${sent.sendId}`, role: "user", kind: "text", text: sent.text, at: 3, parentId: null, sendId: sent.sendId } }));
  await settle();
};

it("opens again on the new chat whose first message never left, and Retry sends it once", async () => {
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("Compare flights to Porto");

  await launch();
  expect(notSent()).toEqual([expect.stringContaining("Compare flights to Porto")]);
  expect(page!.host.querySelector("main")!.textContent).not.toContain("Pepper said hello");

  retry();
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  expect(sends[0]).toMatchObject({ text: "Compare flights to Porto", threadId: "made-1" });
  expect(creates).toHaveLength(1);
  expect(notSent()).toEqual([]);
});

it("opens on the chat a link names instead, and the bot's row still leads to the new chat", async () => {
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("Compare flights to Porto");

  history.replaceState(null, "", "?thread=pepper-old&bot=pepper");
  await launch();
  expect(page!.host.querySelector("main")!.textContent).toContain("Pepper said hello");
  expect(notSent()).toEqual([]);

  await open("sage");
  await open("pepper");
  expect(notSent()).toEqual([expect.stringContaining("Compare flights to Porto")]);
});

it("offers it only to the person who sent it", async () => {
  session = signedIn("rui");
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("My salary question");

  session = signedIn("marta");
  await launch();
  await open("sage");
  await open("pepper");
  await newThread();
  expect(notSent()).toEqual([]);
  expect(page!.host.textContent).not.toContain("My salary question");

  session = signedIn("rui");
  await launch();
  expect(notSent()).toEqual([expect.stringContaining("My salary question")]);
});

it("shows it again to a person who signed out and in, whose session names them but has no email", async () => {
  session = signedIn("the owner");
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("Book the train");

  session = signedIn("the owner");
  await launch();
  expect(notSent()).toEqual([expect.stringContaining("Book the train")]);

  const { person: _, ...unnamed } = signedIn("the owner");
  session = unnamed;
  await launch();
  await open("pepper");
  expect(page!.host.textContent, "nobody the server names").not.toContain("Book the train");
});

it("sends a new chat's stuck messages into one conversation, one copy each, whichever tab sends them", async () => {
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("Compare flights to Porto");
  await sendInto("And the trains");
  const saved = localStorage.getItem("omb-unsent-sends")!;

  await launch();
  expect(notSent()).toHaveLength(2);
  retry();
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  await settle();
  expect(notSent(), "the other one waits in the conversation the first one made").toEqual([expect.stringContaining("And the trains")]);
  retry();
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  await settle();
  expect(notSent()).toEqual([]);
  expect(sends.map((sent) => [sent.text, sent.threadId])).toEqual([["Compare flights to Porto", "made-1"], ["And the trains", "made-1"]]);

  localStorage.setItem("omb-unsent-sends", saved);
  await launch();
  await newThread();
  expect(notSent(), "a tab opened before the first one sent them").toHaveLength(2);
  retry();
  await vi.waitFor(() => expect(sends).toHaveLength(3));
  expect(sends[2]).toEqual(sends[0]);
  expect(creates).toHaveLength(1);
});

it("takes the row away when another tab delivers the message in a new conversation", async () => {
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("Compare flights to Porto");
  await launch();
  expect(notSent()).toHaveLength(1);
  const [{ sendId }] = JSON.parse(localStorage.getItem("omb-unsent-sends")!);

  await arrives({ sendId, text: "Compare flights to Porto", threadId: "made-elsewhere" });
  expect(notSent()).toEqual([]);
  await launch();
  expect(notSent()).toEqual([]);
});

it("keeps a new thread's stuck message out of a new thread in another folder, and that one's out of it", async () => {
  localStorage.setItem("omb-advanced-mode", "1");
  await launch();
  await open("pepper");
  await newThreadIn("Alpha");
  const enter = await write("Alpha's plan");
  creationUnheard = true;
  await enter();
  expect(creates).toEqual([expect.objectContaining({ projectId: "alpha" })]);

  await launch();
  await newThreadIn("Beta");
  await (await write("Beta's plan"))();
  await vi.waitFor(() => expect(sends).toHaveLength(1));

  await launch();
  await newThreadIn("Beta");
  expect(notSent()).toEqual([expect.stringContaining("Alpha's plan")]);
  retry();
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(sends.map((sent) => [sent.text, creates[Number(sent.threadId.slice("made-".length)) - 1]!.projectId])).toEqual([["Beta's plan", "beta"], ["Alpha's plan", "alpha"]]);
  expect(creates).toHaveLength(2);
  await launch();
  expect(notSent()).toEqual([]);
});

it("keeps a half-written message in the new thread it is written in when Retry sends another folder's message", async () => {
  localStorage.setItem("omb-advanced-mode", "1");
  await launch();
  await open("pepper");
  await newThreadIn("Alpha");
  const enter = await write("Alpha's plan");
  creationUnheard = true;
  await enter();

  await launch();
  await newThreadIn("Beta");
  await write("Beta's");
  creationRefused = true;
  retry();
  await settle();
  expect(notSent()).toEqual([expect.stringContaining("Alpha's plan")]);
  creationRefused = false;
  retry();
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  await settle();
  expect(box()!.value).toBe("Beta's");
  await (await write("Beta's plan"))();
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(sends.map((sent) => [sent.text, creates[Number(sent.threadId.slice("made-".length)) - 1]!.projectId])).toEqual([["Alpha's plan", "alpha"], ["Beta's plan", "beta"]]);
});

it("does not offer a new chat's stuck message on another server, nor give its thread's key to that server", async () => {
  await launch();
  await open("pepper");
  await newThread();
  await sendInto("For this computer");
  const [{ newChat }] = JSON.parse(localStorage.getItem("omb-unsent-sends")!);

  session = { kind: "loopback", environmentId: "another-computer" };
  await launch();
  await open("pepper");
  await newThread();
  expect(notSent()).toEqual([]);
  await (await write("For the other one"))();
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  expect(creates).toHaveLength(1);
  expect(creates[0]!.sendId).not.toBe(newChat.key);
});
