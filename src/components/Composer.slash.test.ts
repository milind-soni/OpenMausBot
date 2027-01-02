// @vitest-environment happy-dom
// The / menu in the real composer: skills can be picked anywhere in a message, built-in commands only at its start.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { getDraft, getDraftAttachments, restoreComposerDraft } from "@/lib/drafts";
import { mentionPicksFor } from "@/lib/mention-picks";
import { newChatThreadId } from "@/state/new-chat";

const dispatch = vi.hoisted(() => vi.fn());
const announceArchiveNotice = vi.hoisted(() => vi.fn());
const scheduled = vi.hoisted(() => ({ current: undefined as unknown }));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("./bot-archive", () => ({ announceArchiveNotice }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const flushBotPatches = vi.fn(async () => null);
  return { ...original, useStore: () => ({
    flushBotPatches,
    state: { ...original.initialState, bots: [bot], instances: [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true },
    }] },
    dispatch,
    flushBotPatches: async () => null,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
// The model picker in Advanced mode's footer reads a store this file does not build.
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
const defaultMockSkills = [
  { name: "standup", description: "Writes the weekly standup note." },
  { name: "fork-release", description: "Prepares a release." },
];
const mockedSlashSkills = vi.hoisted(() => ({
  current: [
    { name: "standup", description: "Writes the weekly standup note." },
    { name: "fork-release", description: "Prepares a release." },
  ],
}));
vi.mock("@/lib/use-slash-skills", () => ({
  useSlashSkills: (botIds: readonly string[] | undefined, _threadId: string, active: boolean) =>
    active && botIds?.length ? mockedSlashSkills.current : [],
}));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./RoomMessageSchedule", () => ({ RoomMessageSchedule: (props: unknown) => { scheduled.current = props; return createElement("div", { role: "dialog", "data-schedule-fixture": true }); } }));
const sideApi = vi.hoisted(() => vi.fn());
// Only side-question calls go to the mock; the conversation commands (/compact) still reach the stubbed fetch.
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return { ...actual, api: (path: string, init?: Parameters<typeof actual.api>[1]) => path.startsWith("/api/side-question") ? sideApi(path, init) : actual.api(path, init) };
});

import { Composer } from "./Composer";
import { currentSideQuestion, resetSideQuestion } from "@/state/side-question";
import { noteSessionCommandsEvent, resetSessionCommands } from "@/state/session-commands";

const bot: Bot = {
  id: "slash-bot", threadId: "slash-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [], activeLeafId: "visible-leaf",
  modelSelection: { instanceId: ENGINE, model: "fake" },
  tasks: [{ threadId: "slash-thread", title: "A thread", createdAt: 1 }],
};
const draftId = `bot:${bot.id}:${bot.threadId}`;

describe("the / menu in the composer", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    mockedSlashSkills.current = [...defaultMockSkills];
    sideApi.mockResolvedValue({});
    dispatch.mockClear();
    announceArchiveNotice.mockClear();
    scheduled.current = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot })));
  });

  afterEach(() => {
    resetSideQuestion();
    resetSessionCommands();
    sideApi.mockReset();
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function fillOn(draft: string, text: string, caret = text.length) {
    flushSync(() => restoreComposerDraft(draft, { text, attachments: [] }));
    const input = container.querySelector("textarea")!;
    input.setSelectionRange(caret, caret);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true })));
    return input;
  }
  function fill(text: string, caret = text.length, draft = draftId) {
    return fillOn(draft, text, caret);
  }
  const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
  const labels = () => options().map((option) => option.querySelector(".truncate")?.textContent);
  const press = (input: HTMLTextAreaElement, key: string) => flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));

  it("offers the built-in commands and skills at the start of a message", () => {
    fill("/");
    expect(labels()).toEqual(["/goal", "/setup", "/swarm", "/fork", "/btw", "/refine", "/archive", "/delete", "/compact", "/context", "/fork-release", "/standup"]);
  });

  it("lists /swarm and never /burst, its earlier name, which still works when typed", () => {
    fill("/sw");
    expect(labels()).toEqual(["/swarm"]);
    fill("/burst");
    expect(labels()).toEqual([]);
  });

  it("suggests a skill from a word later in its hyphenated name", () => {
    fill("/release");
    expect(labels()).toEqual(["/fork-release"]);
    fill("/help");
    expect(labels()).toEqual([]);
  });

  it("opens the current conversation's context reading without sending a message", () => {
    const withUsage = { ...bot, tasks: [{ ...bot.tasks![0]!, usage: { turns: 1, input: 0, output: 0, costUsd: null, context: { tokens: 25_000, window: 100_000 } } }] };
    flushSync(() => root.render(createElement(Composer, { bot: withUsage })));
    const input = fill("/context");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(container.querySelector("[data-context-panel] [data-context-meter]")?.getAttribute("data-context-meter")).toBe("25");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("compacts the chosen conversation without sending a message", () => {
    const withHistory: Bot = { ...bot, messages: [{ id: "visible-leaf", role: "user", kind: "text", text: "Earlier", at: 1 }] };
    flushSync(() => root.render(createElement(Composer, { bot: withHistory })));
    const fetch = vi.fn(async () => Response.json({ ok: true }, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    const input = fill("/compact");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining(`/api/bots/${bot.id}/compact`), expect.objectContaining({ method: "POST", body: JSON.stringify({ threadId: bot.threadId }) }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("leaves a reply draft in place when inspecting context", () => {
    const earlier = { id: "visible-leaf", role: "user" as const, kind: "text" as const, text: "Earlier", at: 1 };
    const onConsumeReply = vi.fn();
    flushSync(() => root.render(createElement(Composer, { bot, replyTo: earlier, onConsumeReply })));
    const input = fill("/context");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(container.textContent).toContain("Earlier");
    expect(onConsumeReply).not.toHaveBeenCalled();
  });

  it("does not request compaction while the bot is busy", () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, busy: true } })));
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const input = fill("/compact");
    press(input, "Enter");
    expect(input.value).toBe("/compact");
    expect(fetch.mock.calls).toEqual([]);
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "Stop this bot's turn first" });
  });

  it("leaves a provider command with arguments in the message path", () => {
    const input = fill("/compact keep the design decisions");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", text: "/compact keep the design decisions" }));
  });

  it("leaves the conversation commands out of a blank New thread", () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, tasks: [] } })));
    fill("/");
    expect(labels()).toEqual(["/goal", "/setup", "/swarm", "/fork", "/btw", "/refine", "/fork-release", "/standup"]);
  });

  it("submits a complete /fork as a fork action instead of a message", () => {
    const input = fill("/fork");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "forkMessage", kind: "bot", ownerId: bot.id, threadId: bot.threadId, branchLeafId: bot.activeLeafId,
    }));
    expect(input.value).toBe("/fork");
    flushSync(() => dispatch.mock.calls[0]![0].onSuccess());
    expect(input.value).toBe("");
  });

  it("offers no /fork in a blank new chat, which has no thread to fork yet", () => {
    const blank = newChatThreadId(bot.id);
    const blankDraft = `bot:${bot.id}:${blank}`;
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, threadId: blank } })));
    fill("/", 1, blankDraft);
    expect(labels()).toEqual(["/goal", "/setup", "/swarm", "/refine", "/chat", "/fork-release", "/standup"]);
    const input = fill("/fork", 5, blankDraft);
    press(input, "Escape");
    expect(options()).toEqual([]);
    expect(input.value).toBe("/fork");
    press(input, "Enter");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("forkMessage");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", botId: bot.id, text: "/fork", threadId: blank }));
    restoreComposerDraft(blankDraft, { text: "", attachments: [] });
  });

  it("chooses the highlighted skill when it also matches a complete /fork", () => {
    const input = fill("/fork");
    press(input, "ArrowDown");
    expect(options().find((option) => option.getAttribute("aria-selected") === "true")?.textContent).toContain("/fork-release");
    press(input, "Enter");
    expect(input.value).toBe("/fork-release ");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps a failed fork command in place and retries it next to the composer", () => {
    const input = fill("/fork");
    press(input, "Enter");
    expect(dispatch.mock.calls[0]![0].onError).toBeTypeOf("function");
    flushSync(() => dispatch.mock.calls[0]![0].onError("Wait for this conversation to finish."));
    const failure = container.querySelector('[role="alert"]')!;
    expect(failure.textContent).toContain("Wait for this conversation to finish.");
    expect(input.value).toBe("/fork");
    flushSync(() => failure.querySelector("button")!.click());
    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual(["forkMessage", "forkMessage"]);
  });

  it("asks a /btw question beside the chat instead of sending it, even while the bot works", async () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, busy: true } })));
    sideApi.mockResolvedValueOnce({ sideId: "side-1", text: "A **test** copy of the site." });
    const input = fill("/btw what is staging?");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("send");
    expect(sideApi).toHaveBeenCalledWith("/api/side-question", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(sideApi.mock.calls[0]![1].body)).toEqual({ botId: bot.id, threadId: bot.threadId, text: "what is staging?" });
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
    const drawer = container.querySelector<HTMLElement>("[data-side-question]")!;
    expect(drawer.getAttribute("aria-label")).toBe("Side question");
    expect(drawer.textContent).toContain("what is staging?");
    expect(drawer.querySelector("strong")?.textContent).toBe("test");
    flushSync(() => drawer.querySelector<HTMLButtonElement>('[aria-label="Close side question"]')!.click());
    expect(container.querySelector("[data-side-question]")).toBeNull();
    expect(sideApi).toHaveBeenLastCalledWith("/api/side-question/side-1", expect.objectContaining({ method: "DELETE" }));
  });

  it("never steers or queues a /btw question into the working turn, on the alternate send key either", async () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, busy: true } })));
    sideApi.mockResolvedValueOnce({ sideId: "side-1", text: "Yes." });
    const input = fill("/btw is this safe?");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, metaKey: true, bubbles: true })));
    expect(input.value).toBe("");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("send");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("steer");
    expect(sideApi).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
  });

  it("opens an empty drawer on a bare /btw, also through /byb in the menu", () => {
    const input = fill("/byb");
    expect(labels()).toContain("/btw");
    press(input, "Enter");
    expect(input.value).toBe("");
    expect(sideApi).not.toHaveBeenCalled();
    const drawer = container.querySelector<HTMLElement>("[data-side-question]")!;
    expect(drawer.textContent).toContain("Ask something without adding it to this chat.");
    expect(document.activeElement).toBe(drawer.querySelector("textarea"));
  });

  it("asks a /btw question in a room: the lead answers, or the member it names, with no fork", async () => {
    const quill: Bot = { ...bot, id: "quill-bot", threadId: "quill-thread", name: "Quill", tasks: [] };
    const room: Group = {
      id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id, quill.id],
      defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    const roomDraft = `group:${room.id}:${room.threadId}`;
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot, quill] })));
    expect(fill("/", 1, roomDraft) && labels()).toContain("/btw");
    sideApi.mockResolvedValueOnce({ sideId: "side-1", text: "The test copy." });
    press(fill("/btw what is staging?", undefined, roomDraft), "Enter");
    expect(JSON.parse(sideApi.mock.calls[0]![1].body)).toEqual({ botId: bot.id, threadId: room.threadId, text: "what is staging?" });
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("sendGroup");
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
    let drawer = container.querySelector<HTMLElement>("[data-side-question]")!;
    expect(drawer.textContent).toContain("AtlasThe test copy.");
    expect(drawer.textContent).not.toContain("Convert to fork");

    sideApi.mockImplementation(async (_path: string, init?: { method?: string }) => init?.method === "POST" ? { sideId: "side-2", text: "Quill did." } : {});
    fill("/btw @Quill who wrote the docs?", undefined, roomDraft);
    const input = [...container.querySelectorAll("textarea")].find((field) => !field.closest("[data-side-question]"))!;
    expect(input.value).toBe("/btw @Quill who wrote the docs?");
    expect(container.querySelector("[data-side-question]")?.textContent).toContain("The test copy.");
    press(input, "Enter");
    expect(sideApi.mock.calls.slice(1).map(([path, init]) => [path, init.method])).toEqual([["/api/side-question/side-1", "DELETE"], ["/api/side-question", "POST"]]);
    expect(JSON.parse(sideApi.mock.calls.at(-1)![1].body)).toEqual({ botId: quill.id, threadId: room.threadId, text: "@Quill who wrote the docs?" });
    await vi.waitFor(() => expect(currentSideQuestion()).toMatchObject({ botId: quill.id, status: "idle" }));
    drawer = container.querySelector<HTMLElement>("[data-side-question]")!;
    expect(drawer.textContent).toContain("QuillQuill did.");
    expect(drawer.textContent).not.toContain("The test copy.");
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("holds a room /btw that names a shared name until one bot is picked", () => {
    const twin: Bot = { ...bot, id: "twin-bot", threadId: "twin-thread", tasks: [] };
    const room: Group = {
      id: "twins", threadId: "twins-thread", name: "Twins", memberIds: [bot.id, twin.id],
      defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    const roomDraft = `group:${room.id}:${room.threadId}`;
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot, twin] })));
    const input = fill(`/btw @${bot.name} summarize`, undefined, roomDraft);
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: expect.stringContaining(`Two bots here are named "${bot.name}"`) });
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("sendGroup");
    expect(sideApi).not.toHaveBeenCalled();
    expect(input.value).toBe(`/btw @${bot.name} summarize`);
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("offers no /btw in a bot-to-bot channel", () => {
    const pair: Group = {
      id: "pair", threadId: "pair-thread", name: "Pair", memberIds: [bot.id], dm: true,
      defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    const pairDraft = `group:${pair.id}:${pair.threadId}`;
    flushSync(() => root.render(createElement(Composer, { group: pair, members: [bot] })));
    fill("/", 1, pairDraft);
    expect(labels()).not.toContain("/btw");
    restoreComposerDraft(pairDraft, { text: "", attachments: [] });
  });

  it("completes /fo with Tab and forks on submission", () => {
    const input = fill("/fo");
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
    expect(input.value.trim()).toBe("/fork");
    expect(dispatch).not.toHaveBeenCalled();
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "forkMessage" }));
  });

  it("offers only skills after a space later in the message, and puts the pick in place", () => {
    const input = fill("write it up with /");
    expect(labels()).toEqual(["/fork-release", "/standup"]);
    flushSync(() => options()[1]!.click());
    expect(input.value).toBe("write it up with /standup ");
  });

  it("adds no second space when text already follows the pick", () => {
    const input = fill("use /st later", "use /st".length);
    flushSync(() => options()[0]!.click());
    expect(input.value).toBe("use /standup later");
  });

  it("offers /new once a conversation has started, and opens a blank thread", () => {
    const started: Bot = { ...bot, messages: [{ id: "visible-leaf", role: "user", kind: "text", text: "Earlier", at: 1 }] };
    flushSync(() => root.render(createElement(Composer, { bot: started })));
    fill("/");
    expect(labels()).toEqual(["/goal", "/setup", "/swarm", "/fork", "/btw", "/refine", "/new", "/archive", "/delete", "/compact", "/context", "/fork-release", "/standup"]);
    const input = fill("/new");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "newTask", botId: bot.id });
    expect(dispatch.mock.calls.some(([action]) => action.type === "send")).toBe(false);
    expect(input.value).toBe("");
  });

  it("starts that thread with the words after /new", () => {
    const started: Bot = { ...bot, messages: [{ id: "visible-leaf", role: "user", kind: "text", text: "Earlier", at: 1 }] };
    flushSync(() => root.render(createElement(Composer, { bot: started })));
    const input = fill("/new ship the notes");
    press(input, "Enter");
    expect(dispatch).toHaveBeenNthCalledWith(1, { type: "newTask", botId: bot.id, left: { held: [] } });
    expect(dispatch).toHaveBeenNthCalledWith(2, expect.objectContaining({
      type: "send", botId: bot.id, threadId: newChatThreadId(bot.id), text: "ship the notes", mode: "chat",
    }));
    expect(input.value).toBe("");
  });

  it("hides /new on a blank thread, and a bare /new leaves it", () => {
    fill("/");
    expect(labels()).not.toContain("/new");
    const input = fill("/new");
    press(input, "Enter");
    expect(dispatch).not.toHaveBeenCalled();
    expect(input.value).toBe("");
  });

  it("sends the words after /new into the blank thread already open", () => {
    const input = fill("/new ship the notes");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "send", botId: bot.id, threadId: bot.threadId, text: "ship the notes", mode: "chat",
    }));
    expect(dispatch.mock.calls.some(([action]) => action.type === "newTask")).toBe(false);
  });

  it("sends an attached file with the /new prompt, and puts both back when the send fails", () => {
    const started: Bot = { ...bot, messages: [{ id: "visible-leaf", role: "user", kind: "text", text: "Earlier", at: 1 }] };
    flushSync(() => root.render(createElement(Composer, { bot: started })));
    const input = fill("/new ship the notes");
    const file = { kind: "file" as const, id: "note", path: "/tmp/notes.txt", name: "notes.txt", size: 4 };
    flushSync(() => restoreComposerDraft(draftId, { text: "/new ship the notes", attachments: [file] }));
    press(input, "Enter");
    const sent = dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "send");
    expect(sent).toEqual(expect.objectContaining({
      threadId: newChatThreadId(bot.id),
      text: "ship the notes\n\n<attached-file path=\"/tmp/notes.txt\" name=\"notes.txt\" />",
    }));
    flushSync(() => sent.onError());
    const nextDraft = `bot:${bot.id}:${newChatThreadId(bot.id)}`;
    expect(getDraft(localStorage, nextDraft)).toBe("ship the notes");
    expect(getDraftAttachments(localStorage, nextDraft)).toEqual([file]);
    expect(input.value).toBe("");
    restoreComposerDraft(nextDraft, { text: "", attachments: [] });
  });

  it("does not carry a reply from the old conversation into the new one", () => {
    const earlier = { id: "visible-leaf", role: "user" as const, kind: "text" as const, text: "Earlier", at: 1 };
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, messages: [earlier] }, replyTo: earlier })));
    const input = fill("/new ship the notes");
    press(input, "Enter");
    const sent = dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "send");
    expect(sent).toEqual(expect.objectContaining({ threadId: newChatThreadId(bot.id), text: "ship the notes", replyToId: undefined }));
    expect(input.value).toBe("");
  });

  it("clears a bare /new in a room and does not post it", () => {
    const room: Group = {
      id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id],
      defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot] })));
    const roomDraft = `group:${room.id}:${room.threadId}`;
    const input = fill("/new", 4, roomDraft);
    press(input, "Enter");
    expect(dispatch).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    const again = fill("/new ship the notes", "/new ship the notes".length, roomDraft);
    press(again, "Enter");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "sendGroup", groupId: room.id, text: "/new ship the notes" }));
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("offers the room's shared skills in a room", () => {
    const room: Group = {
      id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id],
      defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot] })));
    const roomDraft = `group:${room.id}:${room.threadId}`;
    fill("/", 1, roomDraft);
    expect(labels()).toEqual(expect.arrayContaining(["/fork-release", "/standup"]));
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("opens /schedule with the room message, keeping its draft on cancel and clearing it only on save", () => {
    const room: Group = {
      id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id],
      defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [],
    };
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot] })));
    const roomDraft = `group:${room.id}:${room.threadId}`;
    const text = "/schedule @everyone Share today's plan";
    const input = fill(text, text.length, roomDraft);
    press(input, "Enter");
    expect(dispatch).not.toHaveBeenCalled();
    expect(input.value).toBe(text);
    expect(document.body.querySelector('[data-schedule-fixture]')?.parentElement).toBe(document.body);
    expect(container.querySelector('[data-schedule-fixture]')).toBeNull();
    const dialog = () => scheduled.current as { description: string; onClose: () => void; onSaved: () => void };
    expect(dialog().description).toBe("@everyone Share today's plan");
    flushSync(() => dialog().onClose());
    expect(document.body.querySelector('[data-schedule-fixture]')).toBeNull();
    expect(input.value).toBe(text);
    expect(getDraft(localStorage, roomDraft)).toBe(text);
    press(input, "Enter");
    flushSync(() => dialog().onSaved());
    expect(input.value).toBe("");
    expect(getDraft(localStorage, roomDraft)).toBe("");
    expect(dispatch).not.toHaveBeenCalled();
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("hands the draft's picked bots to the schedule editor and forgets them once it is saved", () => {
    const twin: Bot = { ...bot, id: "slash-twin", threadId: "twin-thread" };
    const room: Group = { id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id, twin.id], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages: [] };
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot, twin] })));
    const roomDraft = `group:${room.id}:${room.threadId}`, text = `/schedule @${bot.name} report`;
    mentionPicksFor(roomDraft).pick({ id: twin.id, name: twin.name, bot: true });
    const input = fill(text, text.length, roomDraft);
    press(input, "Enter");
    const dialog = () => scheduled.current as { description: string; mentions: string[]; onSaved: () => void };
    expect(dialog().description).toBe(`@${bot.name} report`);
    expect(dialog().mentions).toEqual([twin.id]);
    flushSync(() => dialog().onSaved());
    expect(input.value).toBe("");
    press(fill(text, text.length, roomDraft), "Enter");
    expect(dialog().mentions).toEqual([]);
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("refuses scheduled room attachments without losing the draft or sending immediately", () => {
    const room: Group = { id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages: [] };
    const roomDraft = `group:${room.id}:${room.threadId}`, text = "/schedule Share the plan";
    const file = { id: "file", kind: "file" as const, name: "plan.txt", path: "/fixture/plan.txt", size: 10 };
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot] })));
    flushSync(() => restoreComposerDraft(roomDraft, { text, attachments: [file] }));
    press(container.querySelector("textarea")!, "Enter");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    expect(scheduled.current).toBeUndefined();
    expect(getDraft(localStorage, roomDraft)).toBe(text);
    expect(getDraftAttachments(localStorage, roomDraft)).toEqual([file]);
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("archives the conversation on /archive, with Undo", () => {
    const input = fill("/archive");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "updateTask", botId: bot.id, threadId: bot.threadId,
      patch: { archivedAt: expect.any(Number) },
    }));
    expect(input.value).toBe("");
    const notice = announceArchiveNotice.mock.calls.at(-1)?.[0];
    expect(notice.text).toBe("Conversation archived");
    notice.undo();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { archivedAt: null },
    }));
  });

  it("returns to the bot's main conversation after archiving another one", () => {
    const child = {
      ...bot, threadId: "child-thread", mainThreadId: bot.threadId,
      tasks: [
        { threadId: "child-thread", title: "Child", createdAt: 2 },
        { threadId: bot.threadId, title: "Main", createdAt: 1 },
      ],
    };
    flushSync(() => root.render(createElement(Composer, { bot: child })));
    const input = fillOn("bot:slash-bot:child-thread", "/archive");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "updateTask", threadId: "child-thread" }));
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: bot.id, threadId: bot.threadId });
    restoreComposerDraft("bot:slash-bot:child-thread", { text: "", attachments: [] });
  });

  it("opens the next active conversation when the bot has no main one", () => {
    const child = {
      ...bot, threadId: "child-thread",
      tasks: [
        { threadId: "child-thread", title: "Child", createdAt: 1, updatedAt: 1 },
        { threadId: "other-thread", title: "Other", createdAt: 2, updatedAt: 3 },
      ],
    };
    flushSync(() => root.render(createElement(Composer, { bot: child })));
    const input = fillOn("bot:slash-bot:child-thread", "/archive");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: bot.id, threadId: "other-thread" });
    restoreComposerDraft("bot:slash-bot:child-thread", { text: "", attachments: [] });
  });

  it("asks before deleting a conversation on /delete", () => {
    const input = fill("/delete");
    press(input, "Enter");
    expect(dispatch).not.toHaveBeenCalled();
    const dialog = document.body.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("Delete thread?");
    const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Delete thread")!;
    flushSync(() => confirm.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "deleteTask", botId: bot.id, threadId: bot.threadId });
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("rechecks busy when the delete is confirmed", () => {
    const input = fill("/delete");
    press(input, "Enter");
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, busy: true } })));
    const dialog = document.body.querySelector('[role="alertdialog"]')!;
    const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Delete thread")!;
    flushSync(() => confirm.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "Stop this conversation before deleting it." });
    expect(dispatch.mock.calls.some(([action]) => action.type === "deleteTask")).toBe(false);
    expect(container.querySelector("textarea")!.value).toBe("/delete");
  });

  it("refuses /archive while a turn runs, and keeps the command in place", () => {
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, busy: true } })));
    const input = fill("/archive");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "Stop this conversation before archiving it." });
    expect(dispatch.mock.calls.some(([action]) => action.type === "updateTask")).toBe(false);
    expect(input.value).toBe("/archive");
  });

  it("opens nothing inside a path or link", () => {
    fill("open notes/st");
    expect(options()).toEqual([]);
    fill("see https://x.test/");
    expect(options()).toEqual([]);
  });

  it("shows AI session commands in their own section, deduplicates collisions, renders hints, and inserts without auto-submitting", () => {
    flushSync(() => {
      noteSessionCommandsEvent({
        eventId: "e-cmd",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: bot.threadId,
        createdAt: "2026-12-19T21:00:00.000Z",
        type: "session.commands",
        commands: [
          { name: "goal", description: "Collides with built-in" },
          { name: "standup", description: "Collides with enabled skill" },
          { name: "boost", description: "Deep reasoning mode", input: { hint: "task" } },
          { name: "run-workflow", description: "Run a workflow", input: { hint: "script" } },
        ],
      });
      // session.started arriving after session.commands must never clear them.
      noteSessionCommandsEvent({
        eventId: "e-start",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: bot.threadId,
        createdAt: "2026-12-19T21:00:01.000Z",
        type: "session.started",
        sessionId: "s-1",
      });
    });

    fill("/");
    const sections = [...document.body.querySelectorAll<HTMLElement>("[data-command-section]")].map((el) => el.textContent);
    expect(sections).toEqual(["Commands", "Skills", "Claude"]);
    expect(labels()).toContain("/boost");
    expect(labels()).toContain("/run-workflow");
    // Collisions with built-in /goal and skill /standup appear only once.
    expect(labels().filter((label) => label === "/goal")).toHaveLength(1);
    expect(labels().filter((label) => label === "/standup")).toHaveLength(1);

    const boostRow = options().find((el) => el.querySelector(".truncate")?.textContent === "/boost")!;
    expect(boostRow.textContent).toContain("task");
    expect(boostRow.textContent).toContain("Deep reasoning mode");
    expect(boostRow.className).toContain("text-start");
    expect(boostRow.querySelector('[dir="auto"]')?.textContent).toBe("task");
    expect([...boostRow.querySelectorAll('[dir="auto"]')].map((el) => el.textContent)).toEqual(["task", "Deep reasoning mode"]);
    const listbox = document.body.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(listbox.className).toContain("start-2");

    // Keyboard ArrowDown walks across Commands -> Skills -> AI commands cleanly.
    const navInput = fill("/");
    const total = options().length;
    for (let i = 0; i < total - 1; i++) press(navInput, "ArrowDown");
    expect(options().at(-1)?.getAttribute("aria-selected")).toBe("true");
    expect(options().at(-1)?.querySelector(".truncate")?.textContent).toBe("/run-workflow");

    // Hyphen search matches /run-workflow (single-section header has role="presentation") and picks without auto-submitting.
    const input = fill("/workflow");
    expect(labels()).toEqual(["/run-workflow"]);
    expect(document.body.querySelector('[role="listbox"] > div[role="presentation"]')?.textContent).toBe("Claude");
    press(input, "Enter");
    expect(input.value).toBe("/run-workflow ");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("clears AI session commands on engine switch, session.exited, and hides them in multi-bot rooms", () => {
    flushSync(() => {
      noteSessionCommandsEvent({
        eventId: "e-cmd",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: bot.threadId,
        createdAt: "2026-12-19T21:00:00.000Z",
        type: "session.commands",
        commands: [{ name: "boost", description: "Deep reasoning" }],
      });
    });

    fill("/boost");
    expect(labels()).toEqual(["/boost"]);

    // Switching bot to another engine clears stale commands immediately.
    const switchedBot: Bot = { ...bot, modelSelection: { instanceId: "other-engine", model: "other" } };
    flushSync(() => root.render(createElement(Composer, { bot: switchedBot })));
    fill("/boost");
    expect(labels()).toEqual([]);

    // Switching back restores them until session.exited clears them.
    flushSync(() => root.render(createElement(Composer, { bot })));
    fill("/boost");
    expect(labels()).toEqual(["/boost"]);

    flushSync(() => {
      noteSessionCommandsEvent({
        eventId: "e-exit",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: bot.threadId,
        createdAt: "2026-12-19T21:00:02.000Z",
        type: "session.exited",
        reason: "idle",
      });
    });
    fill("/boost");
    expect(labels()).toEqual([]);

    // Multi-bot rooms never surface session commands.
    const room: Group = {
      id: "room-1",
      name: "Team",
      threadId: bot.threadId,
      memberIds: [bot.id],
      messages: [],
      defaultResponder: { kind: "member", botId: bot.id },
      bulletin: "",
      unread: false,
      createdAt: 1,
    };
    flushSync(() => {
      noteSessionCommandsEvent({
        eventId: "e-cmd-2",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: room.threadId,
        createdAt: "2026-12-19T21:00:03.000Z",
        type: "session.commands",
        commands: [{ name: "boost", description: "Deep reasoning" }],
      });
      root.render(createElement(Composer, { group: room, members: [bot] }));
    });
    fill("/boost", 6, `group:${room.id}:${room.threadId}`);
    expect(labels()).toEqual([]);
  });

  it("highlights an exact skill match across sections and picks it on Enter", () => {
    mockedSlashSkills.current = [{ name: "job", description: "Runs a custom job." }];
    flushSync(() => root.render(createElement(Composer, { bot })));

    const input = fill("/job");
    expect(labels()).toEqual(["/swarm", "/job"]);
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");

    press(input, "Enter");
    expect(input.value).toBe("/job ");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("picks the exact cross-section skill match on Tab", () => {
    mockedSlashSkills.current = [{ name: "job", description: "Runs a custom job." }];
    flushSync(() => root.render(createElement(Composer, { bot })));

    const input = fill("/job");
    expect(labels()).toEqual(["/swarm", "/job"]);
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");

    press(input, "Tab");
    expect(input.value).toBe("/job ");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("preserves manual keyboard navigation across async session command updates for the same query", () => {
    mockedSlashSkills.current = [{ name: "job", description: "Runs a custom job." }];
    flushSync(() => root.render(createElement(Composer, { bot })));

    const input = fill("/job");
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    press(input, "ArrowUp");
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");

    flushSync(() => {
      noteSessionCommandsEvent({
        eventId: "e-async-job",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: bot.threadId,
        createdAt: "2026-12-19T21:00:04.000Z",
        type: "session.commands",
        commands: [{ name: "job-status", description: "Check job status" }],
      });
    });
    expect(labels()).toEqual(["/swarm", "/job", "/job-status"]);
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");

    press(input, "Enter");
    expect(input.value).toBe("/swarm ");
  });

  it("moves highlight to an exact skill match arriving asynchronously when the user has not arrowed", () => {
    mockedSlashSkills.current = [];
    flushSync(() => root.render(createElement(Composer, { bot })));

    const input = fill("/job");
    expect(labels()).toEqual(["/swarm"]);
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");

    mockedSlashSkills.current = [{ name: "job", description: "Runs a custom job." }];
    flushSync(() => root.render(createElement(Composer, { bot })));
    expect(labels()).toEqual(["/swarm", "/job"]);
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");

    press(input, "Enter");
    expect(input.value).toBe("/job ");
  });

  it("keeps manual selection attached to the picked command when async skills insert rows above it", () => {
    mockedSlashSkills.current = [];
    flushSync(() => {
      noteSessionCommandsEvent({
        eventId: "e-order-1",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: bot.threadId,
        createdAt: "2026-12-19T21:00:05.000Z",
        type: "session.commands",
        commands: [
          { name: "boost", description: "Deep reasoning" },
          { name: "usage", description: "Show usage" },
        ],
      });
      root.render(createElement(Composer, { bot }));
    });

    const input = fill("/");
    expect(labels().slice(-2)).toEqual(["/boost", "/usage"]);

    press(input, "ArrowUp");
    const selectedBefore = options().find((option) => option.getAttribute("aria-selected") === "true");
    expect(selectedBefore?.textContent).toContain("/usage");

    mockedSlashSkills.current = [{ name: "standup", description: "Writes the weekly standup note." }];
    flushSync(() => root.render(createElement(Composer, { bot })));
    expect(labels().slice(-3)).toEqual(["/standup", "/boost", "/usage"]);
    const selectedAfter = options().find((option) => option.getAttribute("aria-selected") === "true");
    expect(selectedAfter?.textContent).toContain("/usage");

    press(input, "Enter");
    expect(input.value).toBe("/usage ");
  });

  it("falls back to the default row and steps cleanly when a manually selected command disappears", () => {
    mockedSlashSkills.current = [{ name: "standup", description: "Writes the weekly standup note." }];
    flushSync(() => {
      noteSessionCommandsEvent({
        eventId: "e-disappear-1",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: bot.threadId,
        createdAt: "2026-12-19T21:00:05.000Z",
        type: "session.commands",
        commands: [
          { name: "boost", description: "Deep reasoning" },
          { name: "usage", description: "Show usage" },
        ],
      });
      root.render(createElement(Composer, { bot }));
    });

    const input = fill("/");
    press(input, "ArrowUp");
    expect(options().find((option) => option.getAttribute("aria-selected") === "true")?.textContent).toContain("/usage");

    flushSync(() => {
      noteSessionCommandsEvent({
        eventId: "e-disappear-exit",
        provider: "antigravity",
        providerInstanceId: ENGINE,
        threadId: bot.threadId,
        createdAt: "2026-12-19T21:00:06.000Z",
        type: "session.exited",
        reason: "idle",
      });
    });
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    press(input, "ArrowDown");
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
  });
});
