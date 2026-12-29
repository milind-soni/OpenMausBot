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

    const inflight = deferred<{ skills: []; sessionCommands: SessionSlashCommand[]; sessionCommandsInstanceId: string }>();
    apiMock.mockReturnValueOnce(inflight.promise);

    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "ag-1" }));
    });
    expect(apiMock).toHaveBeenCalledWith("/api/bots/bot-1/skills?threadId=t-1&instanceId=ag-1");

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

    inflight.resolve({ skills: [], sessionCommands: stale, sessionCommandsInstanceId: "ag-1" });
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);
  });

  it("hydrates only when sessionCommandsInstanceId matches and preserves empty-list clearing for matching instances", async () => {
    const engineACmds: SessionSlashCommand[] = [{ name: "boost", description: "From A" }];
    const engineBCmds: SessionSlashCommand[] = [{ name: "plan", description: "From B" }];

    noteSessionCommandsEvent({
      eventId: "e-a",
      provider: "antigravity",
      providerInstanceId: "engine-a",
      threadId: "t-1",
      createdAt: "2026-12-19T22:00:00.000Z",
      type: "session.commands",
      commands: engineACmds,
    } as RuntimeEvent);

    // Mismatched instanceId in response must not store engine A's commands under engine B.
    apiMock.mockResolvedValueOnce({
      skills: [],
      sessionCommands: engineACmds,
      sessionCommandsInstanceId: "engine-a",
    });
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "engine-b" }));
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionCommandsFor("t-1", "engine-b")).toEqual([]);
    expect(sessionCommandsFor("t-1", "engine-a")).toEqual(engineACmds);

    // Missing sessionCommandsInstanceId is also ignored.
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: false, instanceId: "engine-b" }));
    });
    apiMock.mockResolvedValueOnce({ skills: [], sessionCommands: engineBCmds });
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "engine-b" }));
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionCommandsFor("t-1", "engine-b")).toEqual([]);

    // Matching instanceId hydrates commands and empty-list response clears only that matching instance.
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: false, instanceId: "engine-b" }));
    });
    apiMock.mockResolvedValueOnce({
      skills: [],
      sessionCommands: engineBCmds,
      sessionCommandsInstanceId: "engine-b",
    });
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "engine-b" }));
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionCommandsFor("t-1", "engine-b")).toEqual(engineBCmds);

    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: false, instanceId: "engine-b" }));
    });
    apiMock.mockResolvedValueOnce({
      skills: [],
      sessionCommands: [],
      sessionCommandsInstanceId: "engine-b",
    });
    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "engine-b" }));
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionCommandsFor("t-1", "engine-b")).toEqual([]);
    expect(sessionCommandsFor("t-1", "engine-a")).toEqual(engineACmds);
  });

  it("re-fetches immediately after publishMissedFrames while the menu stays open and ignores pre-gap responses", async () => {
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

    const preGap = deferred<{ skills: []; sessionCommands: SessionSlashCommand[]; sessionCommandsInstanceId: string }>();
    const postGap = deferred<{ skills: []; sessionCommands: SessionSlashCommand[]; sessionCommandsInstanceId: string }>();
    apiMock.mockReturnValueOnce(preGap.promise).mockReturnValueOnce(postGap.promise);

    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-1", active: true, instanceId: "ag-1" }));
    });
    expect(apiMock).toHaveBeenCalledTimes(1);

    // Missed frames happen while active stays true: menu must trigger a fresh fetch immediately.
    flushSync(() => {
      publishMissedFrames();
    });
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);
    expect(apiMock).toHaveBeenCalledTimes(2);

    // Pre-gap response resolves late and must be ignored.
    preGap.resolve({ skills: [], sessionCommands: beforeGap, sessionCommandsInstanceId: "ag-1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);

    // Post-gap response resolves at the new epoch and populates commands without closing the menu.
    postGap.resolve({ skills: [], sessionCommands: afterGap, sessionCommandsInstanceId: "ag-1" });
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionCommandsFor("t-1", "ag-1")).toEqual(afterGap);
  });

  it("retries once after unrelated 500-scope LRU epoch eviction while still rejecting stale evicted scopes", async () => {
    const unrelatedCmds: SessionSlashCommand[] = [{ name: "boost", description: "Unrelated commands" }];
    const staleCmds: SessionSlashCommand[] = [{ name: "stale", description: "Before exit" }];

    const firstFetch = deferred<{ skills: []; sessionCommands: SessionSlashCommand[]; sessionCommandsInstanceId: string }>();
    const retryFetch = deferred<{ skills: []; sessionCommands: SessionSlashCommand[]; sessionCommandsInstanceId: string }>();
    apiMock.mockReturnValueOnce(firstFetch.promise).mockReturnValueOnce(retryFetch.promise);

    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-unrelated", active: true, instanceId: "ag-1" }));
    });
    expect(apiMock).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 505; i++) {
      noteSessionCommandsEvent({
        eventId: `e-churn-${i}`,
        provider: "antigravity",
        providerInstanceId: "ag-1",
        threadId: `t-churn-${i}`,
        createdAt: "2026-12-19T22:00:00.000Z",
        type: "session.commands",
        commands: [{ name: `cmd-${i}`, description: `Command ${i}` }],
      } as RuntimeEvent);
    }

    const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    firstFetch.resolve({ skills: [], sessionCommands: unrelatedCmds, sessionCommandsInstanceId: "ag-1" });
    await flushPromises();

    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(sessionCommandsFor("t-unrelated", "ag-1")).toEqual([]);

    retryFetch.resolve({ skills: [], sessionCommands: unrelatedCmds, sessionCommandsInstanceId: "ag-1" });
    await flushPromises();

    expect(sessionCommandsFor("t-unrelated", "ag-1")).toEqual(unrelatedCmds);

    const evictedFirst = deferred<{ skills: []; sessionCommands: SessionSlashCommand[]; sessionCommandsInstanceId: string }>();
    const evictedRetry = deferred<{ skills: []; sessionCommands: SessionSlashCommand[]; sessionCommandsInstanceId: string }>();
    apiMock.mockReturnValueOnce(evictedFirst.promise).mockReturnValueOnce(evictedRetry.promise);

    flushSync(() => {
      root.render(createElement(Harness, { botIds: ["bot-1"], threadId: "t-evicted", active: true, instanceId: "ag-1" }));
    });
    noteSessionCommandsEvent({
      eventId: "e-evicted-exit",
      provider: "antigravity",
      providerInstanceId: "ag-1",
      threadId: "t-evicted",
      createdAt: "2026-12-19T22:00:01.000Z",
      type: "session.exited",
      reason: "idle",
    } as RuntimeEvent);
    for (let i = 505; i < 1015; i++) {
      noteSessionCommandsEvent({
        eventId: `e-churn-${i}`,
        provider: "antigravity",
        providerInstanceId: "ag-1",
        threadId: `t-churn-${i}`,
        createdAt: "2026-12-19T22:00:02.000Z",
        type: "session.commands",
        commands: [{ name: `cmd-${i}`, description: `Command ${i}` }],
      } as RuntimeEvent);
    }

    evictedFirst.resolve({ skills: [], sessionCommands: staleCmds, sessionCommandsInstanceId: "ag-1" });
    await flushPromises();
    expect(sessionCommandsFor("t-evicted", "ag-1")).toEqual([]);

    evictedRetry.resolve({ skills: [], sessionCommands: [], sessionCommandsInstanceId: "ag-1" });
    await flushPromises();
    expect(sessionCommandsFor("t-evicted", "ag-1")).toEqual([]);
  });
});
