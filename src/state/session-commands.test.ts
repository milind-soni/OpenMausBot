import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events";
import { responseSessionCommands } from "@/lib/use-slash-skills";
import {
  hydrateSessionCommands,
  noteSessionCommandsEvent,
  resetSessionCommands,
  sessionCommandsFor,
} from "./session-commands";

const eventBase = (threadId: string, providerInstanceId = "ag-1") => ({
  eventId: "e-1",
  provider: "antigravity",
  providerInstanceId,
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

  it("hydrates from HTTP response without overwriting a newer live entry for the same instance", () => {
    const hydrated: SessionSlashCommand[] = [{ name: "plan", description: "From reload" }];
    const live: SessionSlashCommand[] = [{ name: "boost", description: "From live stream" }];

    hydrateSessionCommands("t-1", "ag-1", hydrated);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(hydrated);

    noteSessionCommandsEvent({ ...eventBase("t-1", "ag-1"), type: "session.commands", commands: live } as RuntimeEvent);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(live);

    // Stale HTTP response arriving after live event must not clobber live commands.
    hydrateSessionCommands("t-1", "ag-1", hydrated);
    expect(sessionCommandsFor("t-1", "ag-1")).toBe(live);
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
