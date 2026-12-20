// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events";

const apiMock = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ api: apiMock }));

import { publishMissedFrames } from "./live-events";
import { useSlashSkills } from "./use-slash-skills";
import { noteSessionCommandsEvent, resetSessionCommands, sessionCommandsFor } from "@/state/session-commands";

function Harness({ botIds, threadId, active, instanceId }: {
  botIds: readonly string[];
  threadId: string;
  active: boolean;
  instanceId?: string;
}) {
  useSlashSkills(botIds, threadId, active, instanceId);
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe("useSlashSkills session command hydration races", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetSessionCommands();
    apiMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    resetSessionCommands();
  });

  it("discards an in-flight /skills response when session.exited arrives before it resolves", async () => {
    const stale: SessionSlashCommand[] = [{ name: "boost", description: "Stale before exit" }];
    noteSessionCommandsEvent({
      eventId: "e-1",
      provider: "antigravity",
      providerInstanceId: "ag-1",
      threadId: "t-1",
      createdAt: "2026-12-19T22:00:00.000Z",
      type: "session.commands",
      commands: stale,
    } as RuntimeEvent);

    const inflight = deferred<{ skills: []; sessionCommands: SessionSlashCommand[] }>();
    apiMock.mockReturnValueOnce(inflight.promise);

    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "ag-1" }));
    });
    expect(apiMock).toHaveBeenCalledWith("/api/bots/bot-1/skills?threadId=t-1");

    // Live session.exited arrives while the HTTP request is still in-flight.
    noteSessionCommandsEvent({
      eventId: "e-2",
      provider: "antigravity",
      providerInstanceId: "ag-1",
      threadId: "t-1",
      createdAt: "2026-12-19T22:00:01.000Z",
      type: "session.exited",
      reason: "idle",
    } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);

    inflight.resolve({ skills: [], sessionCommands: stale });
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);
  });

  it("re-syncs cleanly from HTTP after publishMissedFrames clears live commands", async () => {
    const beforeGap: SessionSlashCommand[] = [{ name: "boost", description: "Old" }];
    const afterGap: SessionSlashCommand[] = [{ name: "plan", description: "Fresh after gap" }];

    noteSessionCommandsEvent({
      eventId: "e-1",
      provider: "antigravity",
      providerInstanceId: "ag-1",
      threadId: "t-1",
      createdAt: "2026-12-19T22:00:00.000Z",
      type: "session.commands",
      commands: beforeGap,
    } as RuntimeEvent);

    const preGap = deferred<{ skills: []; sessionCommands: SessionSlashCommand[] }>();
    apiMock.mockReturnValueOnce(preGap.promise);
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "ag-1" }));
    });

    publishMissedFrames();
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);

    // Pre-gap response resolves late and must be ignored.
    preGap.resolve({ skills: [], sessionCommands: beforeGap });
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);

    // Closing and reopening the slash menu fetches at the new epoch and hydrates.
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: false, instanceId: "ag-1" }));
    });
    apiMock.mockResolvedValueOnce({ skills: [], sessionCommands: afterGap });
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "ag-1" }));
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionCommandsFor("t-1", "ag-1")).toEqual(afterGap);
  });
});
