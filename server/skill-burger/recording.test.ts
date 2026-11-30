import { expect, it } from "vitest";

import { RECORDER_BINDING } from "./browser-recorder.ts";
import type { Cdp, CdpEvent, CdpListeners } from "../browser-sites.ts";
import { createRecordings, RecordingWatch } from "./recording.ts";

function fakeBrowser() {
  const sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  let closed = 0;
  let listeners: CdpListeners = {};
  const cdp: Cdp = {
    send: async (method, params, sessionId) => { sent.push({ method, params, sessionId }); return {}; },
    close: () => { closed += 1; },
  };
  return {
    sent,
    get closed() { return closed; },
    connect: async (_url: string, _timeoutMs: number, next: CdpListeners) => { listeners = next ?? {}; return cdp; },
    emit: (event: CdpEvent) => listeners.event?.(event),
  };
}

const attached = (sessionId = "S1") => ({
  method: "Target.attachedToTarget",
  params: { sessionId, targetInfo: { type: "page", targetId: `P-${sessionId}` } },
});
const binding = (payload: unknown) => ({ name: RECORDER_BINDING, payload: JSON.stringify(payload) });
const action = (payload: Record<string, unknown>) => ({ method: "Runtime.bindingCalled", sessionId: "S1", params: binding({ ...payload, url: "https://mail.example.com/compose" }) });

it("records each page the browser attaches, then merges the steps on stop", async () => {
  const browser = fakeBrowser();
  const watch = new RecordingWatch({ connect: browser.connect, startedAt: 1_000 });
  const started = await watch.start("wss://127.0.0.1:9222/devtools/browser/one");
  expect(started).toBe(watch);
  expect(browser.sent[0]).toMatchObject({ method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });

  browser.emit(attached("S1"));
  browser.emit(attached("S2"));
  await watch.settled();
  expect(browser.sent.filter((one) => one.method === "Page.enable").map((one) => one.sessionId)).toEqual(["S1", "S2"]);

  browser.emit(action({ kind: "click", selector: "#new", name: "New message" }));
  browser.emit({ ...action({ kind: "fill", selector: "input[name=to]", field: "email to", value: "priya@example.com" }), sessionId: "S2" });

  const trace = await watch.stop();
  expect(trace.events.map((event) => [event.kind, (event as { selector?: string }).selector])).toEqual([
    ["click", "#new"],
    ["fill", "input[name=to]"],
  ]);
  expect(browser.closed).toBe(1);
});

it("stops the watch a session started when that session is signed out", async () => {
  const browser = fakeBrowser();
  const recordings = createRecordings({ connect: browser.connect });
  expect(await recordings.start("bot", "t1", "wss://127.0.0.1:9222/devtools/browser/one", "session-1")).toEqual({ startedAt: expect.any(Number) });
  expect(await recordings.cancelSession("session-2")).toBe(0);
  expect(await recordings.cancelSession("session-1")).toBe(1);
  expect(browser.closed).toBe(1);
  expect(await recordings.stop("bot", "t1")).toMatchObject({ status: 409 });
});

it("stops recording at a passkey or one-time-code page until the person leaves it", async () => {
  const browser = fakeBrowser();
  const watch = new RecordingWatch({ connect: browser.connect });
  await watch.start("wss://127.0.0.1:9222/devtools/browser/one");
  browser.emit(attached());
  await watch.settled();
  browser.emit({ method: "Page.frameNavigated", sessionId: "S1", params: { frame: { id: "F1", url: "https://mail.example.com/otp" } } });
  browser.emit(action({ kind: "fill", selector: "#code", field: "one-time code", value: "123456" }));
  browser.emit({ method: "Page.frameNavigated", sessionId: "S1", params: { frame: { id: "F1", url: "https://mail.example.com/inbox" } } });
  browser.emit(action({ kind: "click", selector: "#compose", name: "Compose" }));
  const trace = await watch.stop();
  expect(trace.events.map((event) => event.kind)).toEqual(["navigation", "click"]);
  expect(JSON.stringify(trace)).not.toContain("123456");
});

it("keeps what a page recorded before its target went away", async () => {
  const browser = fakeBrowser();
  const watch = new RecordingWatch({ connect: browser.connect });
  await watch.start("wss://127.0.0.1:9222/devtools/browser/one");
  browser.emit(attached());
  await watch.settled();
  browser.emit(action({ kind: "click", selector: "#new", name: "New message" }));
  browser.emit({ method: "Target.detachedFromTarget", params: { sessionId: "S1" } });
  browser.emit(action({ kind: "click", selector: "#later", name: "Later" }));
  const trace = await watch.stop();
  expect(trace.events.map((event) => (event as { selector?: string }).selector)).toEqual(["#new"]);
});

it("keeps one live recording per conversation, and cancels without saving", async () => {
  const browser = fakeBrowser();
  const recordings = createRecordings({ connect: browser.connect, now: () => 1_000 });
  const first = await recordings.start("bot-1", "t1", "wss://127.0.0.1:9222/devtools/browser/one");
  expect(first).toEqual({ startedAt: 1_000 });
  expect(await recordings.start("bot-1", "t1", "wss://127.0.0.1:9222/devtools/browser/one")).toEqual({ error: "This conversation is already recording.", status: 409 });
  expect(await recordings.cancel("bot-1", "t1")).toBe(true);
  expect(await recordings.cancel("bot-1", "t1")).toBe(false);
  expect(await recordings.stop("bot-1", "t1")).toEqual({ error: "This conversation is not recording.", status: 409 });
});

it("holds the conversation while its connection opens, and drops one cancelled meanwhile", async () => {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const browser = fakeBrowser();
  const recordings = createRecordings({ connect: async (url, timeout, listeners) => { await gate; return browser.connect(url, timeout, listeners); } });
  const first = recordings.start("bot-1", "t1", "wss://127.0.0.1:9222/devtools/browser/one");
  expect(await recordings.start("bot-1", "t1", "wss://127.0.0.1:9222/devtools/browser/one")).toMatchObject({ status: 409 });
  open();
  expect(await first).toMatchObject({ startedAt: expect.any(Number) });

  let openSecond: () => void = () => {};
  const secondGate = new Promise<void>((resolve) => { openSecond = resolve; });
  const second = createRecordings({ connect: async (url, timeout, listeners) => { await secondGate; return browser.connect(url, timeout, listeners); } });
  const pending = second.start("bot-1", "t2", "wss://127.0.0.1:9222/devtools/browser/one");
  expect(await second.cancel("bot-1", "t2")).toBe(true);
  openSecond();
  expect(await pending).toMatchObject({ status: 409 });
});

it("closes the DevTools connection when the watch cannot start", async () => {
  let closed = 0;
  const recordings = createRecordings({
    connect: async () => ({
      send: async () => { throw new Error("The relay timed out."); },
      close: () => { closed += 1; },
    }),
  });
  expect(await recordings.start("bot-1", "t1", "wss://127.0.0.1:9222/devtools/browser/one")).toMatchObject({ status: 503 });
  expect(closed).toBe(1);
  expect(await recordings.cancel("bot-1", "t1")).toBe(false);
});

it("does not carry a cancelled failed start into the next recording", async () => {
  let fail: (error: Error) => void = () => {};
  const firstConnection = new Promise<Cdp>((_resolve, reject) => { fail = reject; });
  const browser = fakeBrowser();
  let attempts = 0;
  const recordings = createRecordings({ connect: (...args) => attempts++ === 0 ? firstConnection : browser.connect(...args) });
  const first = recordings.start("bot", "t1", "ws://127.0.0.1:9222/devtools/browser/one", "owner");
  expect(await recordings.cancelSession("owner")).toBe(1);
  fail(new Error("connection failed"));
  expect(await first).toMatchObject({ status: 503 });
  expect(await recordings.start("bot", "t1", "ws://127.0.0.1:9222/devtools/browser/one", "owner")).toHaveProperty("startedAt");
  await recordings.cancel("bot", "t1");
});
