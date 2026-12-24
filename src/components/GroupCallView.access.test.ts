// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";

const start = vi.hoisted(() => vi.fn(async () => {}));
let settle: (answer: string) => void = () => {};
window.ogb = {
  platform: "darwin", speechStart: async () => {}, speechStop: async () => {}, onSpeechTranscript: () => () => {}, onSpeechEnd: () => () => {},
  meetingAccess: () => new Promise((resolve) => { settle = resolve as typeof settle; }),
} as unknown as typeof window.ogb;
vi.mock("@/lib/meeting", async (original) => ({ ...await original<typeof import("@/lib/meeting")>(), startMeeting: start }));
vi.mock("./CallView", async (original) => ({
  ...await original<typeof import("./CallView")>(),
  CallTargetButton: ({ startTurns }: { startTurns(): void }) => createElement("button", { "data-call": "", onClick: startTurns }),
}));

const { GroupCallButton } = await import("./GroupCallView");
const { BotEditorStore, initialState } = await import("@/state/store");

const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch planning", memberIds: ["ada"],
  defaultResponder: { kind: "member", botId: "ada" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
};
const members: Bot[] = [];
const value = { state: { ...initialState, groups: [room] }, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
const dialog = () => document.querySelector<HTMLDialogElement>("dialog");
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  start.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(GroupCallButton, { group: room, members }) })));
  flushSync(() => container.querySelector<HTMLButtonElement>("[data-call]")!.click());
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it("asks for the microphone in a modal window that Escape closes, and then starts nothing", async () => {
  await vi.waitFor(() => expect(dialog()?.open).toBe(true));
  flushSync(() => dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })));
  expect(dialog()).toBeNull();
  settle("ready");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(start).not.toHaveBeenCalled();
});

it("starts the meeting once access is there", async () => {
  await vi.waitFor(() => expect(dialog()?.open).toBe(true));
  settle("ready");
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(dialog()).toBeNull();
});
