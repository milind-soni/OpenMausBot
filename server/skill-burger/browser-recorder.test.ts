import { afterEach, describe, expect, it, vi } from "vitest";

import type { Params } from "../browser/cdp/connection.ts";
import { BrowserRecorder, RECORDER_BINDING, RECORDER_SCRIPT, type RecorderSession } from "./browser-recorder.ts";

function fakeSession(currentUrl?: string, duringHrefRead?: (emit: (method: string, params: Params) => void) => void) {
  const sent: Array<{ method: string; params: Params }> = [];
  const listeners = new Map<string, Set<(params: Params) => void>>();
  const detachListeners = new Set<() => void>();
  const session: RecorderSession = {
    send: async (method, params = {}) => {
      sent.push({ method, params });
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1" } } } as never;
      if (method === "Runtime.evaluate" && params.expression === "location.href") {
        duringHrefRead?.(emit);
        return (currentUrl ? { result: { value: currentUrl } } : {}) as never;
      }
      return (method === "Page.addScriptToEvaluateOnNewDocument" ? { identifier: "script-1" } : {}) as never;
    },
    on: (method, listener) => {
      const set = listeners.get(method) ?? new Set();
      listeners.set(method, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    onDetach: (listener) => {
      detachListeners.add(listener);
      return () => detachListeners.delete(listener);
    },
  };
  const emit = (method: string, params: Params) => {
    for (const listener of listeners.get(method) ?? []) listener(params);
  };
  const detach = () => {
    for (const listener of detachListeners) listener();
  };
  return { session, sent, emit, detach };
}

const binding = (payload: unknown) => ({ name: RECORDER_BINDING, payload: JSON.stringify(payload) });

afterEach(() => { vi.useRealTimers(); });

describe("BrowserRecorder", () => {
  it("lets a navigation that lands during the first URL read win over that read", async () => {
    const { session } = fakeSession("https://mail.example.com/inbox", (emit) => {
      emit("Page.frameNavigated", { frame: { id: "F1", url: "https://mail.example.com/login" } });
    });
    const recorder = new BrowserRecorder({ session });
    await recorder.start();
    const trace = await recorder.stop();
    expect(trace.events.filter((event) => event.kind === "navigation")).toEqual([
      expect.objectContaining({ kind: "navigation", url: "https://mail.example.com/login" }),
    ]);
  });

  it("keeps the starting URL when an iframe navigates during that read", async () => {
    const { session } = fakeSession("https://mail.example.com/inbox", (emit) => {
      emit("Page.frameNavigated", { frame: { id: "F2", parentId: "F1", url: "https://ads.example.com/frame" } });
    });
    const recorder = new BrowserRecorder({ session });
    await recorder.start();
    const trace = await recorder.stop();
    expect(trace.events.filter((event) => event.kind === "navigation")).toEqual([
      expect.objectContaining({ kind: "navigation", url: "https://mail.example.com/inbox" }),
    ]);
  });

  it("keeps the starting URL when an unknown frame reports a same-document navigation", async () => {
    const { session } = fakeSession("https://mail.example.com/inbox", (emit) => {
      emit("Page.navigatedWithinDocument", { frameId: "F2", url: "https://ads.example.com/frame#step" });
    });
    const recorder = new BrowserRecorder({ session });
    await recorder.start();
    const trace = await recorder.stop();
    expect(trace.events.filter((event) => event.kind === "navigation")).toEqual([
      expect.objectContaining({ kind: "navigation", url: "https://mail.example.com/inbox" }),
    ]);
  });

  it("keeps a main-frame history change that arrives during the initial URL read", async () => {
    const { session } = fakeSession("https://mail.example.com/inbox", (emit) => {
      emit("Page.navigatedWithinDocument", { frameId: "F1", url: "https://mail.example.com/inbox#compose" });
    });
    const recorder = new BrowserRecorder({ session });
    await recorder.start();
    expect((await recorder.stop()).events.filter((event) => event.kind === "navigation")).toEqual([
      expect.objectContaining({ url: "https://mail.example.com/inbox#compose" }),
    ]);
  });

  it("injects one binding and page script, records actions and pages, and takes them away on stop", async () => {
    const { session, sent, emit } = fakeSession();
    const recorder = new BrowserRecorder({ session, now: () => 1_000 });
    await recorder.start();
    expect(sent.map((one) => one.method)).toEqual([
      "Page.enable", "Page.getFrameTree", "Runtime.enable", "Runtime.addBinding", "Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate", "Runtime.evaluate",
    ]);
    expect(sent[3]!.params).toEqual({ name: RECORDER_BINDING });
    expect(sent[4]!.params).toEqual({ source: RECORDER_SCRIPT });

    emit("Page.frameNavigated", { frame: { id: "F1", url: "https://mail.example.com/compose" } });
    emit("Runtime.bindingCalled", binding({ kind: "click", selector: "#new", role: "button", name: "New message", url: "https://mail.example.com/compose" }));
    emit("Runtime.bindingCalled", binding({ kind: "fill", selector: "input[name=to]", field: "email to", value: "priya@example.com", url: "https://mail.example.com/compose" }));

    const trace = await recorder.stop();
    expect(trace.events.map((event) => event.kind)).toEqual(["navigation", "click", "fill"]);
    expect(trace.events[0]).toMatchObject({ kind: "navigation", url: "https://mail.example.com/compose" });
    expect(sent.map((one) => one.method)).toContain("Runtime.removeBinding");
    expect(sent.map((one) => one.method)).toContain("Page.removeScriptToEvaluateOnNewDocument");
    expect(sent.find((one) => one.method === "Page.removeScriptToEvaluateOnNewDocument")!.params).toEqual({ identifier: "script-1" });
  });

  it("drops an event whose selector the driver cannot read", async () => {
    const { session, emit } = fakeSession();
    const recorder = new BrowserRecorder({ session });
    await recorder.start();
    emit("Runtime.bindingCalled", binding({ kind: "click", selector: "role=[name=\"x\"]", name: "Broken" }));
    emit("Runtime.bindingCalled", binding({ kind: "click", selector: "#save", name: "Save" }));
    const trace = await recorder.stop();
    expect(trace.events).toHaveLength(1);
    expect(trace.events[0]).toMatchObject({ kind: "click", selector: "#save" });
  });

  it("starts on an open page with that page as its first step", async () => {
    const { session, emit } = fakeSession("https://mail.example.com/inbox");
    const recorder = new BrowserRecorder({ session, now: () => 1_000 });
    await recorder.start();
    emit("Runtime.bindingCalled", binding({ kind: "click", selector: "#compose", name: "Compose" }));
    const trace = await recorder.stop();
    expect(trace.events.map((event) => event.kind)).toEqual(["navigation", "click"]);
    expect(trace.events[0]).toMatchObject({ kind: "navigation", url: "https://mail.example.com/inbox" });
  });

  it("does not start on a passkey or one-time-code page", async () => {
    const { session, emit } = fakeSession("https://id.example.com/otp");
    const recorder = new BrowserRecorder({ session });
    await recorder.start();
    expect(recorder.paused).toBe(true);
    emit("Runtime.bindingCalled", binding({ kind: "fill", selector: "#code", field: "one-time code", value: "123456" }));
    expect((await recorder.stop()).events).toEqual([]);
  });

  it("masks a secret fill before it reaches the trace", async () => {
    const { session, emit } = fakeSession();
    const recorder = new BrowserRecorder({ session });
    await recorder.start();
    emit("Runtime.bindingCalled", binding({ kind: "fill", selector: "#pw", field: "password", value: "hunter2", secret: true }));
    const trace = await recorder.stop();
    expect(JSON.stringify(trace)).not.toContain("hunter2");
    expect(trace.events[0]).toMatchObject({ kind: "fill", secret: true });
  });

  it("pauses on passkey and one-time-code pages until the person leaves", async () => {
    const { session, emit } = fakeSession();
    const recorder = new BrowserRecorder({ session });
    await recorder.start();
    emit("Page.frameNavigated", { frame: { id: "F1", url: "https://id.example.com/login" } });
    emit("Runtime.bindingCalled", binding({ kind: "click", selector: "#email", name: "Email" }));
    emit("Page.frameNavigated", { frame: { id: "F1", url: "https://id.example.com/otp" } });
    expect(recorder.paused).toBe(true);
    emit("Runtime.bindingCalled", binding({ kind: "fill", selector: "#code", field: "one-time code", value: "123456" }));
    emit("Page.frameNavigated", { frame: { id: "F1", url: "https://mail.example.com/inbox" } });
    expect(recorder.paused).toBe(false);
    const trace = await recorder.stop();
    expect(trace.events.map((event) => event.kind)).toEqual(["navigation", "click", "navigation"]);
    expect(JSON.stringify(trace)).not.toContain("123456");
  });

  it("captures screencast frames and stops the stream", async () => {
    vi.useFakeTimers();
    const { session, sent, emit } = fakeSession();
    const recorder = new BrowserRecorder({ session, screencast: { quality: 60, everyNthFrame: 2 } });
    await recorder.start();
    expect(sent.some((one) => one.method === "Page.startScreencast")).toBe(true);
    emit("Page.screencastFrame", {
      data: Buffer.from("frame").toString("base64"), sessionId: 7,
      metadata: { deviceWidth: 800, deviceHeight: 600, offsetTop: 0, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0 },
    });
    vi.advanceTimersByTime(200);
    expect(sent.some((one) => one.method === "Page.screencastFrameAck")).toBe(true);
    const trace = await recorder.stop();
    expect(trace.events[0]).toMatchObject({ kind: "screen-frame", mediaType: "image/jpeg", width: 800, height: 600 });
    expect(sent.some((one) => one.method === "Page.stopScreencast")).toBe(true);
  });
});
