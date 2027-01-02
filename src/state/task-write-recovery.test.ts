import { createElement, type Dispatch } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queueMcpClick } from "@/lib/mcp-switch-queue";
import { initialState, MESSAGE_PAGE_SIZE, StoreProvider, useStore, type Action, type BotAnnouncement } from "./store";
import { settingsSaved } from "./settings-saved";

const SNAPSHOT = `/api/bots/bot?messages=${MESSAGE_PAGE_SIZE}`;

const bot: BotAnnouncement = {
  id: "bot", threadId: "thread", name: "Fixture", title: "", description: "",
  notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "saved" },
  tasks: [{ threadId: "thread", title: "Thread", createdAt: 1, approvalMode: "ask" }],
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const deferred = () => {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
};
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

// Server rendering avoids mounting live event effects; every HTTP request is an offline fixture.
function mount(request: typeof fetch) {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("window", {});
  let dispatch!: Dispatch<Action>;
  let flushBotPatches!: ReturnType<typeof useStore>["flushBotPatches"];
  function Capture() { ({ dispatch, flushBotPatches } = useStore()); return null; }
  renderToStaticMarkup(createElement(StoreProvider, null, createElement(Capture)));
  return {
    flushBotPatches,
    switchModel: (updateBotDefault: boolean) => dispatch({ type: "setModel", botId: "bot", threadId: "thread", selection: { instanceId: "fake", model: "next" }, updateBotDefault }),
    profile: () => dispatch({ type: "updateBot", botId: "bot", patch: { title: "Updated" } }),
    update: () => dispatch({ type: "updateTask", botId: "bot", threadId: "thread", patch: { approvalMode: "auto" } }),
    move: () => dispatch({ type: "updateTask", botId: "bot", threadId: "thread", patch: { projectId: null } }),
    send: (onError?: () => void) => dispatch({ type: "send", botId: "bot", threadId: "thread", text: "Continue", onError }),
  };
}
afterEach(() => { initialState.bots = []; vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a message after a click on a server switch", () => {
  const sending = () => {
    initialState.bots = [{ ...bot, messages: [] }];
    const requests = vi.fn<typeof fetch>(async () => response({}));
    return { controls: mount(requests), sent: () => requests.mock.calls.some(([path]) => path === "/api/bots/bot/messages") };
  };

  it.each(["saved", "refused"])("waits until the click is %s", async (end) => {
    const { controls, sent } = sending();
    const answered = deferred();
    const click = queueMcpClick({ botId: "bot", action: { name: "vinted", on: true } }, async () => {
      await answered.promise;
      if (end === "refused") throw new Error("A bot is working right now.");
    }).catch(() => {});
    controls.send();
    await flush();
    expect(sent()).toBe(false);
    answered.resolve(response({}));
    await click;
    await flush();
    expect(sent()).toBe(true);
  });

  it("does not wait for another bot's click", async () => {
    const { controls, sent } = sending();
    const answered = deferred();
    const click = queueMcpClick({ botId: "other", action: { name: "vinted", on: true } }, async () => { await answered.promise; });
    controls.send();
    await flush();
    expect(sent()).toBe(true);
    answered.resolve(response({}));
    await click;
  });
});

describe("a message after a settings change the server does not answer", () => {
  const unanswered = (settings: string) => {
    initialState.bots = [{ ...bot, messages: [] }];
    const sent: string[] = [];
    let answer = () => {};
    const requests = vi.fn<typeof fetch>((path, init) => {
      if (init?.method === "POST") sent.push(String(path));
      if (path !== settings) return Promise.resolve(response({}));
      return new Promise((resolve, reject) => {
        answer = () => resolve(response({ bot }));
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error));
      });
    });
    return { controls: mount(requests), sent, answer: () => answer() };
  };

  it("comes back within 30 s, however many changes wait, and is not sent later", async () => {
    const { controls, sent, answer } = unanswered("/api/bots/bot/tasks/thread");
    for (let change = 0; change < 3; change++) controls.move();
    const onError = vi.fn();
    controls.send(onError);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onError).toHaveBeenCalledOnce();
    answer();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toEqual([]);
  });

  it.each(["thread", "follower"])("waits for a pending model save before counting context for a %s", async (threadId) => {
    initialState.bots = [{ ...bot, messages: [] }];
    const save = deferred();
    const controls = mount(() => save.promise);
    controls.switchModel(threadId === "follower");
    const count = vi.fn();
    const pending = controls.flushBotPatches("bot", threadId).then(count);
    await flush();
    expect(count).not.toHaveBeenCalled();
    save.resolve(response({ bot }));
    await pending;
    expect(count).toHaveBeenCalledOnce();
  });

  it("names the settings as the reason, and keeps the server's words when it refused the change", async () => {
    await expect(settingsSaved(Promise.reject(new DOMException("signal timed out", "TimeoutError")))).rejects.toThrow("could not be saved, so this work was not started");
    await expect(settingsSaved(Promise.reject(new Error("the bot is working")))).rejects.toThrow("the bot is working");
  });

  it("is sent as soon as a slow save ends", async () => {
    const { controls, sent, answer } = unanswered("/api/bots/bot/tasks/thread");
    controls.move();
    controls.send();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toEqual([]);
    answer();
    await flush();
    expect(sent).toEqual(["/api/bots/bot/messages"]);
  });
});

describe("thread setting save recovery", () => {
  it("does not let a successful queued folder move mask a failed approval save", async () => {
    const firstWrite = deferred();
    const secondWrite = deferred();
    let writes = 0;
    const requests = vi.fn<typeof fetch>(async (path) => {
      if (path === "/api/bots/bot/tasks/thread") return ++writes === 1 ? firstWrite.promise : secondWrite.promise;
      return response({});
    });
    const controls = mount(requests);
    controls.update();
    controls.move();
    controls.send();
    firstWrite.resolve(response({ error: "Approval save failed" }, 500));
    await flush();
    expect(writes).toBe(2);
    secondWrite.resolve(response({ bot }));
    await flush();
    expect(requests.mock.calls.some(([path]) => path === "/api/bots/bot/messages")).toBe(false);
    controls.send();
    await flush();
    expect(requests).toHaveBeenLastCalledWith("/api/bots/bot/messages", expect.objectContaining({ method: "POST" }));
  });

  it("does not revive a failed send that was waiting on a slower profile save", async () => {
    initialState.bots = [{ ...bot, messages: [] }];
    const profileSave = deferred();
    const reconciled = deferred();
    const requests = vi.fn<typeof fetch>(async (path) => {
      if (path === "/api/bots/bot") return profileSave.promise;
      if (path === "/api/bots/bot/tasks/thread") return response({ error: "Save failed" }, 500);
      if (path === SNAPSHOT) return reconciled.promise;
      return response({});
    });
    const controls = mount(requests);
    controls.profile();
    controls.update();
    controls.send();
    await flush();
    expect(requests.mock.calls.some(([path]) => path === "/api/bots/bot")).toBe(true);
    reconciled.resolve(response({ bot }));
    await flush();
    profileSave.resolve(response({ bot }));
    await flush();
    expect(requests.mock.calls.some(([path]) => path === "/api/bots/bot/messages")).toBe(false);
    controls.send();
    await flush();
    expect(requests).toHaveBeenLastCalledWith("/api/bots/bot/messages", expect.objectContaining({ method: "POST" }));
  });

  it("blocks an immediate send, then permits a new send after authoritative reconciliation", async () => {
    const reconcile = deferred();
    const requests = vi.fn<typeof fetch>(async (path) => {
      if (path === "/api/bots/bot/tasks/thread") return response({ error: "Save failed" }, 500);
      if (path === SNAPSHOT) return reconcile.promise;
      return response({});
    });
    const controls = mount(requests);
    controls.update();
    controls.send();
    await flush();
    expect(requests.mock.calls.map(([path]) => path)).toEqual(["/api/bots/bot/tasks/thread", SNAPSHOT]);
    reconcile.resolve(response({ bot }));
    await flush();
    expect(requests).toHaveBeenCalledTimes(2);
    controls.send();
    await flush();
    expect(requests).toHaveBeenLastCalledWith("/api/bots/bot/messages", expect.objectContaining({ method: "POST" }));
  });

  it.each(["unreachable", "missing bot"])("stays blocked when reconciliation is %s", async (failure) => {
    const requests = vi.fn<typeof fetch>(async (path) => path === SNAPSHOT
      ? response(failure === "unreachable" ? { error: "Offline" } : {}, failure === "unreachable" ? 503 : 200)
      : response({ error: "Save failed" }, 500));
    const controls = mount(requests);
    controls.update();
    await flush();
    controls.send();
    await flush();
    expect(requests.mock.calls.map(([path]) => path)).toEqual(["/api/bots/bot/tasks/thread", SNAPSHOT]);
  });

  it("asks again after a failed reconciliation, and permits a send once the server answers", async () => {
    let reachable = false;
    const requests = vi.fn<typeof fetch>(async (path) => {
      if (path === SNAPSHOT) return reachable ? response({ bot }) : response({ error: "Offline" }, 503);
      if (path === "/api/bots/bot/tasks/thread") return response({ error: "Save failed" }, 500);
      return response({});
    });
    const controls = mount(requests);
    controls.update();
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(requests.mock.calls.filter(([path]) => path === SNAPSHOT)).toHaveLength(2);
    reachable = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(requests.mock.calls.filter(([path]) => path === SNAPSHOT)).toHaveLength(3);
    controls.send();
    await flush();
    expect(requests).toHaveBeenLastCalledWith("/api/bots/bot/messages", expect.objectContaining({ method: "POST" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests.mock.calls.filter(([path]) => path === SNAPSHOT), "no more reads once reconciled").toHaveLength(3);
  });

  it("does not let an old reconciliation clear a newer write", async () => {
    const reconcile = deferred();
    const nextWrite = deferred();
    let writes = 0;
    const requests = vi.fn<typeof fetch>(async (path) => {
      if (path === SNAPSHOT) return reconcile.promise;
      if (path === "/api/bots/bot/tasks/thread") return ++writes === 1
        ? response({ error: "Save failed" }, 500) : nextWrite.promise;
      return response({});
    });
    const controls = mount(requests);
    controls.update();
    await flush();
    controls.update();
    await flush();
    reconcile.resolve(response({ bot }));
    await flush();
    controls.send();
    await flush();
    expect(requests.mock.calls.some(([path]) => path === "/api/bots/bot/messages")).toBe(false);
    nextWrite.resolve(response({ bot }));
    await flush();
    expect(requests.mock.calls.some(([path]) => path === "/api/bots/bot/messages")).toBe(false);
    controls.send();
    await flush();
    expect(requests).toHaveBeenLastCalledWith("/api/bots/bot/messages", expect.objectContaining({ method: "POST" }));
  });
});
