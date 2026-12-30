// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ ownerOrAdmin: true as boolean | null }));
vi.mock("@/state/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/state/api")>()), api }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => session.ownerOrAdmin }));

import { resetAiSwitch, useAiSwitch } from "@/lib/ai-switch";
import { setAdvancedMode } from "@/lib/interface-mode";
import { forgetStops } from "@/lib/stop-turn";
import { runtimeFrameAction, StoreContext, type Bot, type InstanceInfo, type Message } from "@/state/store";
import type { RuntimeEvent } from "../../shared/runtime-events";
import type { FirstReplyRescue } from "../../shared/first-reply-rescue";
import { PERSON_STOPPED_TURN_NAME, STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { StatusActivityRow } from "./StatusActivityRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rescue: FirstReplyRescue = { botId: "bot-1", threadId: "thread-1", turnId: "turn-1", requestMessageId: "ask-1", instanceId: "opencodeGo", ai: "OpenCode" };
const AT = 50_000;
const row = (payload: FirstReplyRescue = rescue): Message => ({
  id: "m-1", at: AT, role: "bot", kind: "activity", turnId: payload.turnId,
  tool: { name: payload.settled ? "notice: OpenCode answered after a slow start." : "notice: Maus hasn't heard back from OpenCode yet.", ok: true, rescue: payload },
} as Message);
const bot = (busy: boolean, turnStartedAt = AT - 20_000): Bot => ({
  id: "bot-1", threadId: "thread-1", name: "Maus", title: "", description: "", notifications: true, color: "green", unread: false, busy,
  messages: [{ id: "ask-1", at: 1, role: "user", kind: "text", text: "Plan my week" }],
  modelSelection: { instanceId: "opencodeGo", model: "free" }, tasks: [{ threadId: "thread-1", title: "Chat", createdAt: 1, busy, ...(busy ? { turnStartedAt } : {}) }],
} as unknown as Bot);
const available = { state: "available", authenticated: true };
const engine = { instanceId: "opencodeGo", displayName: "OpenCode", driverKind: "opencodeGo", snapshot: available, models: { default: "free", options: [] } } as unknown as InstanceInfo;
const codex = { instanceId: "codex", displayName: "Codex", driverKind: "codex", access: "subscription", snapshot: available, models: { default: "gpt-5.6", options: [{ id: "gpt-5.6", label: "GPT-5.6" }] } } as unknown as InstanceInfo;
const frame = (type: string, turnId: string) => ({ eventId: `e-${turnId}`, provider: "fake", threadId: "thread-1", turnId, createdAt: "", type, ok: true }) as unknown as RuntimeEvent;

let host: HTMLDivElement;
let root: Root;
let dispatch: ReturnType<typeof vi.fn>;
const opened = { header: vi.fn(), panel: vi.fn() };
let headerBot: Bot | null = null;

/** The pickers this chat could draw; Switch AI must reach exactly one of them. */
function Pickers() {
  headerBot = useAiSwitch({ bot: bot(true), threadId: "thread-1", contained: false, dispatch: vi.fn(), setOpen: opened.header }).bot;
  useAiSwitch({ bot: bot(true), threadId: "thread-1", contained: true, dispatch: vi.fn(), setOpen: opened.panel });
  return null;
}
function render(message: Message, options: { busy?: boolean; turnStartedAt?: number; groups?: unknown[]; instances?: InstanceInfo[]; bot?: Partial<Bot>; queued?: boolean } = {}) {
  const value = { state: { bots: [{ ...bot(options.busy ?? true, options.turnStartedAt), ...options.bot }], instances: options.instances ?? [engine], groups: options.groups ?? [], forkPanel: null, pendingQueued: options.queued ? { "thread-1": [{ queueId: "q-1", text: "Wait" }] } : {} }, dispatch,
    refreshInstances: () => Promise.resolve(), refreshModels: () => Promise.resolve() } as never;
  act(() => root.render(createElement(StoreContext.Provider, { value }, createElement(Pickers), createElement(StatusActivityRow, { message }))));
}
const button = (label: string) => Array.from(host.querySelectorAll("button")).find((candidate) => candidate.textContent === label);

beforeEach(() => {
  dispatch = vi.fn();
  api.mockReset().mockResolvedValue({ ok: true });
  session.ownerOrAdmin = true;
  opened.header.mockReset();
  opened.panel.mockReset();
  forgetStops();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  setAdvancedMode(false);
  delete (window as { ogb?: unknown }).ogb;
  resetAiSwitch();
});

describe("first-reply rescue row", () => {
  it("says who is waiting on which AI, as a quiet notice with two ways out", () => {
    render(row());
    expect(host.textContent).toContain("Maus hasn't heard back from OpenCode yet.");
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(button("Switch AI")).toBeDefined();
    expect(button("Connect your subscription")).toBeDefined();
  });

  it("goes away once the AI starts answering", () => {
    render(row({ ...rescue, settled: true }));
    expect(host.textContent).toBe("");
  });

  it("tells an ended turn's notice as history", () => {
    render(row({ ...rescue, over: true }));
    expect(host.textContent).toBe("Maus didn't hear back from OpenCode.");
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });

  it.each([
    ["the chat is idle again", () => render(row(), { busy: false })],
    ["the live frames name another turn", () => { runtimeFrameAction(frame("turn.started", "turn-2")); render(row()); }],
    ["the running turn started after it", () => render(row(), { turnStartedAt: AT + 1 })],
  ])("keeps no live buttons once %s", (_label, show) => {
    show();
    expect(host.textContent).toContain("Maus hasn't heard back from OpenCode yet.");
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });

  it("opens Settings at the AI providers for Connect your subscription", () => {
    render(row());
    act(() => button("Connect your subscription")!.click());
    expect(dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "engines" }]]);
  });

  it("in Simple mode, opens the bot panel's picker for this turn, and leaves the turn running", () => {
    setAdvancedMode(false);
    render(row());
    act(() => button("Switch AI")!.click());
    expect(dispatch.mock.calls).toEqual([[expect.objectContaining({ type: "toggleSettings", open: true, section: "model", botId: "bot-1" })]]);
    expect(opened.panel).toHaveBeenCalledWith(true);
    expect(opened.header).not.toHaveBeenCalled();
  });

  it("in Advanced mode, opens the header's model chip for this turn, and leaves the turn running", () => {
    setAdvancedMode(true);
    render(row());
    act(() => button("Switch AI")!.click());
    expect(dispatch).not.toHaveBeenCalled();
    expect(opened.header).toHaveBeenCalledWith(true);
    expect(opened.panel).not.toHaveBeenCalled();
  });

  it("hands the picker back to the running turn once the row's own turn is over", () => {
    setAdvancedMode(true);
    render(row());
    act(() => button("Switch AI")!.click());
    expect(headerBot!.busy).toBe(false);
    render(row({ ...rescue, over: true }));
    expect(headerBot!.busy).toBe(true);
  });

  it("offers no Switch AI for a remote client in Advanced mode, whose header has no model chip", () => {
    setAdvancedMode(true);
    (window as { ogb?: unknown }).ogb = { remoteClient: { active: true } };
    render(row());
    expect(button("Switch AI")).toBeUndefined();
    expect(button("Connect your subscription")).toBeDefined();
  });

  describe("in a room", () => {
    const inRoom = { ...rescue, groupId: "room-1" };
    const queue = [
      { botId: "bot-1", threadId: "thread-1", state: "running" }, { botId: "bot-2", threadId: "thread-1", state: "queued" },
      { botId: "bot-3", threadId: "thread-1", state: "queued", assignmentId: "job-1" }, { botId: "bot-4", threadId: "thread-2", state: "queued" },
    ];
    const groups = [{ id: "room-1", threadId: "thread-1", busyBotId: "bot-1", working: true, turnStartedAt: AT - 1, queue, messages: bot(false).messages }];
    const claude = { ...codex, instanceId: "claude", displayName: "Claude", driverKind: "claudeAgent" } as unknown as InstanceInfo;

    it.each([["Simple", false], ["Advanced", true]])("in %s mode, picks the quiet bot's new AI on the row, without leaving the room", async (_mode, advanced) => {
      setAdvancedMode(advanced);
      render(row(inRoom), { groups, instances: [engine, codex] });
      expect(button("Switch AI")!.title).toBe("Stop waiting and pick another AI for Maus");
      await act(async () => button("Switch AI")!.click());
      expect(dispatch).not.toHaveBeenCalled();
      expect(api).not.toHaveBeenCalled();
      await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-backup-menu] button")).find((candidate) => candidate.textContent?.includes("GPT-5.6"))!.click());
      expect(api.mock.calls).toEqual([
        ["/api/bots/bot-1/tasks/thread-1", { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "codex", model: "gpt-5.6" }, updateBotDefault: true, checkBeforeStopping: "thread-1" }) }],
        ["/api/groups/room-1/interrupt", { method: "POST", body: JSON.stringify({ threadId: "thread-1", turnId: "turn-1" }) }],
      ]);
    });

    it("leaves out an AI that needs the bot moved to Ask permissions first", async () => {
      render(row(inRoom), { groups, instances: [engine, codex, claude], bot: { approvalMode: "edits" } });
      await act(async () => button("Switch AI")!.click());
      const menu = document.querySelector("[data-backup-menu]")!.textContent;
      expect(menu).toContain("Claude");
      expect(menu).not.toContain("Codex");
    });

    it.each([
      ["no other AI is connected", () => render(row(inRoom), { groups })],
      ["the only other AI is signed out", () => render(row(inRoom), { groups, instances: [engine, { ...codex, snapshot: { ...available, authenticated: false } } as unknown as InstanceInfo] })],
      ["the turn answers no message of the person's", () => render(row({ ...inRoom, requestMessageId: undefined }), { groups, instances: [engine, codex] })],
      ["the person may not change the bot's model", () => { session.ownerOrAdmin = false; render(row(inRoom), { groups, instances: [engine, codex] }); }],
      ["the bot is on Custom approval, which every other AI needs moved to Ask", () => render(row(inRoom), { groups, instances: [engine, codex, claude], bot: { approvalMode: "custom" } })],
      ["the bot auto-accepts edits, which the only other AI cannot do", () => render(row(inRoom), { groups, instances: [engine, codex], bot: { approvalMode: "edits" } })],
      ["the person has said something since", () => render(row(inRoom), { groups: [{ ...groups[0], messages: [...bot(false).messages, { id: "ask-2", at: 2, role: "user", kind: "text", text: "Wait" }] }], instances: [engine, codex] })],
      ["another message of the person's is queued behind the turn", () => render(row(inRoom), { groups, instances: [engine, codex], queued: true })],
      ["part of the message would not go again", () => render(row(inRoom), { groups: [{ ...groups[0], messages: [{ ...bot(false).messages[0]!, attachments: [{ id: "a", name: "a.png" }] }] }], instances: [engine, codex] })],
    ])("offers only Connect your subscription when %s", (_label, show) => {
      show();
      expect(button("Switch AI")).toBeUndefined();
      expect(button("Connect your subscription")).toBeDefined();
    });
  });
});

describe("stopped row", () => {
  it("tells the person they stopped it, in plain grey words", () => {
    act(() => root.render(createElement(CancelledTurnRow, { name: PERSON_STOPPED_TURN_NAME })));
    expect(host.textContent).toBe("You stopped this.");
    act(() => root.render(createElement(CancelledTurnRow, { name: STOPPED_TURN_NAME })));
    expect(host.textContent).toBe("Stopped");
  });
});

describe("a notice that signing in fixes", () => {
  const notice = (name: string, setup?: true): Message => ({ id: "m-2", at: AT, role: "bot", kind: "activity", tool: { name, ok: true, ...(setup ? { setup } : {}) } } as Message);

  it("offers Sign in, which opens the AI settings; other notices offer nothing", () => {
    render(notice("notice: Claude is signed out on the Cloud. Sign in again in Settings → AI to keep using it.", true));
    expect(host.textContent).toContain("Claude is signed out on the Cloud. Sign in again in Settings → AI to keep using it.");
    act(() => button("Sign in")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "engines" });
    render(notice("notice: continuing on Codex while Claude is signed out"));
    expect(button("Sign in")).toBeUndefined();
  });
});
