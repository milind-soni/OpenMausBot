import { expect, it } from "vitest";

import type { Notification } from "../notify.ts";
import type { RoutineRun } from "../routines.ts";
import type { Message } from "../store.ts";
import { createGoalCards } from "./goal-cards.ts";

const scout = { id: "scout", name: "Scout", color: "blue" as const };

function finished(detail: string, triggerSource: RoutineRun["triggerSource"] = "schedule"): Notification {
  const lines: Message[] = [];
  const sent: Array<Notification | null> = [];
  const goals = createGoalCards({
    store: {
      appendMessage: (_threadId: string, message: Omit<Message, "id" | "at">) => { const full = { id: "m1", at: 1, ...message } as Message; lines.push(full); return full; },
      bot: () => scout,
      messagesFor: () => lines,
      patchMessage: () => lines[0]!,
    } as never,
    routines: () => ({ finishGoalRun: () => ({ botId: scout.id, routineName: "Brief", status: "completed", manual: false, triggerSource, pushLine: "Morning brief is ready" }) as RoutineRun }),
    notify: (notification) => { sent.push(notification); },
    routineSourceOwner: () => null,
    routineSourceThread: () => null,
  });
  goals.finish("room", goals.start("room", scout, "Write the brief", "run-1"), "completed", detail, () => true);
  return sent[0]!;
}

it("sends a finished goal as a routine report with the person's line", () => {
  expect(finished("The brief is written.")).toMatchObject({ kind: "done", routine: true, pushLine: "Morning brief is ready" });
  expect(finished("The brief is written.", "manual")).not.toHaveProperty("routine");
});

it("leaves the person's line out when the goal ends on a question, however long the text before it", () => {
  expect(finished("NEEDS INPUT: Which edition?")).not.toHaveProperty("pushLine");
  expect(finished(`${"Written. ".repeat(80)}\nNEEDS INPUT: Which edition?`)).not.toHaveProperty("pushLine");
});

it("rewrites a working card's goal text", () => {
  const lines: Message[] = [];
  const goals = createGoalCards({
    store: {
      appendMessage: (_threadId: string, message: Omit<Message, "id" | "at">) => { const full = { id: "m1", at: 1, ...message } as Message; lines.push(full); return full; },
      bot: () => scout,
      messagesFor: () => lines,
      patchMessage: (_threadId: string, id: string, patch: Partial<Message>) => { Object.assign(lines.find((line) => line.id === id)!, patch); return lines[0]!; },
    } as never,
    routines: () => null,
    notify: () => {},
    routineSourceOwner: () => null,
    routineSourceThread: () => null,
  });
  const run = goals.start("chat", scout, "Write the brief", "run-1");
  run.goal = "Ship the brief";
  goals.retitle("chat", run);
  expect(lines[0]?.goalRun?.goal).toBe("Ship the brief");
});
