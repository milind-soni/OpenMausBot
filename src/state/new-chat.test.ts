// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmSend, failedComposerSends, getDraft, holdUnsentSend, recoverFailedComposerSend, rememberFailedComposerSend } from "@/lib/drafts";
import { StoreProvider, useStore, type Action, type AppState, type Bot, type Message } from "./store";
import { newChatBot, newChatThreadId, reopenUnsentNewChat } from "./new-chat";
import { ownChatStarted, setTeamChats } from "./team-chats";
import { BOT_LIMIT_CODE } from "../../shared/bot-limit";

class FixtureEventSource {
  static current: FixtureEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() { FixtureEventSource.current = this; }
  close() {}
  send(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

const line = (id: string): Message => ({ id, at: 1, role: "user", kind: "text", text: id, parentId: null });
const bot = (threadId: string, threads: string[]): Bot => ({
  id: "bot", threadId, name: "Pepper", title: "", description: "", notifications: false,
  unread: false, color: "green", modelSelection: { instanceId: "fake", model: "fixture" },
  tasks: threads.map((id) => ({ threadId: id, title: id, createdAt: 1 })), messages: [line(`said-in-${threadId}`)], activeLeafId: `said-in-${threadId}`,
});
const other: Bot = { ...bot("x", ["x"]), id: "other", name: "Other" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const DRAFT = newChatThreadId("bot");

let state!: AppState;
let dispatch!: Dispatch<Action>;
function Probe() {
  ({ state, dispatch } = useStore());
  return null;
}
let root: Root;
let container: HTMLDivElement;
let creates: Array<{ projectId?: string; sendId?: string; prepare?: boolean; select?: boolean; requireSavedModel?: boolean }>;
let discards: string[];
let sends: Array<{ threadId?: string; text: string }>;
let taskPatches: string[];
let taskPatchBodies: object[];
let createAnswer: Promise<Response> | null;
let prepareAnswer: Promise<Response> | null;
let rejectMessage: boolean;
let switchAnswer: Promise<Response> | null;
let patchAnswer: Promise<Response> | null;

const send = (text: string, extra: Partial<Extract<Action, { type: "send" }>> = {}) =>
  flushSync(() => dispatch({ type: "send", botId: "bot", threadId: DRAFT, text, sendId: `send-${text}`, ...extra }));
const openBlank = (projectId?: string) => flushSync(() => dispatch({ type: "newTask", botId: "bot", ...(projectId ? { projectId } : {}) }));

beforeEach(async () => {
  creates = [];
  discards = [];
  sends = [];
  taskPatches = [];
  taskPatchBodies = [];
  createAnswer = null;
  prepareAnswer = null;
  rejectMessage = false;
  switchAnswer = null;
  patchAnswer = null;
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, String(value)); },
    removeItem: (key: string) => { stored.delete(key); }, clear: () => stored.clear(),
  });
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/bots?")) return json({ bots: [bot("a", ["a"]), other], groups: [] });
    if (path === "/api/bots/bot/tasks") {
      const body = JSON.parse(String(init?.body));
      creates.push(body);
      if (body.prepare) return prepareAnswer ?? json({ prepared: "early" }, 201);
      return createAnswer ?? json({ bot: { ...bot("made", ["a", "made"]), messages: [] } }, 201);
    }
    if (path.startsWith("/api/bots/bot/prepared-tasks/") && init?.method === "DELETE") {
      discards.push(path.slice("/api/bots/bot/prepared-tasks/".length));
      return json({ discarded: true });
    }
    if (path === "/api/bots/bot/messages") {
      const body = JSON.parse(String(init?.body));
      sends.push(body);
      if (rejectMessage) return json({ error: "not sent" }, 500);
      return json({ threadId: body.threadId, message: { ...line(body.sendId), sendId: body.sendId } });
    }
    if (/^\/api\/bots\/bot\/tasks\/[^/]+$/.test(path) && init?.method === "PATCH") {
      taskPatches.push(path);
      taskPatchBodies.push(JSON.parse(String(init.body)));
      if (patchAnswer) return patchAnswer;
    }
    if (path === "/api/bots/bot/tasks/a") return json({ bot: bot("a", ["a"]) });
    if (path.startsWith("/api/bots/bot/tasks/made") && init?.method === "POST") return json({ bot: bot("made", ["a", "b", "made"]) });
    if (path.startsWith("/api/bots/bot/tasks/b")) return switchAnswer ?? json({ bot: bot("b", ["a", "b"]) });
    if (path === "/api/instances") return json({ instances: [] });
    if (path.startsWith("/api/routines?since=")) return json({ routines: [], runs: [] });
    if (path === "/api/webhooks") return json({ webhooks: [], attempts: [] });
    return json({});
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  FixtureEventSource.current.send({ kind: "hello", resumed: false, cursor: "fixture:0" });
  await vi.waitFor(() => expect(state.hydrated).toBe(true));
  flushSync(() => dispatch({ type: "select", id: "bot" }));
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const pepper = () => state.bots.find((candidate) => candidate.id === "bot")!;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("a new conversation opens blank and is made by its first send", () => {
  it("opens a blank chat for the bot and makes nothing", async () => {
    openBlank();
    await settle();

    expect(creates).toEqual([]);
    expect(pepper().tasks?.map((task) => task.threadId)).toEqual(["a"]);
    expect(state.selectedId).toBe("bot");
    const shown = newChatBot(pepper(), state.newChat);
    expect(shown.threadId).toBe(DRAFT);
    expect(shown.messages).toEqual([]);
  });

  it("is the person's own on a team from the moment it is made", async () => {
    setTeamChats({ teamId: "acme", member: false, opened: ["a"] });
    openBlank();
    send("Plan my week");
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect([ownChatStarted("made"), ownChatStarted("x")]).toEqual([true, false]);
    setTeamChats(null);
  });

  it("makes exactly one conversation on the first send and sends the message into it", async () => {
    openBlank();
    send("Plan my week");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(creates).toHaveLength(1);
    expect(sends[0]).toMatchObject({ threadId: "made", text: "Plan my week" });
    expect(pepper().threadId).toBe("made");
    expect(pepper().tasks?.map((task) => task.threadId)).toEqual(["a", "made"]);
    expect(state.newChat).toBeNull();
    expect(newChatBot(pepper(), state.newChat).threadId).toBe("made");
  });

  it("sends a message aimed at the bot's open conversation into the blank chat that covers it", async () => {
    openBlank();
    flushSync(() => dispatch({ type: "send", botId: "bot", text: "No thread named", sendId: "unnamed" }));
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(creates).toHaveLength(1);
    expect(sends[0]).toMatchObject({ threadId: "made", text: "No thread named" });
  });

  it("leaves a message written in the side panel in that panel's conversation", async () => {
    openBlank();
    flushSync(() => dispatch({ type: "send", botId: "bot", threadId: "a", text: "From the side", sendId: "side", inPanel: true }));
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(creates).toHaveLength(0);
    expect(sends[0]).toMatchObject({ threadId: "a", text: "From the side" });
    expect(state.newChat?.botId).toBe("bot");
  });

  it("stays open when a conversation switch started before it answers afterwards", async () => {
    let answer!: () => void;
    switchAnswer = new Promise((resolve) => { answer = () => resolve(json({ bot: bot("b", ["a", "b"]) })); });
    flushSync(() => dispatch({ type: "switchTask", botId: "bot", threadId: "b" }));
    openBlank();
    answer();
    await settle();

    expect(state.newChat?.botId).toBe("bot");
    expect(newChatBot(pepper(), state.newChat).threadId).toBe(DRAFT);
  });

  it("makes one conversation for sends that arrive while it is being made", async () => {
    let answer!: () => void;
    createAnswer = new Promise((resolve) => { answer = () => resolve(json({ bot: { ...bot("made", ["a", "made"]), messages: [] } }, 201)); });
    openBlank();
    send("one");
    send("two");
    await settle();
    answer();
    await vi.waitFor(() => expect(sends).toHaveLength(2));

    expect(creates).toHaveLength(1);
    expect(sends.map((body) => [body.threadId, body.text])).toEqual([["made", "one"], ["made", "two"]]);
  });

  it("leaves nothing behind when the person goes elsewhere without sending", async () => {
    openBlank();
    flushSync(() => dispatch({ type: "select", id: "other" }));
    flushSync(() => dispatch({ type: "select", id: "bot" }));
    await settle();

    expect(creates).toEqual([]);
    expect(state.newChat).toBeNull();
    expect(pepper().threadId).toBe("a");
    expect(pepper().tasks?.map((task) => task.threadId)).toEqual(["a"]);
    expect(newChatBot(pepper(), state.newChat).messages.map((message) => message.id)).toEqual(["said-in-a"]);
  });

  it.each<[string, Action]>([
    ["opens another conversation", { type: "switchTask", botId: "bot", threadId: "a" }],
    ["opens Routines", { type: "showRoutines" }],
    ["opens Files", { type: "showFiles" }],
  ])("closes the blank chat when the person %s", async (_, leave) => {
    openBlank();
    flushSync(() => dispatch(leave));
    await settle();

    expect(state.newChat).toBeNull();
    expect(creates).toEqual([]);
  });

  it("reuses the open blank chat for the same bot instead of opening another", () => {
    openBlank();
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: { instanceId: "fake", model: "picked" } }));
    const first = state.newChat;
    openBlank();

    expect(state.newChat).toBe(first);
    expect(state.newChat?.held).toHaveLength(1);
    expect(creates).toEqual([]);
  });

  it("keeps a model picked in the blank chat for the conversation the first send makes", async () => {
    openBlank();
    const picked = { instanceId: "fake", model: "picked" };
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: picked }));
    await settle();

    expect(taskPatches).toEqual([]);
    expect(pepper().modelSelection.model).toBe("fixture");
    expect(newChatBot(pepper(), state.newChat).modelSelection).toEqual(picked);

    send("Go");
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect(creates[0]).toMatchObject({ replacementModelSelection: picked });
    expect(pepper().tasks?.find((task) => task.threadId === "made")?.modelSelection).toEqual(picked);
    await vi.waitFor(() => expect(taskPatches).toEqual(["/api/bots/bot/tasks/made"]));
  });

  it("keeps the conversation the person moved to while the first send was making one, and still sends into the new one", async () => {
    let answer!: () => void;
    createAnswer = new Promise((resolve) => { answer = () => resolve(json({ bot: { ...bot("made", ["a", "made"]), messages: [] } }, 201)); });
    openBlank();
    send("First");
    await settle();
    flushSync(() => dispatch({ type: "switchTask", botId: "bot", threadId: "a" }));
    await vi.waitFor(() => expect(pepper().switchingTo).toBeUndefined());
    answer();
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(pepper().threadId).toBe("a");
    expect(sends[0]).toMatchObject({ threadId: "made", text: "First" });
  });

  it("applies a model picked while the first send is making the conversation", async () => {
    let answer!: () => void;
    createAnswer = new Promise((resolve) => { answer = () => resolve(json({ bot: { ...bot("made", ["a", "made"]), messages: [] } }, 201)); });
    const picked = { instanceId: "fake", model: "late" };
    openBlank();
    send("First");
    await settle();
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: picked }));
    answer();
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(pepper().tasks?.find((task) => task.threadId === "made")?.modelSelection).toEqual(picked);
  });

  it("applies a confirmed switch before an explicit approval and a later effort pick", async () => {
    const first = { instanceId: "codex", model: "gpt-5.6", effort: "high" } as const;
    const final = { ...first, effort: "low" } as const;
    openBlank();
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: first, resetApprovalToAsk: true }));
    flushSync(() => dispatch({ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode: "auto" } }));
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: final }));
    send("Use Codex");
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect(taskPatchBodies).toEqual([{ modelSelection: first, resetApprovalToAsk: true }, { approvalMode: "auto" }, { modelSelection: final }]);
  });

  it("keeps a confirmed Ask reset when a later effort pick supersedes the held model action", async () => {
    const codex = { instanceId: "codex", model: "gpt-5.6", effort: "high" } as const;
    const final = { ...codex, effort: "low" } as const;
    openBlank();
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: codex, resetApprovalToAsk: true }));
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: final }));
    send("Use Codex");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(taskPatchBodies).toContainEqual({ modelSelection: final, resetApprovalToAsk: true });
    expect(pepper().tasks?.find((task) => task.threadId === "made")?.modelSelection).toEqual(final);
  });

  it("does not carry a confirmed Ask reset across a later switch to a different model", async () => {
    const confirmed = { instanceId: "codex", model: "gpt-5.6", effort: "high" } as const;
    const final = { instanceId: "claude", model: "claude-sonnet-5" };
    openBlank();
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: confirmed, resetApprovalToAsk: true }));
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: final }));
    send("Use Claude");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(taskPatchBodies).toContainEqual({ modelSelection: final });
  });

  it("applies a model picked during creation even when the person left before it was made", async () => {
    let answer!: () => void;
    createAnswer = new Promise((resolve) => { answer = () => resolve(json({ bot: { ...bot("made", ["a", "made"]), messages: [] } }, 201)); });
    openBlank();
    send("First");
    await settle();
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: { instanceId: "fake", model: "late" } }));
    flushSync(() => dispatch({ type: "select", id: "other" }));
    answer();
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    await vi.waitFor(() => expect(taskPatches).toEqual(["/api/bots/bot/tasks/made"]));
  });

  it("makes a separate conversation for a blank chat opened again while the last one's was still being made", async () => {
    let answer!: () => void;
    createAnswer = new Promise((resolve) => { answer = () => resolve(json({ bot: { ...bot("made", ["a", "made"]), messages: [] } }, 201)); });
    openBlank("folder-1");
    send("In folder one");
    await settle();
    flushSync(() => dispatch({ type: "select", id: "other" }));
    createAnswer = null;
    openBlank("folder-2");
    send("In folder two");
    await vi.waitFor(() => expect(creates).toHaveLength(2));
    answer();
    await vi.waitFor(() => expect(sends).toHaveLength(2));

    expect(creates).toEqual([{ projectId: "folder-1", sendId: expect.any(String), requireSavedModel: true }, { projectId: "folder-2", sendId: expect.any(String), requireSavedModel: true }]);
    expect(creates[0]!.sendId).not.toBe(creates[1]!.sendId);
  });

  it("makes the conversation in the folder the blank chat was opened from", async () => {
    openBlank("folder-1");
    send("Hi");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(creates).toEqual([{ projectId: "folder-1", sendId: expect.any(String), requireSavedModel: true }]);
  });

  it("puts a failed first message back in the conversation that was created", async () => {
    rejectMessage = true;
    const failed = vi.fn();
    openBlank();
    send("Hi", { onError: () => {
      failed();
      recoverFailedComposerSend({
        draftId: `bot:bot:${DRAFT}`, revision: 0, attachments: [], sendId: "send-Hi", text: "Hi", requestText: "Hi", threadId: DRAFT,
      });
    } });
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());

    expect(sends).toEqual([expect.objectContaining({ threadId: "made", text: "Hi" })]);
    expect(getDraft(localStorage, "bot:bot:made")).toBe("Hi");
    expect(getDraft(localStorage, `bot:bot:${DRAFT}`)).toBe("");
  });

  it("puts a first message that failed again after a retry back in the conversation the retry made", async () => {
    createAnswer = Promise.resolve(json({ error: "no room for another" }, 409));
    openBlank();
    send("Hi", { onError: () => {
      recoverFailedComposerSend({
        draftId: `bot:bot:${DRAFT}`, revision: 0, attachments: [], sendId: "send-Hi", text: "Hi", requestText: "Hi", threadId: DRAFT,
      });
    } });
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());

    createAnswer = Promise.resolve(json({ bot: bot("remade", ["a", "remade"]) }, 201));
    rejectMessage = true;
    flushSync(() => dispatch({ type: "retryNewChat", botId: "bot" }));
    await vi.waitFor(() => expect(getDraft(localStorage, "bot:bot:remade")).toBe("Hi"));
    expect(getDraft(localStorage, `bot:bot:${DRAFT}`)).toBe("");
  });

  it("keeps a first message that could not make its conversation on screen, says so, and sends it again on retry", async () => {
    createAnswer = Promise.resolve(json({ error: "no room for another" }, 409));
    const failed = vi.fn();
    openBlank();
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: { instanceId: "fake", model: "stale" } }));
    send("Hi", { onError: failed });
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());

    expect(failed).not.toHaveBeenCalled();
    expect(sends).toEqual([]);
    expect(pepper().threadId).toBe("a");
    const shown = newChatBot(pepper(), state.newChat);
    expect(shown.messages.map((message) => [message.text, message.id])).toEqual([["Hi", "optimistic-unsent-send-Hi"]]);

    createAnswer = Promise.resolve(json({ bot: bot("made", ["a", "made"]), replacementApplied: true }, 201));
    const replacement = { instanceId: "fake", model: "available" };
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: replacement }));
    flushSync(() => dispatch({ type: "retryNewChat", botId: "bot" }));
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect(sends[0]).toMatchObject({ threadId: "made", text: "Hi", sendId: "send-Hi" });
    expect(creates.map((body) => body.sendId)).toEqual([creates[0]!.sendId, creates[0]!.sendId]);
    expect(creates[1]).toMatchObject({ replacementModelSelection: replacement });
    expect(taskPatches).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("does not replay a replacement already applied when the create response is lost", async () => {
    createAnswer = Promise.reject(new TypeError("connection lost"));
    openBlank();
    const replacement = { instanceId: "fake", model: "accepted" };
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: replacement }));
    send("Recover creation");
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());

    createAnswer = Promise.resolve(json({ bot: bot("made", ["a", "made"]), replacementApplied: true }));
    flushSync(() => dispatch({ type: "retryNewChat", botId: "bot" }));
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(creates).toHaveLength(2);
    expect(creates[1]).toMatchObject({ sendId: creates[0]!.sendId, replacementModelSelection: replacement });
    expect(taskPatches).toEqual([]);
  });

  describe("a replacement the server applied at creation", () => {
    const high = { instanceId: "claude", model: "opus", effort: "high" } as const;
    const low = { ...high, effort: "low" } as const;
    const pick = (selection: typeof high | typeof low | { instanceId: string; model: string }, resetApprovalToAsk?: true) =>
      flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection, ...(resetApprovalToAsk ? { resetApprovalToAsk } : {}) }));
    const patch = (fields: Extract<Action, { type: "updateTask" }>["patch"]) =>
      flushSync(() => dispatch({ type: "updateTask", botId: "bot", threadId: DRAFT, patch: fields }));
    const applied = () => json({ bot: { ...bot("made", ["a", "made"]), approvalMode: "ask" }, task: { threadId: "made", approvalMode: "ask" }, replacementApplied: true }, 201);

    it("stays the conversation's model when an approval pick separates it from an earlier model", async () => {
      createAnswer = Promise.resolve(applied());
      openBlank();
      pick(high);
      patch({ approvalMode: "edits" });
      pick(low);
      send("Go");
      await vi.waitFor(() => expect(sends).toHaveLength(1));

      expect(creates[0]).toMatchObject({ replacementModelSelection: low });
      expect(taskPatchBodies).toEqual([{ approvalMode: "edits" }]);
    });

    it("drops an approval pick that a later confirmed Ask reset replaced, and keeps the other settings", async () => {
      createAnswer = Promise.resolve(applied());
      openBlank();
      pick(high);
      patch({ approvalMode: "edits", surface: "browser" });
      pick({ instanceId: "codex", model: "gpt-5.6" }, true);
      send("Go");
      await vi.waitFor(() => expect(sends).toHaveLength(1));

      expect(taskPatchBodies).toEqual([{ surface: "browser" }]);
    });

    it("keeps an approval picked after the confirmed Ask reset", async () => {
      createAnswer = Promise.resolve(applied());
      openBlank();
      pick(high, true);
      patch({ approvalMode: "auto" });
      pick(low);
      send("Go");
      await vi.waitFor(() => expect(sends).toHaveLength(1));

      expect(taskPatchBodies).toEqual([{ approvalMode: "auto" }]);
    });

    it("gives way to choices made while the conversation was being made", async () => {
      let answer!: () => void;
      createAnswer = new Promise((resolve) => { answer = () => resolve(applied()); });
      openBlank();
      pick(high);
      send("Go");
      await vi.waitFor(() => expect(creates).toHaveLength(1));
      patch({ approvalMode: "edits" });
      pick(low);
      answer();
      await vi.waitFor(() => expect(sends).toHaveLength(1));

      expect(taskPatchBodies).toEqual([{ approvalMode: "edits" }, { modelSelection: low }]);
    });

    it("is replaced when another model was picked before a retry the server did not acknowledge", async () => {
      createAnswer = Promise.reject(new TypeError("connection lost"));
      openBlank();
      pick(high);
      send("Go");
      await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());
      pick(low);
      createAnswer = Promise.resolve(json({ bot: bot("made", ["a", "made"]), task: { threadId: "made" } }));
      flushSync(() => dispatch({ type: "retryNewChat", botId: "bot" }));
      await vi.waitFor(() => expect(sends).toHaveLength(1));

      expect(taskPatchBodies).toEqual([{ modelSelection: low }]);
    });
  });

  it.each([true, undefined])("uses the conversation it made when another became the bot's active one before the retry (acknowledged: %s)", async (replacementApplied) => {
    createAnswer = Promise.reject(new TypeError("connection lost"));
    openBlank();
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: { instanceId: "fake", model: "picked" } }));
    flushSync(() => dispatch({ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode: "edits" } }));
    send("For the new conversation");
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());

    createAnswer = Promise.resolve(json({ bot: bot("b", ["a", "b", "made"]), task: { threadId: "made" }, replacementApplied }));
    flushSync(() => dispatch({ type: "retryNewChat", botId: "bot" }));
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(sends[0]).toMatchObject({ threadId: "made" });
    expect(new Set(taskPatches)).toEqual(new Set(["/api/bots/bot/tasks/made"]));
    await vi.waitFor(() => expect(pepper().threadId).toBe("made"));
    expect(state.newChat).toBeNull();
  });

  it("gives the first message back when the bot limit refuses its conversation, as before", async () => {
    createAnswer = Promise.resolve(json({ error: "no room", code: BOT_LIMIT_CODE }, 409));
    const failed = vi.fn();
    openBlank();
    send("Hi", { onError: failed });
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(state.newChat?.pending).toBeUndefined();
  });

  it("gives a first message that could not be sent back to the composer when the person leaves it", async () => {
    createAnswer = Promise.resolve(json({ error: "no room for another" }, 409));
    const failed = vi.fn();
    openBlank();
    send("Hi", { onError: failed });
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());
    expect(failed).not.toHaveBeenCalled();
    flushSync(() => dispatch({ type: "select", id: "other" }));
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(failed).toHaveBeenCalledWith(true);
  });

  it("opens again as it was left, in its folder and with its choices, for a first message still to be sent", async () => {
    createAnswer = Promise.resolve(json({ error: "no room for another" }, 409));
    const draftId = `bot:bot:${DRAFT}`, unsent = { sendId: "send-Hi", text: "Hi", requestText: "Hi", threadId: DRAFT };
    openBlank("trips");
    flushSync(() => dispatch({ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode: "ask" } }));
    holdUnsentSend(draftId, unsent);
    send("Hi", { onError: () => rememberFailedComposerSend(draftId, unsent) });
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());
    flushSync(() => dispatch({ type: "select", id: "other" }));
    await settle();

    expect(reopenUnsentNewChat(dispatch, other)).toBe(false);
    flushSync(() => { expect(reopenUnsentNewChat(dispatch, { ...pepper(), projects: [{ id: "trips", name: "Trips" }] })).toBe(true); });
    expect(state.newChat).toMatchObject({ botId: "bot", projectId: "trips" });
    expect(newChatBot(pepper(), state.newChat).approvalMode).toBe("ask");
    flushSync(() => { reopenUnsentNewChat(dispatch, pepper()); });
    expect(state.newChat?.projectId, "a folder deleted since").toBeUndefined();
    confirmSend("send-Hi");
  });

  describe("while a first message for another folder still waits", () => {
    const folders = [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }], draftId = `bot:bot:${DRAFT}`;
    const waits = (text: string) => ({ sendId: `send-${text}`, text, requestText: text, threadId: DRAFT });
    const left = () => failedComposerSends(draftId);
    /** Sends as the message box does: kept until it is confirmed, and put beside the box when the person has left. */
    const type = (text: string) => { holdUnsentSend(draftId, waits(text)); send(text, { onError: () => rememberFailedComposerSend(draftId, waits(text)) }); };
    /** What Retry on the waiting message's row does. */
    const retry = (text: string) => { const { newChat } = left().find((row) => row.text === text)!; confirmSend(`send-${text}`); send(text, { newChat }); };
    const pick = (approvalMode: "ask" | "full") => flushSync(() => dispatch({ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode } }));
    const leave = async () => { flushSync(() => dispatch({ type: "select", id: "other" })); await settle(); };
    const waitIn = async (projectId: string | undefined, text: string, approvalMode?: "ask" | "full") => {
      createAnswer = Promise.reject(new TypeError("connection lost"));
      openBlank(projectId);
      if (approvalMode) pick(approvalMode);
      type(text);
      await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());
      createAnswer = null;
    };

    beforeEach(() => flushSync(() => dispatch({ type: "botPatched", bot: { ...pepper(), projects: folders } })));
    afterEach(() => { for (const { sendId } of left()) confirmSend(sendId); });

    it.each([["another folder", "beta"], ["no folder", undefined]])("makes a conversation of its own in %s, and the waiting one keeps its message and its key", async (_name, folder) => {
      await waitIn("alpha", "For Alpha");
      await leave();
      expect(left()).toHaveLength(1);
      openBlank(folder);
      send("For here");
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(creates.map((made) => made.projectId)).toEqual(["alpha", folder]);
      expect(creates[1]!.sendId).not.toBe(creates[0]!.sendId);
      expect(left().map((row) => row.text), "nothing carries it into the other conversation").toEqual(["For Alpha"]);

      openBlank("alpha");
      retry("For Alpha");
      await vi.waitFor(() => expect(sends).toHaveLength(2));
      expect(creates[2]).toEqual(creates[0]);
    });

    it("sends the waiting message to its own folder, with its own choices, when Retry is pressed in another folder's blank chat", async () => {
      await waitIn("alpha", "For Alpha", "ask");
      openBlank("beta");
      await settle();
      pick("full");
      retry("For Alpha");
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(creates).toHaveLength(2);
      expect(creates[1]).toEqual(creates[0]);
      await vi.waitFor(() => expect(taskPatchBodies).toEqual([{ approvalMode: "ask" }]));
    });

    it("does the same when the browser stores nothing", async () => {
      vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("full"); }, removeItem: () => {}, clear: () => {} });
      await waitIn("alpha", "For Alpha");
      openBlank("beta");
      await settle();
      retry("For Alpha");
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(creates.map((made) => made.projectId)).toEqual(["alpha", "alpha"]);
      expect(creates[1]!.sendId).toBe(creates[0]!.sendId);
    });

    it("opens the waiting chat again in the same folder, with its key and its choices", async () => {
      await waitIn("alpha", "For Alpha", "ask");
      await leave();
      openBlank("alpha");
      expect(newChatBot(pepper(), state.newChat).approvalMode).toBe("ask");
      send("Also for Alpha");
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(creates[1]).toEqual(creates[0]);
      expect(taskPatchBodies).toEqual([{ approvalMode: "ask" }]);
    });

    it("finds each folder's own waiting chat when several wait", async () => {
      await waitIn("alpha", "For Alpha");
      await waitIn("beta", "For Beta");
      openBlank();
      await settle();
      expect(left()).toHaveLength(2);
      retry("For Beta");
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(creates[2]).toEqual(creates[1]);
      openBlank("alpha");
      retry("For Alpha");
      await vi.waitFor(() => expect(sends).toHaveLength(2));
      expect(creates[3]).toEqual(creates[0]);
    });

    it("counts a waiting chat whose folder was deleted as one in no folder", async () => {
      await waitIn("alpha", "For Alpha");
      openBlank("beta");
      await settle();
      flushSync(() => dispatch({ type: "botPatched", bot: { ...pepper(), projects: [folders[1]!] } }));
      retry("For Alpha");
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(creates[1]).toEqual({ sendId: creates[0]!.sendId, requireSavedModel: true });
    });
  });

  it("opens the conversation another tab delivered the failed first message into", async () => {
    createAnswer = Promise.reject(new TypeError("connection lost"));
    openBlank();
    send("Hi");
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());
    createAnswer = null;
    FixtureEventSource.current.send({ kind: "message", threadId: "made", message: { ...line("their-copy"), sendId: "send-Hi" } });
    await vi.waitFor(() => expect(pepper().threadId).toBe("made"));
    expect(state.newChat).toBeNull();
    expect(new Set(creates.map((made) => made.sendId)).size).toBe(1);
  });

  it("shows the first message at once, before its conversation is made", async () => {
    let answer!: () => void;
    createAnswer = new Promise((resolve) => { answer = () => resolve(json({ bot: { ...bot("made", ["a", "made"]), messages: [] } }, 201)); });
    openBlank();
    send("Right away");
    const shown = newChatBot(pepper(), state.newChat);
    expect(shown.threadId).toBe(DRAFT);
    expect(shown.messages.map((message) => [message.text, message.id])).toEqual([["Right away", "optimistic-send-Right away"]]);
    answer();
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect(pepper().messages.filter((message) => message.sendId === "send-Right away")).toHaveLength(1);
  });

  it("makes the conversation for a Live call started in the blank chat and answers with it", async () => {
    const made = vi.fn();
    openBlank();
    flushSync(() => dispatch({ type: "makeNewChat", botId: "bot", threadId: DRAFT, onMade: made }));
    await vi.waitFor(() => expect(made).toHaveBeenCalledExactlyOnceWith("made"));

    expect(creates).toHaveLength(1);
    expect(sends).toEqual([]);
    expect(pepper().threadId).toBe("made");
    expect(state.newChat).toBeNull();
  });

  it("answers a Live call only after the settings picked in the blank chat are saved", async () => {
    let saved!: (response: Response) => void;
    patchAnswer = new Promise((resolve) => { saved = resolve; });
    const made = vi.fn();
    openBlank();
    flushSync(() => dispatch({ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode: "ask" } }));
    flushSync(() => dispatch({ type: "makeNewChat", botId: "bot", threadId: DRAFT, onMade: made }));
    await vi.waitFor(() => expect(taskPatches).toEqual(["/api/bots/bot/tasks/made"]));
    await settle();
    expect(made).not.toHaveBeenCalled();

    saved(json({ bot: bot("made", ["a", "made"]) }));
    await vi.waitFor(() => expect(made).toHaveBeenCalledExactlyOnceWith("made"));
  });

  it("never answers a Live call when the settings picked in the blank chat cannot be saved", async () => {
    patchAnswer = Promise.resolve(json({ error: "not saved" }, 500));
    const made = vi.fn();
    const failed = vi.fn();
    openBlank();
    flushSync(() => dispatch({ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode: "ask" } }));
    flushSync(() => dispatch({ type: "makeNewChat", botId: "bot", threadId: DRAFT, onMade: made, onError: failed }));
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
    await settle();
    expect(taskPatches).toEqual(["/api/bots/bot/tasks/made"]);
    expect(made).not.toHaveBeenCalled();
  });

  it("tells a Live call from a blank chat that is no longer open that no conversation is coming", () => {
    const made = vi.fn();
    const failed = vi.fn();
    flushSync(() => dispatch({ type: "makeNewChat", botId: "bot", threadId: DRAFT, onMade: made, onError: failed }));
    expect(failed).toHaveBeenCalledOnce();
    expect(made).not.toHaveBeenCalled();
    expect(creates).toEqual([]);
  });

  it("makes one conversation for a Live call and a send that start together", async () => {
    const made = vi.fn();
    openBlank();
    flushSync(() => dispatch({ type: "makeNewChat", botId: "bot", threadId: DRAFT, onMade: made }));
    send("Hello");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(creates).toHaveLength(1);
    expect(made).toHaveBeenCalledExactlyOnceWith("made");
    expect(sends[0]).toMatchObject({ threadId: "made", text: "Hello" });
  });
});

describe("a blank chat made ahead while the person types", () => {
  it("makes the conversation ahead once, then sends into it with the same key", async () => {
    openBlank("folder-1");
    flushSync(() => dispatch({ type: "prepareNewChat", botId: "bot" }));
    flushSync(() => dispatch({ type: "prepareNewChat", botId: "bot" }));
    send("Typed it");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(creates).toEqual([
      { projectId: "folder-1", sendId: expect.any(String), select: false, prepare: true, requireSavedModel: true },
      { projectId: "folder-1", sendId: creates[0]!.sendId, requireSavedModel: true },
    ]);
    expect(discards).toEqual([]);
  });

  it("removes the conversation made ahead when the person leaves without sending", async () => {
    openBlank();
    flushSync(() => dispatch({ type: "prepareNewChat", botId: "bot" }));
    await settle();
    flushSync(() => dispatch({ type: "select", id: "other" }));
    await vi.waitFor(() => expect(discards).toEqual(["early"]));
  });

  it("removes the prepared conversation when the person leaves after landing was refused", async () => {
    openBlank();
    flushSync(() => dispatch({ type: "prepareNewChat", botId: "bot" }));
    createAnswer = Promise.resolve(json({ error: "Saved variant is no longer offered" }, 400));
    send("Typed it");
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBeTruthy());
    flushSync(() => dispatch({ type: "select", id: "other" }));
    await vi.waitFor(() => expect(discards).toEqual(["early"]));
    expect(sends).toEqual([]);
  });

  it("requires the saved model ahead, at the send and at the retry, which carries the replacement", async () => {
    const refusal = () => Promise.resolve(json({ error: "Saved variant is no longer offered" }, 400));
    prepareAnswer = refusal();
    createAnswer = refusal();
    openBlank();
    flushSync(() => dispatch({ type: "prepareNewChat", botId: "bot" }));
    send("Typed it");
    await vi.waitFor(() => expect(state.newChat?.pending?.failed).toBe("Saved variant is no longer offered"));
    expect(sends).toEqual([]);

    const replacement = { instanceId: "fake", model: "available" };
    createAnswer = Promise.resolve(json({ bot: bot("made", ["a", "made"]), task: { threadId: "made" }, replacementApplied: true }, 201));
    flushSync(() => dispatch({ type: "setModel", botId: "bot", threadId: DRAFT, selection: replacement }));
    flushSync(() => dispatch({ type: "retryNewChat", botId: "bot" }));
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    const { sendId } = creates[0]!;
    expect(creates).toEqual([
      { sendId, select: false, prepare: true, requireSavedModel: true },
      { sendId, requireSavedModel: true },
      { sendId, requireSavedModel: true, replacementModelSelection: replacement },
    ]);
    expect(sends[0]).toMatchObject({ threadId: "made", text: "Typed it" });
    expect(discards).toEqual([]);
  });

  it("never sends into the conversation made ahead when the blank chat moves to a folder before the send", async () => {
    openBlank();
    flushSync(() => dispatch({ type: "prepareNewChat", botId: "bot" }));
    await settle();
    const before = state.newChat!.session;
    openBlank("folder-1");
    expect(state.newChat).toMatchObject({ botId: "bot", projectId: "folder-1" });
    expect(state.newChat!.session).not.toBe(before);
    await vi.waitFor(() => expect(discards).toEqual(["early"]));
    send("In the folder");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(creates).toEqual([
      { sendId: expect.any(String), select: false, prepare: true, requireSavedModel: true },
      { projectId: "folder-1", sendId: expect.any(String), requireSavedModel: true },
    ]);
    expect(creates[1]!.sendId).not.toBe(creates[0]!.sendId);
  });

  it("keeps the conversation made ahead when the same blank chat is opened again in the same folder", async () => {
    openBlank("folder-1");
    flushSync(() => dispatch({ type: "prepareNewChat", botId: "bot" }));
    await settle();
    openBlank("folder-1");
    send("Still here");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    expect(discards).toEqual([]);
    expect(creates[1]).toEqual({ projectId: "folder-1", sendId: creates[0]!.sendId, requireSavedModel: true });
  });

  it("makes nothing ahead for a bot whose blank chat is not open", async () => {
    flushSync(() => dispatch({ type: "prepareNewChat", botId: "bot" }));
    await settle();
    expect(creates).toEqual([]);
  });
});

describe("a blank chat's model", () => {
  const blank = { session: 1, botId: "bot", held: [] };
  const opus = { instanceId: "fake", model: "opus" };

  it("is the model new threads start on: the bot's last thread pick, else the bot's own", () => {
    expect(newChatBot(bot("a", ["a"]), blank).modelSelection).toEqual({ instanceId: "fake", model: "fixture" });
    expect(newChatBot({ ...bot("a", ["a"]), newThreadModel: opus }, blank).modelSelection).toEqual(opus);
  });

  it("is the pick made in the blank chat once there is one", () => {
    const haiku = { instanceId: "fake", model: "haiku" };
    const held = [{ type: "setModel" as const, botId: "bot", threadId: DRAFT, selection: haiku }];
    expect(newChatBot({ ...bot("a", ["a"]), newThreadModel: opus }, { ...blank, held }).modelSelection).toEqual(haiku);
  });
});
