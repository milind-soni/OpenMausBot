// @vitest-environment happy-dom
import { createElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group, InstanceInfo } from "@/state/store";
import { SEND_KEYS, type SendKey } from "@/lib/send-key";
import type { ApprovalModeSelector } from "./ApprovalModeSelector";
import type { ModelPicker } from "./ModelPicker";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), instances: [] as unknown[], config: undefined as unknown, tourOpen: false, queued: [] as { queueId: string; text: string; modification?: true }[] }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: vi.fn(async () => ({})), useStore: () => ({
    state: { ...original.initialState, instances: fixture.instances, config: fixture.config ?? original.initialState.config, tourOpen: fixture.tourOpen, pendingQueued: { selected: fixture.queued } },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => null, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./CitationUI", async (importOriginal) => ({
  ...await importOriginal<typeof import("./CitationUI")>(),
  CitationSelectionToolbar: () => createElement("span"),
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: (_props: ComponentProps<typeof ModelPicker>) => createElement("span") }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: (_props: ComponentProps<typeof ApprovalModeSelector>) => createElement("span") }));
vi.mock("@/components/Avatar", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/Avatar")>(),
  MausAvatar: () => null,
}));
// The tour's text, without measuring an anchor on screen.
vi.mock("./onboarding/Spotlight", () => ({ Spotlight: ({ children }: { children: ReactNode }) => createElement("div", null, children) }));
vi.mock("@/components/onboarding/view-transition", () => ({ withViewTransition: (update: () => void) => { update(); return null; } }));

const { Composer } = await import("./Composer");
const { ChatView } = await import("./ChatView");
const { CitationBadge } = await import("./CitationUI");
const { CloudIntent } = await import("./CloudIntent");
const { GuidedTour } = await import("./onboarding/GuidedTour");
const { setSendKey } = await import("@/lib/send-key");
const { setFollowUpDefault } = await import("@/lib/follow-up");
const { setPendingIntent } = await import("@/lib/cloud-intent");
const { setLocale } = await import("@/lib/i18n");
const { api } = await import("@/state/store");
const { addCitationToDraft, changeDraftAttachmentPending, keepsReadingPlace } = await import("@/lib/drafts");
const { uploadDraftImage } = await import("@/lib/composer-uploads");

const bot: Bot = {
  id: "bot", threadId: "selected", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: "selected", title: "Selected", createdAt: 1, busy: false, activity: "idle",
    modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "ask" }],
};
const room = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: ["bot"],
  defaultResponder: { kind: "member", botId: "bot" }, bulletin: "", unread: false,
  createdAt: 1, messages: [],
} as unknown as Group;

let host: HTMLDivElement;
let root: Root;
const render = (element: ReactElement) => flushSync(() => root.render(element));
const textarea = (selector = "textarea") => host.querySelector<HTMLTextAreaElement>(selector)!;

function type(input: HTMLTextAreaElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  flushSync(() => {
    setValue.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** A keydown as the browser delivers it; prevented means the box sent. */
function press(input: Element, init: KeyboardEventInit & { keyCode?: number } = {}) {
  const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true, ...init });
  flushSync(() => input.dispatchEvent(event));
  return event;
}

const sends = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => ["send", "sendGroup", "editMessage"].includes(action.type));

function expectSendKey(mode: SendKey, input: () => HTMLTextAreaElement, sent: () => number) {
  const ime = [{ isComposing: true }, { keyCode: 229 }, { isComposing: true, shiftKey: true }, { keyCode: 229, shiftKey: true }, { isComposing: true, ctrlKey: true }, { keyCode: 229, metaKey: true }];
  for (const init of ime) {
    expect(press(input(), init).defaultPrevented, JSON.stringify(init)).toBe(false);
  }
  expect(sent()).toBe(0);
  const newLines = mode === "enter" ? [{ shiftKey: true }] : mode === "shift-enter" ? [{}] : [{}, { shiftKey: true }];
  for (const init of newLines) {
    expect(press(input(), init).defaultPrevented, JSON.stringify(init)).toBe(false);
  }
  expect(sent()).toBe(0);
  const send = mode === "enter" ? {} : mode === "shift-enter" ? { shiftKey: true } : { ctrlKey: true };
  expect(press(input(), send).defaultPrevented).toBe(true);
  expect(sent()).toBe(1);
}

beforeEach(() => {
  fixture.dispatch.mockClear();
  vi.mocked(api).mockClear();
  fixture.instances = [];
  fixture.config = undefined;
  fixture.tourOpen = false;
  fixture.queued = [];
  setSendKey("enter");
  setFollowUpDefault("steer");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe.each(SEND_KEYS)("in %s mode", (mode) => {
  beforeEach(() => setSendKey(mode));

  it("the 1:1 composer sends on its key, and Ctrl/⌘+Enter always", () => {
    render(createElement(Composer, { bot }));
    type(textarea(), "first");
    expectSendKey(mode, textarea, () => sends().length);
    expect(sends()).toEqual([expect.objectContaining({ type: "send", botId: "bot", text: "first" })]);
    type(textarea(), "second");
    expect(press(textarea(), { metaKey: true }).defaultPrevented).toBe(true);
    expect(sends().at(-1)).toEqual(expect.objectContaining({ type: "send", text: "second" }));
    type(textarea(), "third");
    expect(press(textarea(), { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(sends().at(-1)).toEqual(expect.objectContaining({ type: "send", text: "third" }));
  });

  it("a room's composer follows the same key", () => {
    render(createElement(Composer, { group: room, members: [bot] }));
    type(textarea(), "hello room");
    expectSendKey(mode, textarea, () => sends().length);
    expect(sends()).toEqual([expect.objectContaining({ type: "sendGroup", groupId: "room", text: "hello room" })]);
  });

  it("editing a sent message submits on the same key", () => {
    render(createElement(ChatView, { bot: { ...bot, messages: [{ id: "ask", role: "user", kind: "text", at: 1, text: "Try the new model" }] } }));
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-mid="ask"] button[aria-haspopup="menu"]')!.click());
    const edit = [...host.querySelectorAll<HTMLButtonElement>('[data-mid="ask"] [role=menuitem]')].find((item) => (item.textContent ?? "").startsWith("Edit"))!;
    flushSync(() => edit.click());
    const editor = () => host.querySelector<HTMLTextAreaElement>("[data-chat-bubble] textarea")!;
    expect(editor().value).toBe("Try the new model");
    expectSendKey(mode, editor, () => sends().length);
    expect(sends()).toEqual([expect.objectContaining({ type: "editMessage", messageId: "ask", text: "Try the new model" })]);
  });

  it("a citation's comment saves on the same key", () => {
    const onChange = vi.fn();
    const citation = { kind: "citation", version: 1, id: "c1", quote: "the quote", comment: "why", size: 12,
      source: { ownerType: "bot", ownerId: "bot", threadId: "selected", messageId: "m1", start: 0, end: 9, prefix: "", suffix: "" } } as const;
    render(createElement(CitationBadge, { citation, onChange }));
    flushSync(() => host.querySelector<HTMLButtonElement>("button")!.click());
    const editButton = [...document.querySelectorAll("button")].find((button) => button.textContent === "Edit comment")!;
    flushSync(() => editButton.click());
    const comment = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment on selected text"]')!;
    expectSendKey(mode, comment, () => onChange.mock.calls.length);
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0]![0]).toMatchObject({ id: "c1", comment: "why" });
  });

  it("a citation sent from the Cite card goes out with what was typed", () => {
    const citation = { kind: "citation", version: 1, id: "c-send", quote: "the quote", size: 9,
      source: { ownerType: "bot", ownerId: "bot", threadId: "selected", messageId: "m1", start: 0, end: 9, prefix: "", suffix: "" } } as const;
    render(createElement(Composer, { bot }));
    type(textarea(), "look at this");
    flushSync(() => addCitationToDraft("bot:bot:selected", { ...citation, id: "c-keep", quote: "the kept quote" }, false));
    expect(sends()).toEqual([]);
    flushSync(() => addCitationToDraft("bot:bot:selected", citation, true));
    expect(sends()).toEqual([expect.objectContaining({ type: "send", botId: "bot", text: expect.stringContaining("look at this") })]);
    expect(sends()[0].text).toContain("the kept quote");
    expect(sends()[0].text.replace("the kept quote", "")).toContain("the quote");
    expect(keepsReadingPlace(sends()[0].sendId), "the reader keeps their place").toBe(true);
    expect(textarea().value).toBe("");
  });

  it("a citation sent while a file is still uploading goes out once the upload ends", () => {
    const citation = { kind: "citation", version: 1, id: "c-wait", quote: "the quote", size: 9,
      source: { ownerType: "bot", ownerId: "bot", threadId: "selected", messageId: "m1", start: 0, end: 9, prefix: "", suffix: "" } } as const;
    render(createElement(Composer, { bot }));
    type(textarea(), "look at this");
    flushSync(() => changeDraftAttachmentPending("bot:bot:selected", true));
    flushSync(() => addCitationToDraft("bot:bot:selected", citation, true));
    expect(sends()).toEqual([]);
    flushSync(() => changeDraftAttachmentPending("bot:bot:selected", false));
    expect(sends()).toEqual([expect.objectContaining({ type: "send", botId: "bot", text: expect.stringContaining("the quote") })]);
  });

  it("a citation sent while an image upload fails is not sent without the image", async () => {
    const citation = { kind: "citation", version: 1, id: "c-fail", quote: "the quote", size: 9,
      source: { ownerType: "bot", ownerId: "bot", threadId: "selected", messageId: "m1", start: 0, end: 9, prefix: "", suffix: "" } } as const;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "upload refused" }, { status: 413 })));
    render(createElement(Composer, { bot }));
    type(textarea(), "look at this");
    flushSync(() => changeDraftAttachmentPending("bot:bot:selected", true));
    const upload = uploadDraftImage("bot:bot:selected", new File(["image bytes"], "photo.png", { type: "image/png" }));
    flushSync(() => addCitationToDraft("bot:bot:selected", citation, true));
    await expect(upload).rejects.toThrow("upload refused");
    flushSync(() => changeDraftAttachmentPending("bot:bot:selected", false));
    expect(sends()).toEqual([]);
    expect(textarea().value).toBe("look at this");
    expect(press(textarea(), { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(sends()).toEqual([expect.objectContaining({ type: "send", text: expect.stringContaining("the quote") })]);
    expect(keepsReadingPlace(sends()[0].sendId), "a send from the message box follows the end").toBe(false);
  });

  it("the Cloud's first job starts on the same key", () => {
    setPendingIntent("Watch my inbox");
    render(createElement(CloudIntent));
    const job = () => textarea('textarea[aria-label="What should the Cloud do while you\'re away?"]');
    expect(job().value).toBe("Watch my inbox");
    const given = () => vi.mocked(api).mock.calls.filter(([, init]) => String(init?.body).includes("cloud-intent-given")).length;
    expectSendKey(mode, job, given);
    expect(given()).toBe(1);
    setPendingIntent(null);
  });
});

describe("an input method in the composer's menus", () => {
  const ime = [{ isComposing: true }, { keyCode: 229 }];

  it("leaves the Enter that confirms 山田 to the input method, not the mention menu", () => {
    render(createElement(Composer, { group: room, members: [{ ...bot, name: "山田" }] }));
    type(textarea(), "@山田");
    for (const init of ime) {
      for (const key of ["Enter", "Tab", "ArrowDown"]) {
        expect(press(textarea(), { ...init, key }).defaultPrevented, JSON.stringify({ ...init, key })).toBe(false);
      }
      expect(textarea().value).toBe("@山田");
    }
    expect(press(textarea()).defaultPrevented).toBe(true);
    expect(textarea().value).toBe("@山田 ");
    expect(sends()).toEqual([]);
  });

  it("leaves it to the input method in the command menu too", () => {
    render(createElement(Composer, { group: room, members: [bot] }));
    type(textarea(), "/go");
    for (const init of ime) {
      expect(press(textarea(), init).defaultPrevented, JSON.stringify(init)).toBe(false);
      expect(textarea().value).toBe("/go");
    }
    expect(press(textarea()).defaultPrevented).toBe(true);
    expect(textarea().value).toBe("");
    expect(sends()).toEqual([]);
  });
});

describe("the send key in hints", () => {
  it("names the key on the send button and in the busy composer", () => {
    fixture.instances = [{ instanceId: "test", driverKind: "codex", displayName: "Test", capabilities: { queueing: true } } as unknown as InstanceInfo];
    render(createElement(Composer, { bot }));
    type(textarea(), "hi");
    expect(host.querySelector('button[aria-label="Send message"]')?.getAttribute("title")).toBe("Send (Enter)");
    flushSync(() => setSendKey("shift-enter"));
    expect(host.querySelector('button[aria-label="Send message"]')?.getAttribute("title")).toBe("Send (Shift+Enter)");
    flushSync(() => setSendKey("mod-enter"));
    expect(host.querySelector('button[aria-label="Send message"]')?.getAttribute("title")).toBe("Send (Ctrl+Enter)");

    type(textarea(), "");
    render(createElement(Composer, { bot: { ...bot, busy: true, tasks: [{ ...bot.tasks![0]!, busy: true }] } }));
    expect(textarea().placeholder).toBe("Pepper is working. Ctrl+Enter sends this into the running turn");
    render(createElement(Composer, { group: { ...room, busyBotId: "bot" }, members: [{ ...bot, modelSelection: { instanceId: "none", model: "x" } }] }));
    expect(textarea().placeholder).toBe("Pepper is working. Ctrl+Enter queues your message");
  });

  it("names the key in Japanese hints too", () => {
    fixture.instances = [{ instanceId: "test", driverKind: "codex", displayName: "Test", capabilities: { queueing: true } } as unknown as InstanceInfo];
    setSendKey("mod-enter");
    setLocale("ja");
    try {
      render(createElement(Composer, { bot: { ...bot, busy: true, tasks: [{ ...bot.tasks![0]!, busy: true }] } }));
      expect(textarea().placeholder).toBe("Pepper が作業中です — Ctrl+Enter で実行中のターンに送ります");
    } finally {
      setLocale("en");
    }
  });

  it.each([
    ["enter", "Enter"], ["shift-enter", "Shift+Enter"], ["mod-enter", "Ctrl+Enter"],
  ] as const)("names the key in the tour's composer step (%s)", (mode, label) => {
    fixture.config = { onboarding: { completedAt: 1, hintsSeen: [] } };
    fixture.tourOpen = true; // started from Settings: the app tour never starts by itself
    setSendKey(mode);
    render(createElement(GuidedTour));
    expect(document.body.textContent).toContain(`Type anything and press ${label}. Every chat`);
  });

  it("names the key on the Cloud's first-job button", () => {
    setSendKey("mod-enter");
    render(createElement(CloudIntent));
    expect(host.querySelector('button[aria-label="Start setting it up"]')?.getAttribute("title")).toBe("Start setting it up (Ctrl+Enter)");
  });
});

describe("a message sent while a one-to-one bot works", () => {
  const steers = { instanceId: "test", driverKind: "codex", displayName: "Test", capabilities: { queueing: true } } as unknown as InstanceInfo;
  const cannotSteer = { ...steers, capabilities: { queueing: false } } as unknown as InstanceInfo;
  const working = { ...bot, busy: true, tasks: [{ ...bot.tasks![0]!, busy: true }] };
  const followUps = () => sends().map((action) => action.followUp);
  const sendButton = () => host.querySelector<HTMLButtonElement>("[data-composer-follow-up] > button")!;
  const chooser = () => host.querySelector<HTMLButtonElement>('button[aria-label="Choose how to send this message"]');
  const openChoices = () => {
    flushSync(() => chooser()!.click());
    return [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')];
  };

  it("steers on Enter and queues with Ctrl/⌘, by key or by click", () => {
    fixture.instances = [steers];
    render(createElement(Composer, { bot: working }));
    for (const [init, followUp] of [[{}, "steer"], [{ ctrlKey: true }, "queue"], [{ metaKey: true }, "queue"]] as const) {
      type(textarea(), "words");
      expect(press(textarea(), init).defaultPrevented).toBe(true);
      expect(sends().at(-1), JSON.stringify(init)).toMatchObject({ type: "send", text: "words", followUp });
    }
    type(textarea(), "clicked");
    expect(sendButton().getAttribute("title")).toBe("Send into the running turn · Ctrl+Enter: Queue");
    flushSync(() => sendButton().click());
    type(textarea(), "ctrl-clicked");
    flushSync(() => sendButton().dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })));
    expect(sends().slice(-2).map((action) => [action.text, action.followUp])).toEqual([["clicked", "steer"], ["ctrl-clicked", "queue"]]);
  });

  it("keeps ordinary Chief messages separate from the running turn by default", () => {
    fixture.instances = [steers];
    render(createElement(Composer, { bot: { ...working, chiefOfStaff: true } }));
    type(textarea(), "an independent request");
    expect(press(textarea()).defaultPrevented).toBe(true);
    expect(sends().at(-1)).toMatchObject({ type: "send", followUp: "queue" });
    type(textarea(), "an explicit live steer");
    expect(press(textarea(), { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(sends().at(-1)).toMatchObject({ type: "send", followUp: "steer" });
  });

  it("keeps the person's choice when a failed send is retried, and again when the retry fails", () => {
    fixture.instances = [steers];
    render(createElement(Composer, { bot: working }));
    const retry = () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Retry")!;
    type(textarea(), "a new task for later");
    press(textarea(), { ctrlKey: true });
    const failed = sends().at(-1);
    expect(failed.followUp).toBe("queue");
    type(textarea(), "a newer draft");
    flushSync(() => failed.onError());

    flushSync(() => retry().click());
    const retried = sends().at(-1);
    expect(retried).toMatchObject({ type: "send", sendId: failed.sendId, text: "a new task for later", followUp: "queue" });

    flushSync(() => retried.onError());
    flushSync(() => retry().click());
    expect(sends().at(-1)).toMatchObject({ sendId: failed.sendId, followUp: "queue" });
  });

  it("follows the setting: Enter queues and Ctrl/⌘ steers once the person picks queue", () => {
    fixture.instances = [steers];
    setFollowUpDefault("queue");
    render(createElement(Composer, { bot: working }));
    expect(textarea().placeholder).toBe("Pepper is working. Sends when this turn finishes");
    type(textarea(), "later");
    press(textarea());
    type(textarea(), "now");
    press(textarea(), { ctrlKey: true });
    expect(followUps()).toEqual(["queue", "steer"]);
  });

  it("needs Shift too when Ctrl/⌘+Enter is the send key", () => {
    fixture.instances = [steers];
    setSendKey("mod-enter");
    render(createElement(Composer, { bot: working }));
    type(textarea(), "one");
    expect(press(textarea()).defaultPrevented).toBe(false);
    press(textarea(), { ctrlKey: true });
    type(textarea(), "two");
    press(textarea(), { ctrlKey: true, shiftKey: true });
    expect(followUps()).toEqual(["steer", "queue"]);
  });

  it("offers steer, queue and restart beside Send, each saying what it does", () => {
    fixture.instances = [steers];
    render(createElement(Composer, { bot: working }));
    expect(chooser()).toBeNull();
    type(textarea(), "start again with this");
    const choices = openChoices();
    expect(choices.map((choice) => choice.textContent)).toEqual([
      "Steer nowSteer it into the running turnEnter",
      "QueueRun after the current turnCtrl+Enter",
      "Restart turnStart the turn over with this message. Also stops work it handed to other bots",
    ]);
    flushSync(() => choices[2]!.click());
    expect(sends().at(-1)).toMatchObject({ type: "send", text: "start again with this", followUp: "restart" });
  });

  it("changes the running task while the AI account is still unknown, instead of offering Steer or Stop and send", () => {
    fixture.instances = [];
    render(createElement(Composer, { bot: working }));
    expect(textarea().placeholder).toBe("Pepper is working. Enter changes the running task");
    type(textarea(), "later");
    press(textarea());
    expect(followUps()).toEqual(["steer"]);
    expect(host.textContent).not.toContain("Stop and send");
  });

  it.each([
    ["a plain message", "later"],
    ["an image", 'look <attached-image path="a.png" />'],
  ])("does not offer Stop and send for %s queued while the AI account is unknown", (_name, text) => {
    fixture.queued = [{ queueId: "q1", text }];
    render(createElement(Composer, { bot: working }));
    expect(host.textContent).toContain(text.split(" <")[0]);
    expect(host.textContent).not.toContain("Stop and send");
  });

  it("offers Stop and send for a queued image the engine cannot take mid-turn", () => {
    fixture.instances = [steers];
    fixture.queued = [{ queueId: "q1", text: 'look <attached-image path="a.png" />' }];
    render(createElement(Composer, { bot: working }));
    expect(host.textContent).toContain("Stop and send");
  });

  it("keeps a queued image waiting for the continuation when the engine cannot take it mid-turn", () => {
    fixture.instances = [steers];
    fixture.queued = [{ queueId: "q1", text: 'look <attached-image path="a.png" />', modification: true }];
    render(createElement(Composer, { bot: working }));
    expect(host.textContent).toContain("look");
    expect(host.textContent).toContain("Changes the running task when this turn finishes.");
    expect(host.textContent).not.toContain("Stop and send");
  });

  it("changes the running task for a bot whose turn cannot be steered, and still offers restart", () => {
    fixture.instances = [cannotSteer];
    render(createElement(Composer, { bot: working }));
    type(textarea(), "a");
    press(textarea());
    type(textarea(), "b");
    press(textarea(), { ctrlKey: true });
    expect(followUps()).toEqual(["steer", "queue"]);
    type(textarea(), "c");
    expect(openChoices().map((choice) => choice.textContent)).toEqual([
      "Change the running taskApply this when the current turn finishesEnter",
      "QueueRun after the current turnCtrl+Enter",
      "Restart turnStart the turn over with this message. Also stops work it handed to other bots",
    ]);
  });

  it("leaves an idle bot as it was", () => {
    fixture.instances = [steers];
    render(createElement(Composer, { bot }));
    type(textarea(), "idle");
    press(textarea(), { ctrlKey: true });
    expect(chooser()).toBeNull();
    expect(sends().map((action) => [action.type, "followUp" in action])).toEqual([["send", false]]);
  });

  it("lets a busy room follow the same setting with Enter and Ctrl+Enter, without the send menu", () => {
    fixture.instances = [steers];
    render(createElement(Composer, { group: { ...room, busyBotId: "bot" }, members: [bot] }));
    type(textarea(), "steer");
    press(textarea());
    type(textarea(), "queue");
    press(textarea(), { ctrlKey: true });
    expect(chooser()).toBeNull();
    expect(sends().map((action) => [action.type, (action as { followUp?: string }).followUp])).toEqual([["sendGroup", "steer"], ["sendGroup", "queue"]]);
    fixture.instances = [cannotSteer];
    render(createElement(Composer, { group: { ...room, busyBotId: "bot" }, members: [bot] }));
    type(textarea(), "held");
    press(textarea());
    // A speaking engine that cannot steer: no follow-up at all, so the room queues the line as it always has.
    expect(sends().at(-1)).toMatchObject({ type: "sendGroup", text: "held" });
    expect(sends().at(-1)).not.toHaveProperty("followUp");
  });
});
