import { describe, expect, it } from "vitest";

import { createAutomationDestinations, type AutomationDestinationDeps } from "./automation-destinations.ts";
import { CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import type { Routine } from "./routines.ts";

function world(writer: string, cloud = true, earlier: ReturnType<AutomationDestinationDeps["runs"]> = [], choice?: string) {
  const tasks = new Map<string, { threadId: string; title: string; archivedAt?: number }>([["person-chat", { threadId: "person-chat", title: "Person" }], ["hook-chat", { threadId: "hook-chat", title: "Hook · Results" }], ["main", { threadId: "main", title: "Main" }], ["fallback", { threadId: "fallback", title: "Fallback" }]]);
  const opened: Array<[string, string]> = [];
  let made = 0;
  const store = {
    bot: () => ({ id: "bot", mainThreadChoice: choice }),
    createTask: (_botId: string, title: string, ...rest: unknown[]) => { const task = { threadId: `made-${++made}`, title }; tasks.set(task.threadId, task); (rest[6] as ((made: { threadId: string }) => void) | undefined)?.(task); return task; },
    messagesFor: () => [],
    taskByThread: (_botId: string, threadId: string) => tasks.get(threadId),
  } as unknown as AutomationDestinationDeps["store"];
  const destinations = createAutomationDestinations({ store, mainThread: () => (tasks.get("main")?.archivedAt === undefined ? "main" : "fallback"), runs: () => earlier,
    cloud: cloud ? { owner: "owner", opener: () => writer, reportFromOthers: () => false, opened: (threadId, person) => { opened.push([threadId, person]); } } : null });
  return { destinations, opened, tasks };
}
const routine = { id: "r", name: "Daily", botId: "bot", resultsThreadId: "person-chat" } as Routine;

describe("personal routine report destinations", () => {
  const automatic = { ...routine, resultsThreadId: undefined };
  it("finds this bot and routine’s last posted report across quiet and unrelated runs", () => {
    const report = { state: "posted" as const, threadId: "person-chat", messageId: "message" };
    const { destinations } = world("owner", false, [
      { routineId: "r", botId: "bot", report: { state: "quiet" } },
      { routineId: "other", botId: "bot", report: { ...report, threadId: "wrong" } },
      { routineId: "r", botId: "other", report: { ...report, threadId: "wrong" } },
      { routineId: "r", botId: "bot", report },
    ]);
    expect(destinations.routine(automatic, false)).toEqual({ threadId: "person-chat", previous: true });
  });

  it("uses a saved choice first and falls back when the last thread is closed or missing", () => {
    const { destinations, tasks } = world("owner", false);
    const remembered = { ...automatic, lastReportedThreadId: "person-chat" };
    expect(destinations.routine({ ...remembered, resultsThreadId: "hook-chat" }, false)).toEqual({ threadId: "hook-chat" });
    Object.assign(tasks.get("person-chat")!, { closedBy: {} });
    expect(destinations.routine(remembered, false)).toEqual({ threadId: "main", main: true });
    tasks.delete("person-chat");
    expect(destinations.routine(remembered, false)).toEqual({ threadId: "main", main: true });
    expect(destinations.routine(automatic, false)).toEqual({ threadId: "main", main: true });
  });

  it("follows a pinned main thread instead of the chat the routine last used", () => {
    const remembered = { ...automatic, lastReportedThreadId: "person-chat" };
    const { destinations } = world("owner", false, [{ routineId: "r", botId: "bot", report: { state: "posted", threadId: "person-chat", messageId: "message" } }], "main");
    expect(destinations.routine(remembered, false)).toEqual({ threadId: "main", main: true });
    expect(destinations.routine(automatic, false)).toEqual({ threadId: "main", main: true });
  });
  it("follows a pinned main thread even while it is closed, not archived", () => {
    const remembered = { ...automatic, lastReportedThreadId: "person-chat" };
    const { destinations, tasks } = world("owner", false, [{ routineId: "r", botId: "bot", report: { state: "posted", threadId: "person-chat", messageId: "message" } }], "main");
    Object.assign(tasks.get("main")!, { closedBy: {} });
    expect(destinations.routine(remembered, false)).toEqual({ threadId: "main", main: true });
  });
  it("keeps the previous destination once the pinned choice is archived and the resolver falls back elsewhere", () => {
    const remembered = { ...automatic, lastReportedThreadId: "person-chat" };
    const { destinations, tasks } = world("owner", false, [{ routineId: "r", botId: "bot", report: { state: "posted", threadId: "person-chat", messageId: "message" } }], "main");
    Object.assign(tasks.get("main")!, { archivedAt: 5 });
    expect(destinations.routine(remembered, false)).toEqual({ threadId: "person-chat", previous: true });
    expect(destinations.routine(automatic, false), "known from the run history").toEqual({ threadId: "person-chat", previous: true });
    expect(destinations.routine({ ...automatic, id: "never-ran" }, false)).toEqual({ threadId: "fallback", main: true });
  });
});

describe("where an automation reports on a Cloud", () => {
  it("keeps the chat a person's routine chose", () => {
    expect(world("p_someone").destinations.routine(routine, false)).toEqual({ threadId: "person-chat" });
  });

  it("gives a routine outside work wrote a chat of its own, whatever chat it names", () => {
    const w = world(CLOUD_OUTSIDE_KEY);
    expect(w.destinations.routine(routine, false)).toEqual({ threadId: "made-1" });
    expect(w.opened).toEqual([["made-1", CLOUD_OUTSIDE_KEY]]);
  });

  it("gives an event a chat of its own", () => {
    expect(world("owner").destinations.event({ webhookId: "w", webhookName: "Hook", botId: "bot" })).toBe("made-1");
  });
});

describe("where an outside event reports on a desktop or self-hosted home", () => {
  const event = { webhookId: "w", webhookName: "Hook", botId: "bot" };

  it("opens a chat of its own instead of piling into the main chat", () => {
    const w = world("owner", false);
    expect(w.destinations.event(event)).toBe("made-1");
    expect(w.tasks.get("made-1")).toMatchObject({ title: "Hook · Results" });
  });

  it("keeps using that chat for the webhook's later runs", () => {
    const w = world("owner", false, [{ routineId: "w", webhookId: "w", botId: "bot", resultsThreadId: "hook-chat" }]);
    expect(w.destinations.event(event)).toBe("hook-chat");
  });

  it("moves off a person's chat that an older run reported into", () => {
    const w = world("owner", false, [{ routineId: "w", webhookId: "w", botId: "bot", resultsThreadId: "person-chat" }]);
    expect(w.destinations.event(event)).toBe("made-1");
  });
});
