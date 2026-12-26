import { createElement, type Dispatch } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, saveSettings } from "./api";
import { readChatSnapshot } from "./chat-snapshot";
import { sendReconciled } from "./optimistic-send";
import { initialState, StoreProvider, useStore, type Action } from "./store";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {});
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new DOMException("late", "TimeoutError")), ms);
    return stop.signal;
  });
});
afterEach(() => {
  initialState.bots = [];
  initialState.groups = [];
  delete initialState.newChat;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["bot", "room", "setting", "profile", "profile-room", "profile-edit", "blank", "prepare", "snapshot", "edit"])("releases a hung %s request", async (kind) => {
  const calls: { path: string; body?: string; aborted: boolean }[] = [];
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    const call = { path, body: init.body?.toString(), aborted: false };
    calls.push(call);
    init.signal?.addEventListener("abort", () => { call.aborted = true; reject(init.signal?.reason); }, { once: true });
  }));
  initialState.bots = [{ id: "bot", threadId: "thread", name: "Bot", title: "", description: "", notifications: true, unread: false,
    color: "green", modelSelection: { instanceId: "fake", model: "a" }, messages: [], tasks: [{ threadId: "thread", title: "", createdAt: 1 }] }];
  if (kind === "blank" || kind === "prepare") initialState.newChat = { session: 2, botId: "bot", held: [] };
  initialState.groups = [{ id: "room", threadId: "thread", name: "Team", memberIds: ["bot"], createdAt: 1,
    defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, messages: [] }];
  let dispatch!: Dispatch<Action>;
  function Capture() { dispatch = useStore().dispatch; return null; }
  renderToStaticMarkup(createElement(StoreProvider, null, createElement(Capture)));
  const failed = vi.fn();
  const line = { threadId: "thread", text: "hello", sendId: "send-0123456789abcdef" };
  if (kind === "setting") dispatch({ type: "updateTask", botId: "bot", threadId: "thread", patch: { approvalMode: "auto" } });
  if (kind.startsWith("profile")) dispatch({ type: "updateBot", botId: "bot", patch: { modelSelection: { instanceId: "fake", model: "changed" } } });
  if (kind === "snapshot") void readChatSnapshot(() => ({ selectedId: "" }), undefined).catch(failed);
  else if (kind.endsWith("room")) dispatch({ type: "sendGroup", groupId: "room", ...line });
  else if (kind.endsWith("edit")) dispatch({ type: "editMessage", botId: "bot", messageId: "old", ...line });
  else {
    if (kind === "prepare") dispatch({ type: "prepareNewChat", botId: "bot" });
    dispatch({ type: "send", botId: "bot", ...line, onError: failed });
  }
  await vi.advanceTimersByTimeAsync(61_000);
  expect(calls[0]?.aborted).toBe(true);
  if (["bot", "room", "edit"].includes(kind)) {
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
    expect(JSON.parse(calls[1]!.body!).sendId).toBe(line.sendId);
  } else if (kind === "snapshot") expect(failed).toHaveBeenCalledOnce();
  else {
    expect(calls.some((call) => /\/(messages|edit)$/.test(call.path))).toBe(false);
    if (kind === "prepare") expect(calls[1]?.aborted).toBe(true);
    if (kind === "setting" || kind === "profile") expect(failed).toHaveBeenCalledOnce();
  }
});

it("does not accept an aborted response body as a successful write", async () => {
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => new Response(new ReadableStream({
    start(controller) { init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason)); },
  })));
  const checked = expect(api("/write", { method: "POST", timeoutMs: 30 })).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.advanceTimersByTimeAsync(31);
  await checked;
});

it("recognizes the first receipt when a retry is refused", async () => {
  let tries = 0;
  await expect(sendReconciled(async () => {
    if (++tries === 1) throw new TypeError("lost");
    throw new ApiError("cap", 409);
  }, () => tries === 2, async () => {})).resolves.toEqual({ arrived: true });
});

it("keeps reading a slow snapshot while bytes arrive, then rejects a stalled body", async () => {
  const stream = (finish: boolean) => new Response(new ReadableStream({
    start(controller) {
      for (const [i, piece] of ['{"bots":', '[', ']', '}'].entries()) {
        setTimeout(() => controller.enqueue(new TextEncoder().encode(piece)), i * 20_000);
      }
      if (finish) setTimeout(() => controller.close(), 61_000);
    },
  }));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(stream(true)).mockImplementationOnce(() => Promise.resolve(stream(false))));
  const read = () => readChatSnapshot(() => ({ selectedId: "" }), undefined);
  const complete = expect(read()).resolves.toMatchObject({ bots: [] });
  await vi.advanceTimersByTimeAsync(61_000);
  await complete;
  const stopped = expect(read()).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.advanceTimersByTimeAsync(91_000);
  await stopped;
});

it("rejects a bounded send when the body disconnects after acceptance", async () => {
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError("connection lost")); },
  }), { status: 202 }));
  await expect(api("/write", { method: "POST", timeoutMs: 30_000 })).rejects.toThrow("connection lost");
});

it("bounds a save in a browser without AbortSignal.any, whichever signal ends it", async () => {
  vi.stubGlobal("fetch", (_: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    if (init.signal?.aborted) reject(init.signal.reason);
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  }));
  const any = AbortSignal.any;
  Object.assign(AbortSignal, { any: undefined });
  try {
    const save = (signal: AbortSignal) => saveSettings("/api/bots/bot", { method: "PATCH", signal });
    const late = expect(save(new AbortController().signal)).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(30_000);
    await late;
    const left = new AbortController(), stopped = expect(save(left.signal)).rejects.toMatchObject({ name: "AbortError" });
    left.abort();
    await stopped;
    await expect(save(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    Object.assign(AbortSignal, { any });
  }
});
