// @vitest-environment happy-dom
// First messages whose conversation could not be made, against a server that keeps one conversation per key and notes the
// approval level each message runs at.
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalMode } from "../../shared/approval-mode";
import type { UnsentNewChat } from "@/lib/drafts";
import type { Action, AppState, Bot } from "./store";

class FixtureEventSource {
  static current: FixtureEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() { FixtureEventSource.current = this; }
  close() {}
  send(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

const DRAFT = "new-chat-bot", draftId = `bot:bot:${DRAFT}`;
const OPUS = { instanceId: "fake", model: "opus" };
type Thread = { threadId: string; key: string; projectId?: string; approvalMode: ApprovalMode; model: string };
const row = (id: string) => ({ id, name: id, title: "", description: "", notifications: false, unread: false, color: "green", modelSelection: { instanceId: "fake", model: "sonnet" }, messages: [], activeLeafId: null });
const bot = (active = "old") => ({
  ...row("bot"), threadId: active, approvalMode: level, projects: folders,
  tasks: [{ threadId: "old", title: "", createdAt: 1, approvalMode: level }, ...threads.map(({ threadId, projectId, approvalMode }) => ({ threadId, projectId, approvalMode, title: "", createdAt: 2 }))],
}) as unknown as Bot;

let level: ApprovalMode;
let folders: Array<{ id: string; name: string }>;
let threads: Thread[];
let ran: Array<{ text: string; folder: string | undefined; level: ApprovalMode; model: string }>;
let patches: object[];
/** What becomes of each creation: made, made with its answer lost, or never made. */
let creation: "made" | "unheard" | "refused";
let patchesRefused: boolean;
let held: Array<() => void> | null;
let state!: AppState;
let dispatch!: Dispatch<Action>;
let page: { root: Root; host: HTMLElement } | null = null;
let drafts!: typeof import("@/lib/drafts");

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
async function serve(path: string, init?: RequestInit): Promise<Response> {
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (path === "/api/bots/bot/tasks") {
    const outcome = creation;
    if (held) await new Promise<void>((go) => held!.push(go));
    if (outcome === "refused") return json({ error: "no room for another" }, 500);
    let made = threads.find((thread) => thread.key === body.sendId);
    if (!made) threads.push(made = { threadId: `made-${threads.length + 1}`, key: body.sendId, projectId: body.projectId, approvalMode: level, model: "sonnet" });
    if (outcome === "unheard") throw new TypeError("connection lost");
    const { threadId, projectId, approvalMode } = made;
    return json({ bot: bot(threadId), task: { threadId, projectId, approvalMode, title: "", createdAt: 2 } }, 201);
  }
  const thread = threads.find(({ threadId }) => threadId === (body?.threadId ?? path.split("/").at(-1)));
  if (path === "/api/bots/bot/messages") {
    ran.push({ text: body.text, folder: thread?.projectId, level: thread!.approvalMode, model: thread!.model });
    return json({ threadId: body.threadId, message: { id: body.sendId, sendId: body.sendId, at: 3, role: "user", kind: "text", text: body.text, parentId: null } });
  }
  if (init?.method === "PATCH" && thread) {
    patches.push(body);
    if (patchesRefused) return json({ error: "not saved" }, 500);
    if (body.approvalMode) thread.approvalMode = body.approvalMode;
    if (body.modelSelection) thread.model = body.modelSelection.model;
    return json({ bot: bot(state.bots[0]!.threadId) });
  }
  if (path.startsWith("/api/bots?")) return json({ bots: [bot(), { ...row("other"), threadId: "x", tasks: [{ threadId: "x", title: "", createdAt: 1 }] }], groups: [] });
  if (path === "/api/instances") return json({ instances: [] });
  if (path.startsWith("/api/routines?since=")) return json({ routines: [], runs: [] });
  if (path === "/api/webhooks") return json({ webhooks: [], attempts: [] });
  return json({ bot: bot() });
}

async function launch() {
  page?.root.unmount();
  page?.host.remove();
  vi.resetModules();
  drafts = await import("@/lib/drafts");
  drafts.showUnsentSendsOf("ada");
  const { StoreProvider, useStore } = await import("./store");
  const Probe = () => { ({ state, dispatch } = useStore()); return null; };
  const host = document.body.appendChild(document.createElement("div"));
  page = { root: createRoot(host), host };
  flushSync(() => page!.root.render(createElement(StoreProvider, null, createElement(Probe))));
  FixtureEventSource.current.send({ kind: "hello", resumed: false, cursor: "fixture:0" });
  await vi.waitFor(() => expect(state.hydrated).toBe(true));
  flushSync(() => dispatch({ type: "select", id: "bot" }));
}
beforeEach(async () => {
  localStorage.clear();
  level = "ask";
  folders = [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }];
  threads = [];
  ran = [];
  patches = [];
  creation = "made";
  patchesRefused = false;
  held = null;
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", serve);
  await launch();
});
afterEach(() => {
  page?.root.unmount();
  page?.host.remove();
  page = null;
  vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const act = async (action: Action) => { flushSync(() => dispatch(action)); await settle(); };
const newThread = (projectId?: string) => act({ type: "newTask", botId: "bot", projectId });
const leave = () => act({ type: "select", id: "other" });
const pick = (approvalMode: ApprovalMode) => act({ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode } });
const pickModel = () => act({ type: "setModel", botId: "bot", threadId: DRAFT, selection: OPUS });
const back = async () => { const { reopenUnsentNewChat } = await import("./new-chat"); flushSync(() => { reopenUnsentNewChat(dispatch, state.bots[0]!); }); await settle(); };
const shown = async () => { const [{ newChatBot }, { approvalModeFor }] = await Promise.all([import("./new-chat"), import("../../shared/approval-mode")]); return approvalModeFor(newChatBot(state.bots[0]!, state.newChat)); };
const rows = (id = draftId) => drafts.failedComposerSends(id);
/** Sends as the message box does: kept until it is confirmed, and put beside the box when it fails. */
const write = (text: string) => {
  const waits = { sendId: `send-${text}`, text, requestText: text, threadId: DRAFT };
  drafts.holdUnsentSend(draftId, waits);
  return act({ type: "send", botId: "bot", threadId: DRAFT, text, sendId: waits.sendId, onError: () => drafts.rememberFailedComposerSend(draftId, waits) });
};
/** What Retry on a waiting message's row does. */
const retry = (text: string, id = draftId) => {
  const { id: rowId, ...failed } = rows(id).find((each) => each.text === text)!;
  drafts.forgetFailedComposerSend(id, rowId);
  drafts.holdUnsentSend(id, failed);
  return act({ type: "send", botId: "bot", threadId: failed.threadId, text, sendId: failed.sendId, newChat: failed.newChat, onError: () => drafts.rememberFailedComposerSend(id, failed) });
};
const lost = async (text: string, folder?: string, choose: () => Promise<void> = async () => {}, how: typeof creation = "unheard") => {
  creation = how;
  await newThread(folder);
  await choose();
  await write(text);
  await leave();
  creation = "made";
};
const save = (sends: Array<{ text: string; newChat: UnsentNewChat }>) => localStorage.setItem("omb-unsent-sends", JSON.stringify(sends.map(({ text, newChat }) =>
  ({ draftId, sender: "ada", sendId: `send-${text}`, text, requestText: text, threadId: DRAFT, newChat }))));
const askHeld = [{ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode: "ask" } }], fullHeld = [{ type: "updateTask", botId: "bot", threadId: DRAFT, patch: { approvalMode: "full" } }];

describe("two new threads in one place, neither made", () => {
  const twoWait = async (folder: string | undefined, first: "A" | "B") => {
    const going = held = [];
    creation = "refused";
    await newThread(folder);
    await write("A");
    await leave();
    await newThread(folder);
    await pick("full");
    await write("B");
    await leave();
    const [a, b] = going as Array<() => void>;
    for (const fail of first === "A" ? [a!, b!] : [b!, a!]) { fail(); await settle(); }
    held = null;
    creation = "made";
    expect(rows().map((each) => each.text)).toEqual(first === "A" ? ["A", "B"] : ["B", "A"]);
  };

  it.each([["alpha", "A"], ["alpha", "B"], [undefined, "A"], [undefined, "B"]] as const)("sends each to its own, at its own level (in %s, %s fails first)", async (folder, first) => {
    await twoWait(folder, first);
    await back();
    await retry(first);
    await leave();
    await back();
    await retry(first === "A" ? "B" : "A");
    expect(ran.sort((one, two) => one.text.localeCompare(two.text))).toEqual([{ text: "A", folder, level: "ask", model: "sonnet" }, { text: "B", folder, level: "full", model: "sonnet" }]);
    expect(threads).toHaveLength(2);
    expect(rows()).toEqual([]);
  });

  it("does the same after a relaunch, whichever is sent first", async () => {
    await twoWait("alpha", "A");
    await launch();
    await back();
    await retry("B");
    await leave();
    await back();
    await retry("A");
    expect(ran.map((each) => [each.text, each.level])).toEqual([["B", "full"], ["A", "ask"]]);
    expect(threads).toHaveLength(2);
  });

  it("keeps a message out of a second new thread opened while the first was still being made", async () => {
    const going: Array<() => void> = held = [];
    creation = "refused";
    await newThread("alpha");
    await write("A");
    await leave();
    await newThread("alpha");
    await pick("full");
    going[0]!();
    await settle();
    held = null;
    creation = "made";
    await retry("A");
    expect(ran).toEqual([{ text: "A", folder: "alpha", level: "ask", model: "sonnet" }]);
    expect(await shown(), "the open one keeps its own choice").toBe("full");
    await write("B");
    expect(ran.at(-1)).toMatchObject({ text: "B", level: "full" });
    expect(threads).toHaveLength(2);
  });
});

describe("choices made in a waiting new thread", () => {
  const chooseFull = async () => { await pickModel(); await pick("full"); };

  it.each([["another folder", "beta"], ["no folder", undefined]])("stay out of a new thread in %s opened from it", async (_name, folder) => {
    await lost("A", "alpha", chooseFull);
    await launch();
    await newThread("alpha");
    expect(await shown()).toBe("full");
    await newThread(folder);
    expect(await shown()).toBe("ask");
    await write("B");
    expect(ran).toEqual([{ text: "B", folder, level: "ask", model: "sonnet" }]);
    expect(patches).toEqual([]);
  });

  it("stay out of a new thread asked for with the message already written", async () => {
    await lost("A", undefined, chooseFull);
    await act({ type: "newTask", botId: "bot", left: { held: [] } });
    await write("B");
    expect(ran).toEqual([{ text: "B", folder: undefined, level: "ask", model: "sonnet" }]);
    expect(rows().map((each) => each.text)).toEqual(["A"]);
  });

  it("stay out of it on the plainer way there: the page opens on the waiting one", async () => {
    await lost("A", "alpha", chooseFull);
    await launch();
    await back();
    await newThread("beta");
    await write("B");
    expect(ran).toEqual([{ text: "B", folder: "beta", level: "ask", model: "sonnet" }]);
  });

  it("come back with it, and are used when it is sent again from anywhere", async () => {
    await lost("A", "alpha", chooseFull);
    await launch();
    await newThread("beta");
    await retry("A");
    expect(ran).toEqual([{ text: "A", folder: "alpha", level: "full", model: "opus" }]);
  });
});

describe("Retry beside another new thread", () => {
  it("leaves that one open, with its folder and level, when the server refuses again, and offers the message again", async () => {
    await lost("A", "alpha", () => pick("full"), "refused");
    await newThread("beta");
    const open = state.newChat;
    creation = "refused";
    await retry("A");
    expect(state.newChat).toBe(open);
    expect(rows().map((each) => each.text)).toEqual(["A"]);
    creation = "made";
    await write("B");
    expect(ran).toEqual([{ text: "B", folder: "beta", level: "ask", model: "sonnet" }]);
    await leave();
    await back();
    await retry("A");
    expect(ran.at(-1)).toEqual({ text: "A", folder: "alpha", level: "full", model: "sonnet" });
  });

  it("leaves that one open when the message is sent", async () => {
    await lost("A", "alpha");
    await newThread("beta");
    const open = state.newChat;
    await retry("A");
    expect(ran).toEqual([{ text: "A", folder: "alpha", level: "ask", model: "sonnet" }]);
    expect(state.newChat).toBe(open);
  });
});

describe("a message sent under Ask never runs at a looser level", () => {
  it("when the bot was set to Full access since", async () => {
    await lost("A", "alpha", undefined, "refused");
    level = "full";
    await launch();
    await newThread("alpha");
    expect(await shown()).toBe("ask");
    await newThread("beta");
    expect(await shown()).toBe("full");
    await retry("A");
    expect(ran).toEqual([{ text: "A", folder: "alpha", level: "ask", model: "sonnet" }]);
  });

  it("when Full access is picked in its own new thread before Retry, and the thread then shows Ask", async () => {
    await lost("A", "alpha");
    await back();
    await pick("full");
    held = [];
    await retry("A");
    expect(await shown()).toBe("ask");
    held[0]!();
    await vi.waitFor(() => expect(ran).toEqual([{ text: "A", folder: "alpha", level: "ask", model: "sonnet" }]));
  });

  it("when Full access is picked while it is on its way", async () => {
    held = [];
    await newThread();
    await write("A");
    await pick("full");
    held[0]!();
    await vi.waitFor(() => expect(ran).toEqual([{ text: "A", folder: undefined, level: "ask", model: "sonnet" }]));
  });

  it("when its thread was made with Full access before the bot was set to Ask", async () => {
    level = "full";
    await lost("A", "alpha", undefined);
    level = "ask";
    await launch();
    await newThread("alpha");
    expect(await shown()).toBe("ask");
    await write("B");
    expect(ran).toEqual([{ text: "B", folder: "alpha", level: "ask", model: "sonnet" }]);
  });

  it("when it waits in a thread another message of its chat made with Full access", async () => {
    creation = "refused";
    await newThread();
    await write("A");
    await leave();
    creation = "refused";
    await back();
    await pick("full");
    await write("B");
    await leave();
    creation = "made";
    await launch();
    await back();
    await retry("B");
    expect(ran).toEqual([{ text: "B", folder: undefined, level: "full", model: "sonnet" }]);
    const landed = "bot:bot:made-1";
    expect(rows(landed).map((each) => each.text)).toEqual(["A"]);
    await retry("A", landed);
    expect(ran.at(-1)).toEqual({ text: "A", folder: undefined, level: "ask", model: "sonnet" });
    expect(threads).toHaveLength(1);
  });

  it("when the other message of its chat, sent under Full access, is sent again at the same time", async () => {
    save([{ text: "A", newChat: { held: askHeld, key: "same", level: "ask" } }, { text: "B", newChat: { held: fullHeld, key: "same", level: "full" } }]);
    await launch();
    await newThread("beta");
    const going: Array<() => void> = held = [];
    await retry("B");
    await retry("A");
    for (const go of going) go();
    await vi.waitFor(() => expect(ran).toHaveLength(2));
    expect(ran.map((each) => each.level)).toEqual(["ask", "ask"]);
    expect(threads).toHaveLength(1);
  });

  it("and is not sent at all when Ask cannot be saved", async () => {
    level = "full";
    await lost("A", "alpha", () => pick("ask"));
    await newThread("beta");
    patchesRefused = true;
    await retry("A");
    await settle();
    expect(ran).toEqual([]);
    expect(rows().map((each) => each.text)).toEqual(["A"]);
  });

  it("but a stricter level picked since is kept, also when that Retry fails", async () => {
    await lost("A", "alpha", () => pick("full"));
    await back();
    await pick("ask");
    creation = "refused";
    await retry("A");
    await leave();
    creation = "made";
    await newThread("beta");
    await retry("A");
    expect(ran).toEqual([{ text: "A", folder: "alpha", level: "ask", model: "sonnet" }]);
  });
});

describe("messages an older page saved", () => {
  it("go to their own folders when two of them share one key", async () => {
    threads.push({ threadId: "made-1", key: "shared", projectId: "beta", approvalMode: "ask", model: "sonnet" });
    save([{ text: "A", newChat: { projectId: "alpha", held: [], key: "shared" } }, { text: "B", newChat: { projectId: "beta", held: fullHeld, key: "shared" } }]);
    await launch();
    await back();
    await retry("A");
    await launch();
    await back();
    await retry("B");
    expect(ran).toEqual([{ text: "A", folder: "alpha", level: "ask", model: "sonnet" }, { text: "B", folder: "beta", level: "full", model: "sonnet" }]);
    expect(new Set(threads.map((thread) => thread.key)).size).toBe(3);
  });

  it("go into one conversation when they were written in the same new thread, at the level each was saved with", async () => {
    level = "full";
    save([{ text: "A", newChat: { projectId: "alpha", held: askHeld, key: "same" } }, { text: "B", newChat: { projectId: "alpha", held: fullHeld, key: "same" } }]);
    await launch();
    await newThread("beta");
    await retry("A");
    expect(ran).toEqual([{ text: "A", folder: "alpha", level: "ask", model: "sonnet" }]);
    expect(rows("bot:bot:made-1").map((each) => each.text)).toEqual(["B"]);
  });
});
