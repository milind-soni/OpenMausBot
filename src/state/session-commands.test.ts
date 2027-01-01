// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events";
import { publishMissedFrames } from "@/lib/live-events";
import { responseSessionCommands } from "@/lib/use-slash-skills";
import {
  forgetSessionCommands,
  hydrateSessionCommands,
  noteSessionCommandsEvent,
  resetSessionCommands,
  sessionCommandsEpoch,
  sessionCommandsFor,
  useSessionCommands,
} from "./session-commands";

const eventBase = (threadId: string, providerInstanceId: string | null = "ag-1") => ({
  eventId: "e-1",
  provider: "antigravity",
  ...(providerInstanceId !== null ? { providerInstanceId } : {}),
  threadId,
  createdAt: "2026-12-19T21:00:00.000Z",
});

afterEach(() => {
  resetSessionCommands();
});

describe("session-commands external store", () => {
  it("tracks live session.commands, never clears on session.started, and clears on session.exited or instance mismatch", () => {
    const cmds: SessionSlashCommand[] = [
      { name: "boost", description: "Deep reasoning", input: { hint: "task" } },
      { name: "run-workflow", description: "Run workflow" },
    ];
    noteSessionCommandsEvent({ ...eventBase("t-1", "ag-1"), type: "session.commands", commands: cmds } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(cmds);
    expect(sessionCommandsFor("t-1", "claude-1")).toEqual([]);

    // session.started must NEVER clear previously advertised commands.
    noteSessionCommandsEvent({ ...eventBase("t-1", "ag-1"), type: "session.started", sessionId: "s-1" } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(cmds);

    // session.exited clears commands.
    noteSessionCommandsEvent({ ...eventBase("t-1", "ag-1"), type: "session.exited", reason: "idle" } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);
  });

  it("discards stale in-flight HTTP hydration after live session.commands or session.exited", () => {
    const hydrated: SessionSlashCommand[] = [{ name: "plan", description: "From reload" }];
    const live: SessionSlashCommand[] = [{ name: "boost", description: "From live stream" }];

    const epochBeforeHydrate = sessionCommandsEpoch("t-1", "ag-1");
    hydrateSessionCommands("t-1", "ag-1", hydrated, epochBeforeHydrate);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(hydrated);

    // In-flight HTTP started before live session.commands must not overwrite live commands.
    const epochBeforeLive = sessionCommandsEpoch("t-1", "ag-1");
    noteSessionCommandsEvent({ ...eventBase("t-1", "ag-1"), type: "session.commands", commands: live } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(live);
    hydrateSessionCommands("t-1", "ag-1", hydrated, epochBeforeLive);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(live);

    // In-flight HTTP started before session.exited must not resurrect cleared commands.
    const epochBeforeExit = sessionCommandsEpoch("t-1", "ag-1");
    noteSessionCommandsEvent({ ...eventBase("t-1", "ag-1"), type: "session.exited", reason: "idle" } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);
    hydrateSessionCommands("t-1", "ag-1", live, epochBeforeExit);
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);

    // Even when no commands were cached yet, session.exited invalidates an in-flight HTTP read.
    const coldEpoch = sessionCommandsEpoch("t-cold", "ag-1");
    noteSessionCommandsEvent({ ...eventBase("t-cold", "ag-1"), type: "session.exited", reason: "idle" } as RuntimeEvent);
    hydrateSessionCommands("t-cold", "ag-1", live, coldEpoch);
    expect(sessionCommandsFor("t-cold", "ag-1")).toEqual([]);
  });

  it("clears live commands on publishMissedFrames and allows fresh HTTP re-sync afterwards", () => {
    const beforeGap: SessionSlashCommand[] = [{ name: "boost", description: "Before gap" }];
    const afterGap: SessionSlashCommand[] = [{ name: "plan", description: "After gap" }];

    noteSessionCommandsEvent({ ...eventBase("t-1", "ag-1"), type: "session.commands", commands: beforeGap } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(beforeGap);

    const preGapEpoch = sessionCommandsEpoch("t-1", "ag-1");
    publishMissedFrames();
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);

    // A pre-gap in-flight HTTP response is discarded.
    hydrateSessionCommands("t-1", "ag-1", beforeGap, preGapEpoch);
    expect(sessionCommandsFor("t-1", "ag-1")).toEqual([]);

    // A post-gap HTTP hydration with the new epoch re-syncs cleanly.
    const postGapEpoch = sessionCommandsEpoch("t-1", "ag-1");
    expect(postGapEpoch).toBeGreaterThan(preGapEpoch);
    hydrateSessionCommands("t-1", "ag-1", afterGap, postGapEpoch);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(afterGap);

    // Direct forgetSessionCommands also invalidates untouched threads' in-flight epochs.
    const untouchedEpoch = sessionCommandsEpoch("t-new", "ag-1");
    forgetSessionCommands();
    hydrateSessionCommands("t-new", "ag-1", afterGap, untouchedEpoch);
    expect(sessionCommandsFor("t-new", "ag-1")).toEqual([]);
  });

  it("scopes commands and invalidation epochs by both threadId and providerInstanceId", () => {
    const engineACmds: SessionSlashCommand[] = [{ name: "boost", description: "Engine A" }];
    const engineBCmds: SessionSlashCommand[] = [{ name: "review", description: "Engine B" }];
    const hydratedB: SessionSlashCommand[] = [{ name: "plan", description: "Hydrated B" }];

    // An in-flight hydration for engine B survives nonempty and exit events from engine A.
    const coldEpochB = sessionCommandsEpoch("t-1", "engine-b");
    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-a"), type: "session.commands", commands: engineACmds } as RuntimeEvent);
    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-a"), type: "session.exited", reason: "idle" } as RuntimeEvent);
    expect(sessionCommandsEpoch("t-1", "engine-b")).toBe(coldEpochB);
    hydrateSessionCommands("t-1", "engine-b", hydratedB, coldEpochB);
    expect(sessionCommandsFor("t-1", "engine-b")).toBe(hydratedB);

    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-b"), type: "session.commands", commands: engineBCmds } as RuntimeEvent);
    const epochB = sessionCommandsEpoch("t-1", "engine-b");

    // Nonempty update from idle engine A retains both instances without overwriting engine B or bumping its epoch.
    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-a"), type: "session.commands", commands: engineACmds } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "engine-a")).toBe(engineACmds);
    expect(sessionCommandsFor("t-1", "engine-b")).toBe(engineBCmds);
    expect(sessionCommandsEpoch("t-1", "engine-b")).toBe(epochB);

    // Teardown of previous engine A wipes only engine A and preserves engine B and its epoch.
    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-a"), type: "session.exited", reason: "switched" } as RuntimeEvent);
    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-a"), type: "session.commands", commands: [] } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "engine-a")).toEqual([]);
    expect(sessionCommandsFor("t-1", "engine-b")).toBe(engineBCmds);
    expect(sessionCommandsEpoch("t-1", "engine-b")).toBe(epochB);

    // Matching instance exit clears engine B.
    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-b"), type: "session.exited", reason: "idle" } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "engine-b")).toEqual([]);

    // Unscoped session.exited (no providerInstanceId) clears every instance and invalidates every instance epoch on that thread.
    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-a"), type: "session.commands", commands: engineACmds } as RuntimeEvent);
    noteSessionCommandsEvent({ ...eventBase("t-1", "engine-b"), type: "session.commands", commands: engineBCmds } as RuntimeEvent);
    const preUnscopedA = sessionCommandsEpoch("t-1", "engine-a");
    const preUnscopedB = sessionCommandsEpoch("t-1", "engine-b");
    noteSessionCommandsEvent({ ...eventBase("t-1", null), type: "session.exited", reason: "shutdown" } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "engine-a")).toEqual([]);
    expect(sessionCommandsFor("t-1", "engine-b")).toEqual([]);
    expect(sessionCommandsEpoch("t-1", "engine-a")).toBeGreaterThan(preUnscopedA);
    expect(sessionCommandsEpoch("t-1", "engine-b")).toBeGreaterThan(preUnscopedB);
  });

  it("caps cached thread entries at 500 by evicting the oldest entries and notifying subscribers", () => {
    let observed: readonly SessionSlashCommand[] = [];
    function Subscriber() {
      observed = useSessionCommands("t-0", "ag-1");
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      flushSync(() => {
        noteSessionCommandsEvent({
          ...eventBase("t-0", "ag-1"),
          type: "session.commands",
          commands: [{ name: "cmd-0", description: "Command 0" }],
        } as RuntimeEvent);
        root.render(createElement(Subscriber));
      });
      expect(observed).toEqual([{ name: "cmd-0", description: "Command 0" }]);

      flushSync(() => {
        for (let i = 1; i < 505; i++) {
          noteSessionCommandsEvent({
            ...eventBase(`t-${i}`, "ag-1"),
            type: "session.commands",
            commands: [{ name: `cmd-${i}`, description: `Command ${i}` }],
          } as RuntimeEvent);
        }
      });
      expect(observed).toEqual([]);
      expect(sessionCommandsFor("t-0", "ag-1")).toEqual([]);
      expect(sessionCommandsFor("t-4", "ag-1")).toEqual([]);
      expect(sessionCommandsFor("t-5", "ag-1")).toEqual([{ name: "cmd-5", description: "Command 5" }]);
      expect(sessionCommandsFor("t-504", "ag-1")).toEqual([{ name: "cmd-504", description: "Command 504" }]);
    } finally {
      flushSync(() => root.unmount());
      container.remove();
    }
  });

  it("keeps evicted thread epochs monotonic so pre-bump hydration is still rejected", () => {
    const stale: SessionSlashCommand[] = [{ name: "stale", description: "Before exit" }];
    const fresh: SessionSlashCommand[] = [{ name: "fresh", description: "After eviction" }];

    const preBumpEpoch = sessionCommandsEpoch("t-evicted", "ag-1");
    noteSessionCommandsEvent({ ...eventBase("t-evicted", "ag-1"), type: "session.exited", reason: "idle" } as RuntimeEvent);
    const bumpedEpoch = sessionCommandsEpoch("t-evicted", "ag-1");
    expect(bumpedEpoch).toBeGreaterThan(preBumpEpoch);

    // Evict t-evicted from the 500-entry epochs map via activity on 505 other threads.
    for (let i = 0; i < 505; i++) {
      noteSessionCommandsEvent({
        ...eventBase(`t-other-${i}`, "ag-1"),
        type: "session.commands",
        commands: [{ name: `cmd-${i}`, description: `Command ${i}` }],
      } as RuntimeEvent);
    }

    const postEvictEpoch = sessionCommandsEpoch("t-evicted", "ag-1");
    expect(postEvictEpoch).toBeGreaterThanOrEqual(bumpedEpoch);

    // Stale pre-bump hydration must still be rejected after eviction.
    expect(hydrateSessionCommands("t-evicted", "ag-1", stale, preBumpEpoch)).toBe("evicted");
    expect(sessionCommandsFor("t-evicted", "ag-1")).toEqual([]);

    // Fresh hydration captured at the post-eviction epoch succeeds cleanly.
    expect(hydrateSessionCommands("t-evicted", "ag-1", fresh, postEvictEpoch)).toBe("applied");
    expect(sessionCommandsFor("t-evicted", "ag-1")).toBe(fresh);
  });

  it("distinguishes LRU epoch eviction from local invalidation and global missed-frame forget", () => {
    const fresh: SessionSlashCommand[] = [{ name: "boost", description: "Fresh commands" }];
    const unrelatedEpoch = sessionCommandsEpoch("t-unrelated", "ag-1");

    for (let i = 0; i < 505; i++) {
      noteSessionCommandsEvent({
        ...eventBase(`t-churn-${i}`, "ag-1"),
        type: "session.commands",
        commands: [{ name: `cmd-${i}`, description: `Command ${i}` }],
      } as RuntimeEvent);
    }

    expect(hydrateSessionCommands("t-unrelated", "ag-1", fresh, unrelatedEpoch)).toBe("evicted");
    expect(sessionCommandsFor("t-unrelated", "ag-1")).toEqual([]);

    const retryEpoch = sessionCommandsEpoch("t-unrelated", "ag-1");
    expect(hydrateSessionCommands("t-unrelated", "ag-1", fresh, retryEpoch)).toBe("applied");
    expect(sessionCommandsFor("t-unrelated", "ag-1")).toBe(fresh);

    const beforeExit = sessionCommandsEpoch("t-unrelated", "ag-1");
    noteSessionCommandsEvent({ ...eventBase("t-unrelated", "ag-1"), type: "session.exited", reason: "idle" } as RuntimeEvent);
    expect(hydrateSessionCommands("t-unrelated", "ag-1", fresh, beforeExit)).toBe("stale");

    const beforeForget = sessionCommandsEpoch("t-unrelated", "ag-1");
    forgetSessionCommands();
    expect(hydrateSessionCommands("t-unrelated", "ag-1", fresh, beforeForget)).toBe("stale");
  });

  it("maintains snapshot reference stability when identical commands arrive", () => {
    const first: SessionSlashCommand[] = [{ name: "plan", description: "Plan" }];
    noteSessionCommandsEvent({ ...eventBase("t-1", "ag-1"), type: "session.commands", commands: first } as RuntimeEvent);
    const snap1 = sessionCommandsFor("t-1", "ag-1");

    noteSessionCommandsEvent({
      ...eventBase("t-1", "ag-1"),
      type: "session.commands",
      commands: [{ name: "plan", description: "Plan" }],
    } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(snap1);
  });

  it("parses valid sessionCommands payloads and ignores absent or malformed entries", () => {
    expect(responseSessionCommands(undefined)).toBeNull();
    expect(responseSessionCommands({ skills: [] })).toBeNull();
    expect(responseSessionCommands({
      sessionCommands: [
        { name: "boost", description: "Deep", input: { hint: "task" } },
        { name: "plan", description: "Plan" },
        { name: "", description: "bad" },
        "not-an-object",
      ],
    })).toEqual([
      { name: "boost", description: "Deep", input: { hint: "task" } },
      { name: "plan", description: "Plan" },
    ]);
  });
});
