// @vitest-environment happy-dom
// Advanced mode's composer on a wider screen: the field on its own line, then one quiet footer row with a + that holds
// every tool, the model, chips only for what this conversation changes, and on the right Context, the mic and one round
// button that calls, or sends while there is something to send.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group, InstanceInfo } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { setCallMode } from "@/lib/call-mode";
import { BOT_BUTTON, botButtonTone } from "@/lib/bot-button";

const fixture = vi.hoisted(() => ({
  agentsMcp: true,
  dispatch: vi.fn(),
  call: null as Record<string, unknown> | null,
  groupCall: null as Record<string, unknown> | null,
  model: null as Record<string, unknown> | null,
  config: undefined as unknown,
  instances: null as InstanceInfo[] | null,
  queued: null as Record<string, Array<{ queueId: string; text: string; modification?: true }>> | null,
}));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: fixture.config ?? original.initialState.config, bots: [bot, peer], instances: fixture.instances ?? [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: fixture.agentsMcp },
    }], pendingQueued: fixture.queued ?? original.initialState.pendingQueued },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/cloud-guest")>(), useReactor: () => "user" }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: vi.fn() }));
vi.mock("./CallView", () => ({ CallButton: (props: Record<string, unknown>) => {
  fixture.call = props;
  return null;
} }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: (props: Record<string, unknown>) => {
  fixture.groupCall = props;
  return null;
} }));
vi.mock("./ModelPicker", () => ({ ModelPicker: (props: Record<string, unknown>) => {
  fixture.model = props;
  return createElement("span", { "data-test-model": true });
} }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "atlas", threadId: "atlas-thread", name: "Atlas", title: "", description: "",
  color: "purple", notifications: false, unread: false, busy: false, messages: [], approvalMode: "ask",
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const peer: Bot = { ...bot, id: "juniper", threadId: "juniper-thread", name: "Juniper", color: "teal" };
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch planning", memberIds: [bot.id, peer.id],
  defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false,
  createdAt: 1, setupCompletedAt: 1, messages: [],
};
const task = { threadId: bot.threadId, title: "New thread", createdAt: 1 };

let root: Root;
let container: HTMLDivElement;
const render = (props: Parameters<typeof Composer>[0]) => flushSync(() => root.render(createElement(Composer, props)));
const plus = () => container.querySelector<HTMLElement>("[data-composer-plus]")?.closest("button") ?? null;
const popover = () => document.body.querySelector<HTMLElement>('[data-sidebar-popover-menu="anchored"]');
const item = (key: string) => document.body.querySelector<HTMLButtonElement>(`[data-menu-key="${key}"]`);
const keys = () => [...popover()!.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"));
const classes = (selector: string) => container.querySelector(selector)!.className.split(" ");
const click = (element: Element | null) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => (element as HTMLElement).click());
};
const type = (value: string) => {
  const field = container.querySelector("textarea")!;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const sendButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
/** This Mac app's own Show and tell bridge, as the Settings switch uses it. */
function pointBridge(start: { available: boolean; enabled: boolean }) {
  let now = { ...start, accessibility: true };
  const bridge = { state: vi.fn(async () => now), set: vi.fn(async (enabled: boolean) => (now = { ...now, enabled })) };
  vi.stubGlobal("ogb", { pointAndAsk: bridge });
  return bridge;
}
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

function openPlus() {
  click(plus());
  expect(popover()).not.toBeNull();
}

beforeEach(() => {
  fixture.agentsMcp = true;
  fixture.config = undefined;
  fixture.instances = null;
  fixture.queued = null;
  fixture.call = null;
  fixture.groupCall = null;
  fixture.model = null;
  setCallMode("turns");
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  for (const id of [`bot:${bot.id}:${bot.threadId}`, `group:${room.id}:${room.threadId}`]) restoreComposerDraft(id, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the Advanced composer in a bot chat", () => {
  it("puts the field on its own line above one footer row, on the floating surface", () => {
    render({ bot });
    expect(classes('[data-tour="composer"]')).toEqual(expect.arrayContaining(["rounded-[18px]", "bg-composer", "ring-[0.5px]", "composer-shell", "shadow-(--shadow-composer)"]));
    expect(classes('[data-tour="composer"]')).not.toContain("shadow-(--shadow-float)");
    expect(classes(".mention-editor")).toContain("basis-full");
    expect(container.querySelector("[data-composer-row] > .mention-editor + [data-composer-tools]")).not.toBeNull();
    expect(classes("[data-composer-row]")).toContain("flex-wrap");
    expect(classes("[data-composer-actions]")).toContain("ms-auto");
    expect(classes("[data-composer-backdrop]")).toContain("top-1/2");
    type("a short one");
    expect(classes(".mention-editor")).toContain("basis-full");
  });

  it("keeps the footer calm: a quiet +, the model, Context, and one call button with no chevron of its own", () => {
    render({ bot });
    const tools = container.querySelector("[data-composer-tools]")!;
    expect(tools.querySelector("[data-composer-plus]")).not.toBeNull();
    expect(plus()?.getAttribute("aria-label")).toBe("Add");
    expect(classes("[data-composer-plus]")).toEqual(expect.arrayContaining(["size-8", "text-ink-secondary"]));
    for (const gone of ["Attach a file", "Work until done"]) expect(container.querySelector(`button[aria-label="${gone}"]`)).toBeNull();
    expect(container.querySelector('[aria-label$="for Claude"]')).toBeNull();
    expect(container.querySelector('[data-testid="place-chip"]')).toBeNull();
    expect(container.querySelector("[data-goal-chip]")).toBeNull();
    expect(container.querySelector("[data-approval-chip]")).toBeNull();
    expect(tools.querySelector("[data-test-model]")).not.toBeNull();
    expect(fixture.model).toMatchObject({ bot: { id: "atlas" }, threadId: "atlas-thread", quiet: true });
    expect(container.querySelector("[data-composer-context]")).not.toBeNull();
    expect(fixture.call).toMatchObject({ bot: { id: "atlas" }, placement: "composer", modeMenu: false });
    expect(fixture.call?.fill).toBeUndefined();
  });

  it("holds attach, Work until done, where it works, the approval level and the call mode in the +", () => {
    render({ bot });
    openPlus();
    expect(keys()).toEqual(["attach", "goal", "place", "approval", "call:turns", "call:live"]);
    expect(item("approval")!.textContent).toContain("Before Atlas acts");
    expect(item("place")!.textContent).toContain("Works on");
  });

  it("holds Show and tell after Work until done on this Mac's own app, shown as on while it is, and choosing it then turns it off", async () => {
    const bridge = pointBridge({ available: true, enabled: true });
    render({ bot });
    await settle();
    openPlus();
    expect(keys()).toEqual(["attach", "goal", "show-and-tell", "place", "approval", "call:turns", "call:live"]);
    expect(item("show-and-tell")!.className).toContain("bg-menu-active");
    click(item("show-and-tell"));
    await settle();
    expect(bridge.set).toHaveBeenCalledWith(false);
    expect(container.querySelector("[data-show-and-tell-hint]")).toBeNull();
  });

  it("attaches through the file picker", () => {
    const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    render({ bot });
    openPlus();
    click(item("attach"));
    expect(picker).toHaveBeenCalledOnce();
  });

  it("uploads an image through the image route when the session cannot read the engine list", async () => {
    fixture.instances = [];
    const uploads = vi.fn(async (_url: string) => new Response(JSON.stringify({ path: "/api/attachments/abc.png", mime: "image/png", bytes: 3 }),
      { status: 201, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", uploads);
    render({ bot });
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File([new Uint8Array([1, 2, 3])], "check.png", { type: "image/png" })] });
    flushSync(() => input.dispatchEvent(new Event("change", { bubbles: true })));
    const called = (fragment: string) => uploads.mock.calls.some(([url]) => String(url).includes(fragment));
    await vi.waitFor(() => expect(called("/api/attachments?uploadId=")).toBe(true));
    expect(called("/api/files?")).toBe(false);
  });

  it("shows Work until done as a chip only while it is on", () => {
    render({ bot });
    openPlus();
    click(item("goal"));
    const chip = container.querySelector<HTMLButtonElement>("[data-goal-chip]")!;
    expect(chip.getAttribute("aria-label")).toBe("Turn off Work until done");
    click(chip);
    expect(container.querySelector("[data-goal-chip]")).toBeNull();
  });

  it("changes the conversation's approval level from the +, then shows it as a chip while it differs from the bot's", () => {
    render({ bot });
    openPlus();
    click(item("approval"));
    click(item("approval:full"));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateTask", botId: "atlas", threadId: "atlas-thread", patch: { approvalMode: "full" } });
    render({ bot: { ...bot, tasks: [{ ...task, approvalMode: "full" }] } });
    const chip = container.querySelector("[data-approval-chip]")!;
    expect(chip.getAttribute("data-approval-chip")).toBe("full");
    expect(chip.textContent).toBe("Full access");
  });

  it("shows the place chip only while this conversation is pinned to a place", () => {
    render({ bot: { ...bot, tasks: [{ ...task, surface: "browser", surfaceAuto: true }] } });
    expect(container.querySelector('[data-testid="place-chip"]')).toBeNull();
    render({ bot: { ...bot, tasks: [{ ...task, surface: "browser" }] } });
    expect(container.querySelector('[data-testid="place-chip"]')?.getAttribute("aria-label")).toContain("Browser");
  });

  it("swaps the call button for Send while there is something to send, in the bot's colour, and drops the call modes", () => {
    render({ bot });
    expect(sendButton()).toBeNull();
    fixture.call = null;
    type("hello");
    expect(fixture.call).toBeNull();
    const send = sendButton()!;
    expect(send.className.split(" ")).toContain("size-8");
    const tone = botButtonTone("purple");
    expect(send.style.getPropertyValue("--bot-button")).toBe(tone.fill);
    openPlus();
    expect(keys().some((key) => key?.startsWith("call:"))).toBe(false);
  });

  it("keeps Stop and the call button while the bot works, with a queued message waiting to send", () => {
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "and also this", attachments: [] });
    render({ bot: { ...bot, busy: true } });
    expect(container.querySelector('button[aria-label="Stop this turn"]')).not.toBeNull();
    expect(fixture.call).toMatchObject({ placement: "composer", modeMenu: false });
  });

  it.each([["user", "Change the running task"], ["someone-else", "Queue message"]])("labels busy sends for the shared requester %s", (id, label) => {
    fixture.config = { team: true };
    fixture.instances = [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude",
      capabilities: { queueing: false }, snapshot: { state: "available" }, models: { default: "fake", options: [] },
    }];
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "follow-up", attachments: [] });
    render({ bot: { ...bot, busy: true, tasks: [{ threadId: bot.threadId, title: "Shared", createdAt: 1, busy: true, askedBy: { id, name: "Requester" } }] } });
    expect(container.querySelector(`button[aria-label="${label}"]`)).not.toBeNull();
  });

  it("keeps a queued image waiting when the working engine cannot steer images", () => {
    fixture.instances = [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude",
      capabilities: { queueing: true, steerImages: false }, snapshot: { state: "available" }, models: { default: "fake", options: [] },
    }];
    fixture.queued = { [bot.threadId]: [{ queueId: "q-image", text: 'Check this\n\n<attached-image path="/tmp/shot.png" name="shot.png" />', modification: true }] };
    render({ bot: { ...bot, busy: true } });
    expect([...container.querySelectorAll("button")].find((button) => button.textContent === "Stop and send")).toBeUndefined();
    expect(container.querySelector('button[aria-label="Steer queued message now"]')).toBeNull();
    expect(container.textContent).toContain("Changes the running task when this turn finishes.");
    expect(fixture.dispatch.mock.calls.map(([action]) => action).some((action) => action.type === "steerQueued" || action.type === "interrupt")).toBe(false);
  });

  it("keeps Steer for a queued image when the engine takes images mid-turn", () => {
    fixture.instances = [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude",
      capabilities: { queueing: true, steerImages: true }, snapshot: { state: "available" }, models: { default: "fake", options: [] },
    }];
    fixture.queued = { [bot.threadId]: [{ queueId: "q-image", text: 'Check this\n\n<attached-image path="/tmp/shot.png" name="shot.png" />' }] };
    render({ bot: { ...bot, busy: true } });
    const steer = [...container.querySelectorAll("button")].find((button) => button.textContent === "Steer");
    expect(steer).not.toBeNull();
    click(steer!);
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toContainEqual(expect.objectContaining({
      type: "steerQueued", botId: bot.id, threadId: bot.threadId, queueId: "q-image",
    }));
  });

  it("keeps the model in the footer while the conversation loads, with the tools put away", () => {
    render({ bot: { ...bot, awaitingThreadSnapshot: true } });
    expect(plus()).toBeNull();
    expect(container.querySelector("[data-test-model]")).not.toBeNull();
  });
});

describe("the Advanced composer in a room", () => {
  it("offers Finish together in the +, shows no model, and keeps the room's accent Send", () => {
    render({ group: room, members: [bot, peer] });
    expect(container.querySelector("[data-test-model]")).toBeNull();
    expect(fixture.groupCall).toBeNull();
    openPlus();
    expect(keys()).toEqual(["attach", "goal"]);
    expect(item("goal")!.textContent).toBe("Finish together");
    restoreComposerDraft(`group:${room.id}:${room.threadId}`, { text: "hello room", attachments: [] });
    render({ group: room, members: [bot, peer] });
    expect(sendButton()!.className.split(" ")).not.toContain(BOT_BUTTON);
    expect(sendButton()!.style.backgroundColor).toBe("var(--color-accent)");
  });
});
