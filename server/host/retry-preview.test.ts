import { describe, expect, it } from "vitest";

import type { HandoffView } from "../coordinator.ts";
import { automaticRecoveryBackup, retriedTurnWorksInFolder, retryThreadPreview, retryThreadPreviewText } from "./retry-preview.ts";

const chief = { id: "chief", name: "Clive", modelSelection: { instanceId: "claude", model: "chief-model" } };
const bot = { id: "backend", name: "Backend", modelSelection: { instanceId: "claude", model: "bot-model" } };
const task = { threadId: "backend-work", title: "Security remediation", modelSelection: { instanceId: "claude", model: "pinned-model", effort: "medium" },
  openedBy: { botId: "chief", name: "Clive", threadId: "original-chief", kind: "work" as const, at: 1 } };
const assignment = { id: "child", rootId: "root", parentId: "parent", threadId: task.threadId, botId: bot.id, status: "failed", mode: "work", reply: "resume",
  executions: 3, restarts: 1 } as HandoffView;
const parent = { id: "parent", botId: chief.id, threadId: "original-chief" } as HandoffView;

function fixture(over: Partial<Parameters<typeof retryThreadPreview>[0]> = {}) {
  const store = {
    bot: (id: string) => [chief, bot].find((candidate) => candidate.id === id),
    taskByThread: (id: string, threadId: string) => id === bot.id && threadId === task.threadId ? task : id === chief.id && threadId === "original-chief" ? { threadId } : undefined,
  };
  const coordinator = { inThread: () => [assignment], node: (id: string) => id === parent.id ? parent : undefined };
  return retryThreadPreview({ chief: chief as never, bot: bot as never, task: task as never, store: store as never, coordinator: coordinator as never,
    retryRefusal: null, hold: null, canCoordinate: true, atCapacity: false, groupTurnActive: false, modelFallback: null, failover: null, automaticRecovery: null, answersQuestion: null, ...over });
}

describe("retry_thread dry-run preview", () => {
  it("reports the exact pin, durable linkage and separate execution ledger without mutating its inputs", () => {
    const before = JSON.stringify({ task, assignment, parent });
    const preview = fixture({ canCoordinate: false });
    expect(preview).toMatchObject({
      dryRun: true,
      target: { botId: bot.id, threadId: task.threadId, taskTitle: task.title },
      modelPin: { selection: task.modelSelection, source: "thread", fallback: null, retryWouldPreservePin: true, failover: null },
      linkage: { openedBy: task.openedBy, assignmentCount: 1, allAssignmentsTarget: true, assignment: { id: "child", rootId: "root", parentId: "parent", executions: 3, restarts: 1 },
        requester: { botId: chief.id, threadId: "original-chief", botPresent: true, threadPresent: true },
        recovery: { replacesTask: false, recreatesRequester: false, restoresOriginalAssignment: false } },
      eligibility: { eligible: true, action: "turn" },
      requesterIndependence: { supported: true, selected: true, originalRequesterRequired: false },
      orchestrationRetry: { dryRunConsumed: 0, resetsLimits: false },
      implementationAttemptLedger: { executions: 3, restarts: 1, dryRunConsumed: 0, dryRunReset: false },
      dryRunEffects: { resumesTurn: false, consumesAttempt: false, resetsCounters: false, changesConfiguration: false, writesTask: false },
    });
    expect(JSON.stringify({ task, assignment, parent })).toBe(before);
    expect(retryThreadPreviewText(preview)).toContain("Implementation-attempt ledger: 3 executions and 1 restart reruns");
  });

  it("distinguishes a requester-resume from independent execution and never promises linkage recovery", () => {
    const preview = fixture();
    expect(preview.eligibility.action).toBe("request");
    expect(preview.requesterIndependence).toMatchObject({ selected: false, originalRequesterRequired: true });
    expect(preview.implementationAttemptLedger.realRetryEffect).toContain("creates a new assignment under the current Chief turn");
    expect(preview.linkage.recovery).toEqual({ replacesTask: false, recreatesRequester: false, restoresOriginalAssignment: false });
  });

  it("says a retry that answers another thread's waiting question starts no assignment and leaves the failed run unresolved", () => {
    const preview = fixture({ answersQuestion: { threadId: "backend-other", question: "Which invoice month?" } });
    expect(preview.questionRouting).toEqual({ answers: { threadId: "backend-other", question: "Which invoice month?" } });
    expect(preview.eligibility.action).toBe("request");
    expect(preview.implementationAttemptLedger.realRetryEffect).toContain("answers the question Backend waits on in thread backend-other");
    expect(preview.implementationAttemptLedger.realRetryEffect).toContain("gets no new assignment and its failed run stays unresolved");
    expect(preview.requesterIndependence.result).toContain("no result resumes this Chief from this thread");
    expect(retryThreadPreviewText(preview)).toContain('Routing warning: a real retry answers the question Backend waits on in thread backend-other ("Which invoice month?")');
    expect(fixture({ answersQuestion: { threadId: "backend-other", question: "Which invoice month?" }, canCoordinate: false }).questionRouting.answers,
      "a retry that does not re-ask from the Chief's turn routes nowhere").toBeNull();
    expect(fixture({ answersQuestion: { threadId: "backend-other", question: "Which invoice month?" },
      coordinator: { inThread: () => [{ ...assignment, mode: "consult" }], node: (id: string) => id === parent.id ? parent : undefined } as never }).questionRouting.answers,
      "nor does a retry of a question it asked as a consult").toBeNull();
  });

  it("reports an unavailable requester while selecting an independent target-thread turn", () => {
    const otherParent = { ...parent, id: "other-parent", botId: "gone", threadId: "gone-thread" } as HandoffView;
    const preview = fixture({ coordinator: { inThread: () => [{ ...assignment, parentId: otherParent.id }], node: () => otherParent } as never });
    expect(preview.linkage.requester).toMatchObject({ botId: "gone", threadId: "gone-thread", botPresent: false, threadPresent: false });
    expect(preview.eligibility.action).toBe("turn");
    expect(preview.requesterIndependence.result).toContain("runs without the original requester");
  });

  it("reports queueing and current ineligibility without hiding the path that would otherwise run", () => {
    expect(fixture({ canCoordinate: false, atCapacity: true }).eligibility).toMatchObject({ eligible: true, action: "queued" });
    expect(fixture({ retryRefusal: "still running" }).eligibility).toMatchObject({ eligible: false, refusal: "still running", action: "request" });
  });

  it("surfaces a model fallback risk without applying it", () => {
    const preview = fixture({ modelFallback: { reason: "unavailable", selection: bot.modelSelection } });
    expect(preview.modelPin).toMatchObject({ selection: task.modelSelection, fallback: null, retryWouldPreservePin: false,
      fallbackRisk: { reason: "unavailable", selection: bot.modelSelection } });
    expect(retryThreadPreviewText(preview)).toContain("The preview did not apply or save that fallback.");
  });

  it("reports a recorded limit failover that a real turn may restore, without restoring or clearing it", () => {
    const failover = { botId: bot.id, threadId: task.threadId, from: { instanceId: "claude", model: "original" }, to: { instanceId: "claude", model: "pinned-model", effort: "medium" as const },
      resetsAt: null, at: 10, why: "signed-out" as const };
    const preview = fixture({ failover });
    expect(preview.modelPin).toMatchObject({ retryWouldPreservePin: false, fallbackRisk: { reason: "limit-failover", selection: failover.from },
      failover: { from: failover.from, to: failover.to, resetsAt: null, at: 10, why: "signed-out" } });
    expect(retryThreadPreviewText(preview)).toContain("The preview did not restore it or clear the record.");
  });

  it("reports a paused bot as ineligible, with the words that clear the pause", () => {
    const hold = "Backend is paused, so it takes no new work. Resume it from its menu in the sidebar.";
    const preview = fixture({ hold });
    expect(preview.eligibility).toMatchObject({ eligible: false, refusal: hold });
    expect(retryThreadPreviewText(preview)).toContain(hold);
  });

  it("warns that automatic recovery may switch the thread when its own AI cannot start or refuses the turn, without switching it", () => {
    const backup = { instanceId: "codex", model: "backup-model" };
    const preview = fixture({ automaticRecovery: backup });
    expect(preview.modelPin).toMatchObject({ selection: task.modelSelection, retryWouldPreservePin: false, automaticRecovery: { selection: backup } });
    expect(preview.modelPin.fallbackRisk).toBeUndefined();
    expect(retryThreadPreviewText(preview)).toContain("automatic recovery may switch the thread to codex / backup-model");
  });
});

describe("automaticRecoveryBackup", () => {
  const backup = { instanceId: "codex", model: "backup-model" };
  const gates = {
    selection: bot.modelSelection,
    backups: [backup],
    hasCwd: true,
    queuedSteered: false,
    enabled: () => true,
    switchCheck: (candidate: typeof backup) => ({ ok: true as const, selection: candidate }),
    refused: () => null,
  };

  it("names the backup a turn that never started could switch to", () => {
    expect(automaticRecoveryBackup(gates)).toEqual(backup);
  });

  it("switches a thread that pins its own model, the way a real turn's recovery does", () => {
    expect(automaticRecoveryBackup({ ...gates, selection: { instanceId: "claude", model: "pinned-model", effort: "medium" as const } })).toEqual(backup);
  });

  it("leaves a thread without a working folder and one with steered words waiting alone", () => {
    expect(automaticRecoveryBackup({ ...gates, hasCwd: false })).toBeNull();
    expect(automaticRecoveryBackup({ ...gates, queuedSteered: true })).toBeNull();
    expect(automaticRecoveryBackup({ ...gates, selection: undefined })).toBeNull();
  });

  it("takes the first backup its gates allow, whatever recovery path weighed it", () => {
    const takeover = { instanceId: "codex", model: "takeover-model" };
    expect(automaticRecoveryBackup({ ...gates, backups: [{ ...bot.modelSelection }, { instanceId: "off", model: "disabled" }, takeover],
      enabled: (instanceId: string) => instanceId !== "off" })).toEqual(takeover);
  });

  it("skips a backup that is the current model, disabled, refused or unswitchable", () => {
    expect(automaticRecoveryBackup({ ...gates, backups: [{ ...bot.modelSelection }] })).toBeNull();
    expect(automaticRecoveryBackup({ ...gates, enabled: () => false })).toBeNull();
    expect(automaticRecoveryBackup({ ...gates, refused: () => "The backup AI is unavailable." })).toBeNull();
    expect(automaticRecoveryBackup({ ...gates, switchCheck: () => ({ ok: false as const }) })).toBeNull();
  });
});

describe("retriedTurnWorksInFolder", () => {
  const unpinned = { pinned: undefined, keepsSession: false, pinsFolder: true, privateOnly: false };

  it("counts the folder a turn pins as it starts, and the one the thread already pinned", () => {
    expect(retriedTurnWorksInFolder(unpinned)).toBe(true);
    expect(retriedTurnWorksInFolder({ ...unpinned, pinned: "/work/project" })).toBe(true);
    expect(retriedTurnWorksInFolder({ ...unpinned, pinned: null }), "a thread that pinned none works in none").toBe(false);
  });

  it("leaves a thread with a session to keep, an AI that works in no files, and a guest's own workspace alone", () => {
    expect(retriedTurnWorksInFolder({ ...unpinned, keepsSession: true })).toBe(false);
    expect(retriedTurnWorksInFolder({ ...unpinned, pinsFolder: false })).toBe(false);
    expect(retriedTurnWorksInFolder({ ...unpinned, keepsSession: true, privateOnly: true }), "a guest's conversation pins its own workspace").toBe(true);
  });
});
