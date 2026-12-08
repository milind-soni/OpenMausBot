// @vitest-environment happy-dom
// Queued image messages on an engine without steerImages fall back to Stop and send in 1:1 chat and stay queued in rooms.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";

const TEXT_STEER_ENGINE = "engine-text-steer-only";
const IMAGE_STEER_ENGINE = "engine-image-steer";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  bot: null as Bot | null,
  group: null as Group | null,
  pendingQueued: {} as Record<string, Array<{ queueId: string; text: string; blockedBy?: "images" }>>,
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        bots: [directBot(TEXT_STEER_ENGINE), directBot(IMAGE_STEER_ENGINE)],
        groups: fixture.group ? [fixture.group] : [],
        pendingQueued: fixture.pendingQueued,
        instances: [
          { instanceId: TEXT_STEER_ENGINE, driverKind: "acp", displayName: "OpenCode", capabilities: { queueing: true, steerImages: false } },
          { instanceId: IMAGE_STEER_ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { queueing: true, steerImages: true } },
        ],
      },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));

import { Composer } from "./Composer";

function directBot(instanceId: string): Bot {
  return {
    id: `bot-${instanceId}`,
    threadId: "thread-1",
    name: "Atlas",
    title: "",
    description: "",
    color: "purple",
    notifications: false,
    unread: false,
    busy: true,
    messages: [],
    approvalMode: "ask",
    modelSelection: { instanceId, model: "fake" },
  };
}

function makeRoom(busyBotId: string): Group {
  return {
    id: "room-1",
    threadId: "room-thread",
    name: "Design room",
    memberIds: [`bot-${TEXT_STEER_ENGINE}`, `bot-${IMAGE_STEER_ENGINE}`],
    defaultResponder: { kind: "member", botId: `bot-${TEXT_STEER_ENGINE}` },
    bulletin: "",
    unread: false,
    createdAt: 1,
    setupCompletedAt: 1,
    messages: [],
    working: true,
    busyBotId,
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  fixture.bot = null;
  fixture.group = null;
  fixture.pendingQueued = {};
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const IMAGE_MSG = 'see this\n\n<attached-image path="/tmp/shot.png" name="shot.png" />';

describe("queued messages with images", () => {
  it("offers Stop and send and interrupts the 1:1 turn when the engine cannot steer images", () => {
    const bot = directBot(TEXT_STEER_ENGINE);
    fixture.pendingQueued = { [bot.threadId]: [{ queueId: "q-img", text: IMAGE_MSG }] };
    flushSync(() => root.render(createElement(Composer, { bot })));

    const stopAndSend = [...container.querySelectorAll("button")].find((button) => button.textContent === "Stop and send");
    expect(stopAndSend).toBeDefined();
    expect(container.textContent).not.toMatch(/\bSteer\b/);

    flushSync(() => stopAndSend!.click());
    expect(fixture.dispatch.mock.calls.map(([a]) => (a as { type: string }).type)).toEqual(["interrupt"]);
  });

  it("offers Stop and send all in 1:1 chat when any queued message is blocked by images", () => {
    const bot = directBot(TEXT_STEER_ENGINE);
    fixture.pendingQueued = {
      [bot.threadId]: [
        { queueId: "q-text", text: "first plain note" },
        { queueId: "q-img", text: IMAGE_MSG, blockedBy: "images" },
      ],
    };
    flushSync(() => root.render(createElement(Composer, { bot })));

    const stopAndSendAll = [...container.querySelectorAll("button")].find((button) => button.textContent === "Stop and send all");
    expect(stopAndSendAll).toBeDefined();
    flushSync(() => stopAndSendAll!.click());
    expect(fixture.dispatch.mock.calls.map(([a]) => (a as { type: string }).type)).toEqual(["interrupt"]);
  });

  it("keeps live Steer in 1:1 chat when the engine supports steerImages and no server image block exists", () => {
    const bot = directBot(IMAGE_STEER_ENGINE);
    fixture.pendingQueued = { [bot.threadId]: [{ queueId: "q-img", text: IMAGE_MSG }] };
    flushSync(() => root.render(createElement(Composer, { bot })));

    const steerBtn = [...container.querySelectorAll("button")].find((button) => button.textContent === "Steer");
    expect(steerBtn).toBeDefined();
    flushSync(() => steerBtn!.click());
    expect(fixture.dispatch.mock.calls.map(([a]) => (a as { type: string }).type)).toEqual(["steerQueued"]);
  });

  it("keeps a room queued image message held with a persistent note and never interrupts the room", () => {
    const room = makeRoom(`bot-${TEXT_STEER_ENGINE}`);
    fixture.group = room;
    fixture.pendingQueued = { [room.threadId]: [{ queueId: "q-room-img", text: IMAGE_MSG }] };
    flushSync(() => root.render(createElement(Composer, {
      group: room,
      members: [directBot(TEXT_STEER_ENGINE), directBot(IMAGE_STEER_ENGINE)],
    })));

    expect(container.textContent).not.toContain("Stop and send");
    expect(container.textContent).not.toMatch(/\bSteer\b/);
    expect(container.textContent).toContain("Pictures can't be steered into this bot's running turn.");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});
