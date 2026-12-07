import { describe, expect, it } from "vitest";

import { redactSecretsInText } from "../../shared/redact.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { TaskRecord } from "../store.ts";
import { COORDINATOR_HANDS_ON_ONLY_TO_WORKERS, ownWorker, WORKER_HANDS_NOTHING_ON, workerRefusal, workerRole } from "./own-workers.ts";

type Start = Parameters<typeof ownWorker>[0];

const names = { model: (selection: { model: string }) => `Claude · ${selection.model}`, redact: redactSecretsInText };
const start: Start = { enabled: true, reason: "A fast model fits a long log.", self: true, room: false, source: "person", reportBack: true, picked: { instanceId: "claude", model: "Haiku 5.5", effort: "low" } as ModelSelection };

describe("a worker's reason", () => {
  it("names the model and effort it runs on, with the reason, on one line", () => {
    expect(ownWorker({ ...start, reason: "  A fast model\n fits a long log. " }, names)).toEqual({ worker: { model: "Claude · Haiku 5.5, low", line: "Claude · Haiku 5.5, low: A fast model fits a long log." }, mark: true });
    expect(ownWorker({ ...start, source: "coordinator", picked: { instanceId: "claude", model: "Haiku 5.5" } as ModelSelection }, names)).toEqual({ worker: { model: "Claude · Haiku 5.5", line: "Claude · Haiku 5.5: A fast model fits a long log." }, mark: true });
  });

  it("changes nothing when there is none and the switch is off", () => {
    for (const reason of [undefined, null, "", "   "]) expect(ownWorker({ ...start, reason, enabled: false, picked: undefined }, names)).toEqual({});
  });

  it("marks a reporting thread on itself as a worker with the switch on, with or without a reason", () => {
    expect(ownWorker({ ...start, reason: undefined, picked: undefined }, names)).toEqual({ mark: true });
    expect(ownWorker({ ...start, reason: undefined, source: "coordinator" }, names)).toEqual({ mark: true });
    for (const over of [{ reportBack: false }, { self: false }, { room: true }, { source: "other" as const }]) expect(ownWorker({ ...start, ...over, reason: undefined }, names)).toEqual({});
  });

  it("is refused before anything opens, in words that say what to change", () => {
    const refused = (over: Partial<Start>) => (ownWorker({ ...start, ...over }, names) as { error?: string }).error;
    expect(refused({ enabled: false })).toBe("reason is not taken here. Leave it out.");
    expect(refused({ reason: 42 })).toBe("reason must be one short line of text.");
    expect(refused({ reason: "x".repeat(141) })).toBe("reason takes at most 140 characters (it has 141).");
    expect(refused({ self: false })).toBe("reason is only for a worker on yourself.");
    expect(refused({ room: true })).toMatch(/^A worker with a reason opens only from a person's own message in their own conversation, or from a coordinator/);
    expect(refused({ source: "other" })).toMatch(/^A worker with a reason opens only from a person's own message/);
    expect(refused({ reportBack: false })).toBe("A worker with a reason needs report_back true, so its report comes back to you.");
    expect(refused({ picked: undefined })).toBe("A worker with a reason needs model_selection exactly as list_models gives it.");
  });

  it("never shows a secret it was given", () => {
    const result = ownWorker({ ...start, reason: "Use key sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd for it." }, names) as { worker: { line: string } };
    expect(result.worker.line).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd");
  });
});

describe("a worker's role", () => {
  const tasks = (rows: Record<string, Partial<TaskRecord>>) => ({ taskByThread: (_botId: string, threadId: string) => rows[threadId] as TaskRecord | undefined });

  it("is coordinator under a person's conversation and leaf under a coordinator, read from the saved marks", () => {
    const store = tasks({
      main: {},
      coordinator: { ownWorker: true, openedBy: { botId: "b", threadId: "main" } as TaskRecord["openedBy"] },
      leaf: { ownWorker: true, openedBy: { botId: "b", threadId: "coordinator" } as TaskRecord["openedBy"] },
      orphan: { ownWorker: true },
      "deleted-coordinator's": { ownWorker: true, openedBy: { botId: "b", threadId: "deleted-coordinator" } as TaskRecord["openedBy"] },
    });
    expect(workerRole(store, "b", "deleted-coordinator's")).toBe("leaf");
    expect(workerRole(store, "b", "main")).toBeUndefined();
    expect(workerRole(store, "b", "coordinator")).toBe("coordinator");
    expect(workerRole(store, "b", "leaf")).toBe("leaf");
    expect(workerRole(store, "b", "orphan")).toBe("leaf");
    expect(workerRole(store, "b", "unknown")).toBeUndefined();
  });

  it("lets a coordinator open, answer and follow up only its own reporting workers, and a leaf nothing", () => {
    const open = { tool: "start_thread", self: true, reportBack: true } as const;
    const answer = { tool: "coordinate_bots", toOwnWorker: true } as const;
    expect(workerRefusal(undefined, true, { tool: "coordinate_bots", toOwnWorker: false })).toBeUndefined();
    expect(workerRefusal("coordinator", true, open)).toBeUndefined();
    expect(workerRefusal("coordinator", true, answer)).toBeUndefined();
    expect(workerRefusal("coordinator", true, { ...open, reportBack: false })).toBe(COORDINATOR_HANDS_ON_ONLY_TO_WORKERS);
    expect(workerRefusal("coordinator", true, { ...open, self: false })).toBe(COORDINATOR_HANDS_ON_ONLY_TO_WORKERS);
    expect(workerRefusal("coordinator", true, { ...answer, toOwnWorker: false })).toBe(COORDINATOR_HANDS_ON_ONLY_TO_WORKERS);
    expect(workerRefusal("coordinator", false, open)).toBe(WORKER_HANDS_NOTHING_ON);
    for (const call of [open, answer]) expect(workerRefusal("leaf", true, call)).toBe(WORKER_HANDS_NOTHING_ON);
  });
});
