// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointCardBridge, PointCardMessage } from "../../../shared/point-and-ask";
import type { ScreenPick } from "../../../shared/screen-pick";
import { POINT_BOT_KEY, POINT_THREADS_KEY } from "@/lib/point-chat";
import { ApiError } from "@/state/api";
import { forgetStops } from "@/lib/stop-turn";
import { setLocale } from "@/lib/i18n";

const calls = vi.hoisted(() => ({ list: [] as Array<{ path: string; init?: { method?: string; body?: unknown } }>, answer: null as null | ((path: string, init?: { method?: string }) => Promise<unknown>) }));
vi.mock("@/state/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/api")>(),
  api: (path: string, init?: { method?: string; body?: unknown }) => {
    calls.list.push({ path, init });
    return calls.answer!(path, init);
  },
}));

const { PointPopup } = await import("./PointPopup");

const PICK: ScreenPick = { kind: "screen", what: "spot", app: { name: "Notes" }, display: { width: 1440, height: 900 }, point: { x: 10, y: 10 } };
const BOTS = { bots: [{ id: "scout", name: "Scout", tasks: [] }] };

let hear: ((message: PointCardMessage) => void) | null;
let host: HTMLDivElement;
let bridge: PointCardBridge;
let root: Root;

class FakeEvents {
  static made: FakeEvents[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;
  private opened: Array<() => void> = [];
  constructor() { FakeEvents.made.push(this); setTimeout(() => { for (const run of this.opened) run(); }, 0); }
  addEventListener(name: string, run: () => void) { if (name === "open") this.opened.push(run); }
  close() { this.closed = true; }
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const say = async (message: PointCardMessage) => { await act(async () => { hear!(message); }); await settle(); };
const capture = (id: number) => say({ kind: "capture", value: { id, pick: PICK, app: "Notes", icon: null } });
const posts = (path: string) => calls.list.filter((call) => call.init?.method === "POST" && call.path.includes(path));

async function type(words: string) {
  const field = host.querySelector<HTMLTextAreaElement>("[data-point-field]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, words);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const send = async () => { await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-send]")!.click(); }); await settle(); };

beforeEach(() => {
  setLocale("en");
  forgetStops();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEvents);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  FakeEvents.made = [];
  calls.list = [];
  calls.answer = (path) => Promise.resolve(path.startsWith("/api/bots?") ? BOTS : {});
  hear = null;
  localStorage.clear();
  bridge = {
    listen: (callback) => { hear = callback; return () => { hear = null; }; },
    close: vi.fn(), size: vi.fn(), mode: vi.fn(), drag: vi.fn(), look: vi.fn(), allowScreen: vi.fn(), openInApp: vi.fn(), dictate: vi.fn(),
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return act(async () => { root.render(createElement(PointPopup, { bridge })); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});


describe("capture and send lifecycle regressions", () => {
  function answers() {
    calls.answer = (path) => Promise.resolve(path.startsWith("/api/bots?") ? BOTS : path.endsWith("/tasks") ? { task: { threadId: "review-thread" } } : path.startsWith("/api/attachments") ? { path: "image.jpg", mime: "image/jpeg", bytes: 3 } : {});
  }
  it("isolates paired recipients and threads when the relay reuses a port", async () => {
    await act(async () => { root.unmount(); });
    localStorage.setItem(POINT_BOT_KEY, "old");
    const previous = JSON.stringify({ scout: "other-thread" });
    localStorage.setItem(POINT_THREADS_KEY, previous);
    const sendDraft = vi.fn(async () => true);
    const remote = { ...bridge, paired: { send: sendDraft, cancel: vi.fn(), scope: "a".repeat(64) } };
    const bots = [{ id: "scout", name: "Scout", tasks: [{ threadId: "other-thread" }] }, { id: "old", name: "Other" }];
    calls.answer = async path => path.startsWith("/api/bots?") ? { bots } :
      path.endsWith("/tasks") ? { task: { threadId: "new-thread" } } : {};
    root = createRoot(host);
    await act(async () => { root.render(createElement(PointPopup, { bridge: remote })); });
    await settle();
    await capture(107);
    await say({ kind: "picture", value: { id: 107, error: "no-access" } });
    await type("Ask Scout");
    await send();
    expect(sendDraft).toHaveBeenCalledWith(expect.objectContaining({ botId: "scout", threadId: "new-thread" }));
    expect(posts("/messages")).toHaveLength(0);
    expect(localStorage.getItem(POINT_BOT_KEY)).toBe("old");
    expect(localStorage.getItem(POINT_THREADS_KEY)).toBe(previous);
    expect(localStorage.getItem(POINT_BOT_KEY + "." + remote.paired.scope)).toBe("scout");
    expect(JSON.parse(localStorage.getItem(POINT_THREADS_KEY + "." + remote.paired.scope)!)).toEqual({ scout: "new-thread" });
  });
  it("stops a pending upload from posting after a refresh removes the recipient", async () => {
    answers();
    await settle();
    await say({ kind: "reset", value: undefined });
    const original = calls.answer!;
    const listing = deferred<unknown>();
    const upload = deferred<unknown>();
    calls.answer = (path, init) => path.startsWith("/api/bots?") ? listing.promise
      : path.startsWith("/api/attachments") ? upload.promise : original(path, init);
    await capture(113);
    await say({ kind: "picture", value: { id: 113, bytes: new Uint8Array([1, 2, 3]), width: 10, height: 10 } });
    await type("For Scout");
    await send();
    expect(posts("/attachments")).toHaveLength(1);
    await act(async () => { listing.resolve({ bots: [{ id: "other", name: "Other", tasks: [] }] }); });
    upload.resolve({ path: "image.jpg", mime: "image/jpeg", bytes: 3 });
    await settle();
    expect(posts("/messages")).toHaveLength(0);
    expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.value).toBe("For Scout");
  });
  it("requires a new selection when a capture refresh loses the draft recipient", async () => {
    answers();
    const original = calls.answer!;
    await settle();
    await say({ kind: "reset", value: undefined });
    await type("This is for Scout");
    calls.answer = (path, init) => path.startsWith("/api/bots?")
      ? Promise.resolve({ bots: [{ id: "other", name: "Other", tasks: [] }] })
      : original(path, init);
    await capture(112);
    await say({ kind: "picture", value: { id: 112, error: "no-access" } });
    await send();
    expect(posts("/tasks")).toHaveLength(0);
    expect(posts("/messages")).toHaveLength(0);
    await act(async () => { host.querySelector<HTMLButtonElement>("button[aria-expanded][title]")!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[role="menuitemradio"]')!.click(); });
    await send();
    expect(posts("/messages").map(call => call.path)).toEqual(["/api/bots/other/messages"]);
  });
  it.each(["empty", "capture", "text"])("applies a changed default only before drafting (%s)", async (draft) => {
    answers();
    const original = calls.answer!;
    calls.answer = (path, init) => path.startsWith("/api/bots?")
      ? Promise.resolve({ bots: [...BOTS.bots, { id: "other", name: "Other", tasks: [] }] })
      : original(path, init);
    await settle();
    await say({ kind: "reset", value: undefined });
    await capture(111);
    await say({ kind: "picture", value: { id: 111, error: "no-access" } });
    if (draft !== "capture") {
      await say({ kind: "reset", value: undefined });
      if (draft === "text") await type("This is for Scout");
    }
    await act(async () => {
      localStorage.setItem(POINT_BOT_KEY, "other");
      window.dispatchEvent(new StorageEvent("storage", { key: POINT_BOT_KEY, newValue: "other" }));
    });
    if (draft !== "text") await type("What is here?");
    await send();
    const expected = draft === "empty" ? "other" : "scout";
    expect(posts("/messages").map(call => call.path)).toEqual([`/api/bots/${expected}/messages`]);
  });
  it.each(["unmount", "pagehide"])("cancels a capture on %s during upload", async (event) => {
    answers();
    const original = calls.answer!;
    const upload = deferred<unknown>();
    calls.answer = (path, init) => path.startsWith("/api/attachments") ? upload.promise : original(path, init);
    await settle();
    await capture(110);
    await say({ kind: "picture", value: { id: 110, bytes: new Uint8Array([1, 2, 3]), width: 10, height: 10 } });
    await type("What is here?");
    await send();
    expect(posts("/attachments")).toHaveLength(1);
    await act(async () => {
      if (event === "unmount") root.render(null);
      else window.dispatchEvent(new Event("pagehide"));
    });
    upload.resolve({ path: "image.jpg", mime: "image/jpeg", bytes: 3 });
    await settle();
    expect(posts("/messages")).toHaveLength(0);
  });
  it("waits for a pending screenshot, then includes it", async () => {
    answers(); await settle(); await capture(101); await type("What is this?"); await send();
    expect(posts("/messages")).toHaveLength(0);
    await say({ kind: "picture", value: { id: 101, bytes: new Uint8Array([1,2,3]), width: 10, height: 10 } });
    await send();
    expect(posts("/attachments")).toHaveLength(1);
    expect(JSON.parse(String(posts("/messages")[0]!.init!.body)).pointed[0].picture).toBe("Notes-101.jpg");
    expect(host.querySelectorAll("[data-point-chip]")).toHaveLength(0);
  });
  it("retries an ambiguously failed message with the original deduplication id", async () => {
    answers(); const original = calls.answer!; let first = true;
    calls.answer = (path, init) => {
      if (path.endsWith("/messages") && first) { first = false; return Promise.reject(new Error("response lost after acceptance")); }
      return original(path, init);
    };
    await settle(); await capture(102); await say({ kind: "picture", value: { id: 102, error: "no-access" } }); await type("Do this once"); await send(); await send();
    const sent = posts("/messages").map((c) => JSON.parse(String(c.init!.body)));
    expect(sent).toHaveLength(2); expect(sent[0].text).toBe(sent[1].text);
    expect(sent[0].sendId).toBe(sent[1].sendId);
  });
  it("asks for the conversation again with the same identity after its answer was lost", async () => {
    answers(); const original = calls.answer!; let first = true;
    calls.answer = (path, init) => {
      if (path.endsWith("/tasks") && first) { first = false; return Promise.reject(new Error("response lost after the conversation was made")); }
      return original(path, init);
    };
    await settle(); await capture(104); await say({ kind: "picture", value: { id: 104, error: "no-access" } }); await type("Only one conversation"); await send(); await send();
    const made = posts("/tasks").map((c) => JSON.parse(String(c.init!.body)));
    expect(made).toHaveLength(2);
    expect(made[1].sendId).toBe(made[0].sendId);
    expect(JSON.parse(String(posts("/messages")[0]!.init!.body)).sendId).toBe(made[0].sendId);
  });
  it("keeps the newer conversation when a reset cancels task creation", async () => {
    answers();
    const original = calls.answer!;
    const older = deferred<unknown>();
    calls.answer = (path, init) => path.endsWith("/tasks") ? older.promise : original(path, init);
    await settle();
    await capture(105);
    await say({ kind: "picture", value: { id: 105, error: "no-access" } });
    await type("old ask");
    await send();
    expect(posts("/tasks")).toHaveLength(1);
    await say({ kind: "reset", value: undefined });
    calls.answer = original;
    await capture(106);
    await say({ kind: "picture", value: { id: 106, error: "no-access" } });
    await type("new ask");
    await send();
    const saved = () => JSON.parse(localStorage.getItem(POINT_THREADS_KEY) ?? "{}");
    expect(saved()).toEqual({ scout: "review-thread" });
    await act(async () => { older.resolve({ task: { threadId: "obsolete" } }); });
    expect(saved()).toEqual({ scout: "review-thread" });
    expect(posts("/messages")).toHaveLength(1);
  });
  it("keeps the recipient fixed until task creation and delivery finish", async () => {
    const made = deferred<unknown>();
    const both = { bots: [...BOTS.bots, { id: "helper", name: "Helper", tasks: [] }] };
    calls.answer = (path) => Promise.resolve(path.startsWith("/api/bots?") ? both : path.endsWith("/tasks") ? made.promise : {});
    await settle(); await say({ kind: "reset", value: undefined }); await capture(103); await say({ kind: "picture", value: { id: 103, error: "no-access" } }); await type("first ask"); await send();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-point-chat] button[aria-expanded]')!.click(); });
    const helper = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(b => b.textContent?.includes("Helper"))!;
    expect(helper.disabled).toBe(true);
    await act(async () => { helper.click(); });
    made.resolve({ task: { threadId: "scout-thread" } }); await settle();
    expect(host.querySelector("[data-point-chat]")!.textContent).toContain("Scout");
    await type("follow-up for Helper"); await send();
    expect(posts("/messages").map(c => c.path)).toEqual(["/api/bots/scout/messages", "/api/bots/scout/messages"]);
  });
  it("revokes the older screenshot URL when replacing the same pick", async () => {
    answers();
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:old").mockReturnValueOnce("blob:new");
    const revoked = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await settle(); await capture(104);
    await say({ kind: "picture", value: { id: 104, bytes: new Uint8Array([1]), width: 10, height: 10 } });
    await capture(105);
    await say({ kind: "picture", value: { id: 105, bytes: new Uint8Array([2]), width: 10, height: 10 } });
    await say({ kind: "reset", value: undefined });
    expect(created).toHaveBeenCalledTimes(2);
    expect(revoked.mock.calls).toEqual([["blob:old"], ["blob:new"]]);
  });
  it("reconciles a non-resumable connection against transcript and task status", async () => {
    answers(); await settle(); await capture(106); await say({ kind: "picture", value: { id: 106, error: "no-access" } }); await type("hello"); await send();
    const original = calls.answer!;
    calls.answer = (path, init) => path.includes("/threads/") ? Promise.resolve({ messages: [{ id: "reply", role: "bot", kind: "text", text: "Recovered reply", at: Date.now() }] }) : path.includes("/bots/scout?") ? Promise.resolve({ bot: { tasks: [{ threadId: "review-thread", busy: false }] } }) : original(path, init);
    const before = calls.list.length;
    await act(async () => { FakeEvents.made[0]!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "new-server:5" }) }); });
    await settle();
    expect(calls.list.length).toBeGreaterThan(before);
    expect(host.querySelector("[data-point-working]")).toBeNull();
    expect(host.textContent).toContain("Recovered reply");
  });
  it("keeps voice delivered just before its capture", async () => {
    await settle();
    await say({ kind: "words", value: { id: 107, said: { text: "make this bigger" } } });
    await capture(107);
    expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.value).toBe("make this bigger");
    expect(host.querySelector("[data-point-said]")).not.toBeNull();
  });
});

it("stops only the popup thread and the observed turn", async () => {
  calls.answer = path => Promise.resolve(path.startsWith("/api/bots?") ? BOTS : path.endsWith("/tasks") ? { task: { threadId: "stop-thread" } } : {});
  await settle(); await type("work"); await send();
  await act(async () => { FakeEvents.made[0]!.onmessage!({ data: JSON.stringify({ kind: "runtime", event: { type: "turn.started", threadId: "stop-thread", turnId: "exact-turn", botId: "scout" } }) }); });
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-stop]")!.click(); });
  expect(posts("/interrupt")).toHaveLength(1);
  expect(posts("/interrupt")[0]!.path).toBe("/api/bots/scout/interrupt");
  expect(JSON.parse(String(posts("/interrupt")[0]!.init!.body))).toEqual({ threadId: "stop-thread", turnId: "exact-turn" });
});
it("allows editing after a definite server rejection", async () => {
  calls.answer = path => path.endsWith("/messages") ? Promise.reject(new ApiError("Invalid message", 400)) : Promise.resolve(path.startsWith("/api/bots?") ? BOTS : path.endsWith("/tasks") ? { task: { threadId: "reject-thread" } } : {});
  await settle(); await type("bad request"); await send();
  expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.readOnly).toBe(false);
  await type("corrected request");
  expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.value).toBe("corrected request");
  expect(host.querySelectorAll("[data-point-line=user]")).toHaveLength(0);
});
it("keeps capture and voice received in the same batch, and coalesces bot reads", async () => {
  await settle(); const before = calls.list.filter(call => call.path === "/api/bots?messages=0").length;
  await act(async () => {
    hear!({ kind: "capture", value: { id: 108, pick: PICK, app: "Notes", icon: null } });
    hear!({ kind: "words", value: { id: 108, said: { text: "same batch" } } });
  });
  expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.value).toBe("same batch");
  expect(calls.list.filter(call => call.path === "/api/bots?messages=0")).toHaveLength(before);
});
it("releases a missing screenshot after the bounded wait", async () => {
  await settle(); vi.useFakeTimers();
  try {
    await act(async () => { hear!({ kind: "capture", value: { id: 109, pick: PICK, app: "Notes", icon: null } }); });
    await type("continue without picture");
    expect(host.querySelector<HTMLButtonElement>("[data-point-send]")!.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(host.querySelector<HTMLButtonElement>("[data-point-send]")!.disabled).toBe(false);
    expect(host.textContent).toContain("picture");
  } finally { vi.useRealTimers(); }
});

it("keeps a declined paired capture editable instead of locking it for retry", async () => {
  const confirm = vi.fn(async () => false);
  bridge.paired = { scope: "device-a", send: confirm, cancel: vi.fn() };
  calls.answer = path => Promise.resolve(path.startsWith("/api/bots?") ? BOTS : path.endsWith("/tasks") ? { task: { threadId: "paired" } } : {});
  await settle();
  await type("change this");
  await send();
  expect(confirm).toHaveBeenCalledOnce();
  expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.readOnly).toBe(false);
  expect(host.querySelectorAll("[data-point-line=user]")).toHaveLength(0);
  expect(posts("/messages")).toHaveLength(0);
});

it("waits for the visible signed-in card and never uses local bots, threads or events", async () => {
  await act(async () => { root.unmount(); });
  calls.list = [];
  const first = deferred<typeof BOTS.bots>();
  const late = deferred<{ messages: { id: string; text: string }[]; state: "idle" }>();
  const paired = {
    replies: vi.fn(async () => ({ messages: [{ id: "one", text: "Remote response" }], state: "needs-you" as "needs-you" | "idle" })),
    scope: "b".repeat(64), cancel: vi.fn(), send: vi.fn(async () => true),
    list: vi.fn(async () => BOTS.bots).mockReturnValueOnce(first.promise),
    create: vi.fn(async () => "signed-thread"),
  };
  root = createRoot(host);
  await act(async () => { root.render(createElement(PointPopup, { bridge: { ...bridge, paired } })); });
  await capture(110);
  expect(calls.list).toEqual([]);
  expect(paired.list).not.toHaveBeenCalled();
  await say({ kind: "visible", value: undefined });
  await say({ kind: "reset", value: undefined });
  await capture(111);
  await say({ kind: "visible", value: undefined });
  first.resolve([{ id: "stale", name: "Old", tasks: [] }]);
  await settle();
  expect(paired.list).toHaveBeenCalledTimes(2);
  await say({ kind: "picture", value: { id: 111, error: "no-access" } });
  await type("Ask Scout");
  await send();
  expect(paired.create).toHaveBeenCalledWith("scout", expect.any(String));
  expect(paired.send).toHaveBeenCalledWith(expect.objectContaining({ botId: "scout", threadId: "signed-thread" }));
  expect(host.textContent).toContain("Remote response");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-needs-you]")!.click(); });
  expect(bridge.openInApp).toHaveBeenCalledWith("scout", "signed-thread");
  const replaced = deferred<Awaited<ReturnType<typeof paired.replies>>>();
  paired.replies.mockReturnValueOnce(replaced.promise);
  await type("First follow-up");
  await send();
  expect(paired.replies).toHaveBeenCalledTimes(2);
  const confirming = deferred<boolean>();
  paired.send.mockReturnValueOnce(confirming.promise);
  paired.replies.mockResolvedValueOnce({ messages: [{ id: "latest", text: "Current answer" }], state: "idle" });
  await type("Newer follow-up");
  await send();
  expect(paired.send).toHaveBeenCalledTimes(3);
  expect(paired.replies).toHaveBeenCalledTimes(2);
  replaced.resolve({ messages: [{ id: "older", text: "Superseded answer" }], state: "needs-you" });
  await settle();
  expect(host.textContent).not.toContain("Superseded answer");
  expect(host.querySelector("[data-point-needs-you]")).toBeNull();
  confirming.resolve(true);
  await settle();
  expect(host.textContent).toContain("Current answer");
  expect(host.textContent).not.toContain("Superseded answer");
  paired.replies.mockReturnValueOnce(late.promise);
  await type("Follow up");
  await send();
  expect(paired.replies).toHaveBeenCalledTimes(4);
  await say({ kind: "reset", value: undefined });
  late.resolve({ messages: [{ id: "two", text: "Stale response" }], state: "idle" });
  await settle();
  expect(host.textContent).not.toContain("Stale response");
  expect(host.textContent).not.toContain("Remote response");
  expect(FakeEvents.made).toEqual([]);
  expect(calls.list).toEqual([]);
  expect(localStorage.getItem(POINT_BOT_KEY + "." + paired.scope)).toBeNull();
  expect(localStorage.getItem(POINT_THREADS_KEY + "." + paired.scope)).toBeNull();
});
