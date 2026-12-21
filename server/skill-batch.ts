import { createHash, randomUUID } from "node:crypto";

import type { DirectApply } from "./direct-apply.ts";
import { learnSource } from "./skill-learn.ts";
import { parseSkillManageReferences, skillRequestData, skillRequestDigestsMatch } from "./skill-request-card.ts";
import {
  applyStagedSkillWrite,
  readManifest,
  rejectStagedSkillWrite,
  stageSkillWrite,
} from "./skills.ts";
import type { SkillBatchCardData, SkillBatchItem } from "../shared/skill-request.ts";

type Prepared = Record<string, unknown>;
type Staged = Exclude<ReturnType<typeof stageSkillWrite>, { error: string }>;
type ApplyResult = ReturnType<typeof applyStagedSkillWrite>;
type AppliedSkill = Exclude<ApplyResult, { error: string }>;
type BatchApplyResult = ApplyResult | (AppliedSkill & { settlementPending: true; message?: string });
type BatchIo = {
  apply(botId: string, stagedId: string, options: {
    expectedSha256: string;
    expectedReferencesSha256: string | null;
    onApplied?: (skill: AppliedSkill) => void;
  }): BatchApplyResult;
  reject(botId: string, stagedId: string): { rejected: true } | { applied: true } | { error: string };
  commit?(batch: SkillBatchCardData): void;
};
type SettledBatch = { batch: SkillBatchCardData; outcome: "allowed-once" | "rejected"; complete: boolean; settlementPending?: true; message?: string };

export function makeSkillBatch(botId: string, threadId: string, staged: readonly Staged[]): SkillBatchCardData {
  const batchId = randomUUID();
  return {
    version: 1,
    batchId,
    botId,
    threadId,
    items: staged.map((entry): SkillBatchItem => ({
      ...skillRequestData({ botId, threadId, requestId: `${batchId}:${entry.id}`, staged: entry }),
      status: "pending",
    })),
    decisionVersion: 0,
    createdAt: Date.now(),
  };
}

export async function stageSkillBatch(options: {
  botId: string;
  threadId: string;
  value: unknown;
  direct: DirectApply | null;
  prepare(item: Record<string, unknown>): Promise<Prepared | { importError: string } | { patchError: string }>;
  editable(name: string): boolean;
  applyDirect(staged: Staged): Record<string, unknown> & { error?: string };
  appendCard(batch: SkillBatchCardData): { requestId: string; summary: string };
}): Promise<{ status: number; body: Record<string, unknown> }> {
  if (options.value && typeof options.value === "object" && !Array.isArray(options.value) && ((options.value as { all_bots?: unknown }).all_bots || (options.value as { changes?: unknown }).changes)) {
    return { status: 400, body: { error: "batch cannot be combined with all_bots or teammates" } };
  }
  const value = options.value && typeof options.value === "object" && !Array.isArray(options.value) && "skills" in options.value ? (options.value as { skills: unknown }).skills : options.value;
  if (!Array.isArray(value) || value.length < 2 || value.length > 20 || value.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    return { status: 400, body: { error: "skill_manage batch needs 2 to 20 skill objects" } };
  }
  const prepared: Prepared[] = [];
  for (const item of value as Record<string, unknown>[]) {
    const body = await options.prepare(item);
    if ("importError" in body) return { status: 422, body: { error: body.importError } };
    if ("patchError" in body) return { status: 422, body: { error: body.patchError } };
    if (body.action !== "create" && body.action !== "update") return { status: 400, body: { error: "batch items support create, update or import only" } };
    if (typeof body.skill_md !== "string" || !body.skill_md.trim()) return { status: 400, body: { error: "every batch item needs its full skill_md" } };
    if (typeof body.source !== "string" || !body.source.trim()) return { status: 400, body: { error: "every batch item needs source" } };
    const targetName = typeof body.skill_name === "string" ? body.skill_name.trim() : "";
    if (body.action === "update" && !targetName) return { status: 400, body: { error: "skill_name is required for every batch update" } };
    if (body.action === "update" && options.editable(targetName)) return { status: 409, body: { error: `shared library skill "${targetName}" must be updated on its own, not in a batch` } };
    prepared.push(body);
  }
  const staged: Staged[] = [];
  try {
    for (const body of prepared) {
      const references = parseSkillManageReferences(body.files ?? body.references);
      if ("error" in references) {
        for (const entry of staged) rejectStagedSkillWrite(options.botId, entry.id);
        return { status: 400, body: references };
      }
      const targetName = typeof body.skill_name === "string" && body.skill_name.trim() ? body.skill_name.trim() : undefined;
      // The update was built from the text read while the batch was prepared: a skill that changed since then must not be overwritten.
      if (body.action === "update" && targetName && typeof body.base_sha256 === "string" && readManifest(options.botId)[targetName]?.sha256 !== body.base_sha256) {
        for (const previous of staged) rejectStagedSkillWrite(options.botId, previous.id);
        return { status: 409, body: { error: `skill "${targetName}" changed while this batch was being prepared — propose it again` } };
      }
      const entry = stageSkillWrite(options.botId, {
        action: body.action as "create" | "update",
        targetName,
        files: [{ path: "SKILL.md", content: body.skill_md as string }, ...references],
        gist: typeof body.gist === "string" ? body.gist : undefined,
        source: learnSource(body.source as string),
        keepReferences: body.replace_files === true ? false : undefined,
      });
      if ("error" in entry) {
        for (const previous of staged) rejectStagedSkillWrite(options.botId, previous.id);
        return { status: 422, body: { error: entry.error } };
      }
      staged.push(entry);
    }
  } catch (error) {
    // A stage that could not be written must not leave the earlier ones waiting for a card that never comes.
    for (const previous of staged) { try { rejectStagedSkillWrite(options.botId, previous.id); } catch { /* the failure below is what the caller reports */ } }
    return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
  }
  if (!options.direct) {
    const batch = makeSkillBatch(options.botId, options.threadId, staged);
    let card: { requestId: string; summary: string };
    try {
      card = options.appendCard(batch);
    } catch (error) {
      for (const entry of staged) rejectStagedSkillWrite(options.botId, entry.id);
      throw error;
    }
    return { status: 201, body: { state: "pending", batchId: batch.batchId, items: batch.items.map((item) => ({ stagedId: item.stagedId, name: item.name, action: item.action, status: item.status })), summary: card.summary } };
  }
  let settlementPending = false;
  let settlementMessage: string | undefined;
  const results: Array<Record<string, unknown>> = [];
  const deferred: Staged[] = [];
  for (const entry of staged) {
    // Once the thread stopped applying directly, nothing after it may be written without a review.
    if (deferred.length) { deferred.push(entry); continue; }
    let applied: Record<string, unknown> & { error?: string };
    try {
      applied = options.applyDirect(entry);
    } catch (error) {
      try { rejectStagedSkillWrite(options.botId, entry.id); } catch { /* the item is already reported as failed below */ }
      applied = { error: error instanceof Error ? error.message : String(error) };
    }
    if (applied.deferred === true) { deferred.push(entry); continue; }
    if (applied.error) {
      try { rejectStagedSkillWrite(options.botId, entry.id); } catch (cleanup) {
        settlementPending = true;
        settlementMessage ??= cleanup instanceof Error ? cleanup.message : String(cleanup);
      }
    }
    if (!applied.error && applied.settlementPending === true) {
      settlementPending = true;
      settlementMessage ??= typeof applied.message === "string" ? applied.message : undefined;
    }
    results.push({
      stagedId: entry.id,
      name: entry.name,
      action: entry.action,
      status: applied.error ? "failed" : "applied",
      ...(applied.error ? { error: applied.error } : {}),
    });
  }
  if (deferred.length) {
    const batch = makeSkillBatch(options.botId, options.threadId, deferred);
    let card: { requestId: string; summary: string };
    try {
      card = options.appendCard(batch);
    } catch (error) {
      // What already applied is installed: its outcome must survive a card that could not be shown.
      const reason = error instanceof Error ? error.message : String(error);
      for (const entry of deferred) {
        let released = true;
        try { rejectStagedSkillWrite(options.botId, entry.id); } catch { released = false; }
        results.push({
          stagedId: entry.id,
          name: entry.name,
          action: entry.action,
          status: "failed",
          error: released ? `could not be sent for review: ${reason}` : `could not be sent for review: ${reason}; its staged files could not be released`,
        });
      }
      return { status: 422, body: { state: "partial", results,
        ...(settlementPending ? { settlementPending: true, ...(settlementMessage ? { message: settlementMessage } : {}) } : {}) } };
    }
    return {
      status: 201,
      body: {
        state: "pending", batchId: batch.batchId, summary: card.summary,
        results,
        items: batch.items.map((item) => ({ stagedId: item.stagedId, name: item.name, action: item.action, status: item.status })),
        ...(settlementPending ? { settlementPending: true, ...(settlementMessage ? { message: settlementMessage } : {}) } : {}),
      },
    };
  }
  return {
    status: results.some((result) => result.error) ? 422 : 201,
    body: { state: results.every((result) => result.status === "applied") ? "applied" : "partial", results,
      ...(settlementPending ? { settlementPending: true, ...(settlementMessage ? { message: settlementMessage } : {}) } : {}) },
  };
}

export function skillBatchSummary(batch: SkillBatchCardData): { complete: boolean; text: string; outcome: "allowed-once" | "rejected" } {
  const count = (status: SkillBatchItem["status"]) => batch.items.filter((item) => item.status === status).length;
  const parts = [
    `${count("applied")} applied`,
    `${count("rejected")} rejected`,
    `${count("failed")} failed`,
    `${count("pending")} pending`,
  ];
  const complete = count("pending") === 0;
  const items = batch.items.map((item) => `- ${item.name}: ${item.status}${item.error ? ` — ${item.error}` : ""}`).join("\n");
  return {
    complete,
    text: `Skill batch ${batch.batchId}: ${parts.join(", ")}.\n${items}${batch.settlementMessage ? `\n${batch.settlementMessage}` : ""}${complete ? "\nContinue the original request; verify the applied skills and report partial completion or failures plainly." : ""}`,
    outcome: batch.items.some((item) => item.decision === "allow") || (batch.items.every((item) => item.decision === undefined) && count("applied") + count("failed") > 0) ? "allowed-once" : "rejected",
  };
}

export function resolveSkillBatch(
  current: SkillBatchCardData,
  args: {
    behavior: "allow" | "deny" | "answer";
    decisions?: Record<string, "allow" | "deny">;
    reviewedSha256ByStage?: Record<string, string>;
  },
  io: BatchIo,
): SettledBatch | { status: number; error: string } {
  const pending = current.items.filter((item) => item.status === "pending");
  if (!pending.length) {
    const summary = skillBatchSummary(current);
    return { batch: current, outcome: summary.outcome, complete: true };
  }
  const ids = new Set(current.items.map((item) => item.stagedId));
  if (args.decisions && Object.keys(args.decisions).some((id) => !ids.has(id))) return { status: 400, error: "skillDecisions names a skill outside this batch" };
  if (args.decisions && Object.values(args.decisions).some((decision) => decision !== "allow" && decision !== "deny")) return { status: 400, error: "each skill decision must be allow or deny" };
  const decisions = new Map<string, "allow" | "deny" | undefined>(pending.map((item) => [item.stagedId, args.decisions ? args.decisions[item.stagedId] : args.behavior === "allow" ? "allow" : "deny"]));
  if (args.decisions && args.behavior === "deny" && Object.values(args.decisions).some((decision) => decision === "allow")) return { status: 400, error: "a deny-all response cannot approve an item" };
  for (const item of pending) {
    if (decisions.get(item.stagedId) !== "allow") continue;
    if (typeof item.preview !== "string" || typeof item.sha256 !== "string") return { status: 409, error: `skill "${item.name}" was proposed by an older build — deny it and ask for a new proposal` };
    if (createHash("sha256").update(item.preview).digest("hex") !== item.sha256 || !skillRequestDigestsMatch(item)) {
      return { status: 422, error: `skill "${item.name}" changed after review — deny and recreate it` };
    }
    if (args.reviewedSha256ByStage?.[item.stagedId] !== item.sha256) return { status: 409, error: `reviewedSha256 must match every approved skill (${item.name})` };
  }
  return settleSkillBatch(current, decisions, io);
}

/** Continue what a person already authorized. A restart after the decisions were recorded must not ask again, and an
 * item that can no longer be applied fails on its own instead of holding back the rest. */
export function resumeAuthorizedSkillBatch(current: SkillBatchCardData, io: BatchIo): SettledBatch {
  const decisions = new Map<string, "allow" | "deny" | undefined>(current.items
    .filter((item) => item.status === "pending" && item.decision)
    .map((item) => [item.stagedId, item.decision!]));
  if (!decisions.size) {
    const summary = skillBatchSummary(current);
    return { batch: current, outcome: summary.outcome, complete: summary.complete };
  }
  return settleSkillBatch(current, decisions, io);
}

function settleSkillBatch(current: SkillBatchCardData, decisions: Map<string, "allow" | "deny" | undefined>, io: BatchIo): SettledBatch {
  const items = current.items.map((item) => ({ ...item }));
  let changes = 0;
  let settlementMessage: string | undefined;
  let settlementPending = false;
  let commitMessage: string | undefined;
  const batch = { ...current, items, decisionVersion: current.decisionVersion };
  const commit = () => {
    if (changes) batch.decisionVersion = current.decisionVersion + 1;
    // A card that cannot be saved must not stop the remaining decisions or lose the outcomes already reached.
    try {
      io.commit?.(batch);
    } catch (error) {
      commitMessage ??= error instanceof Error ? error.message : String(error);
    }
  };
  // Every decision is recorded before the first write, so a restart continues the authorized items instead of asking again.
  for (const item of items) {
    const decision = decisions.get(item.stagedId);
    if (item.status === "pending" && decision) item.decision = decision;
  }
  changes += 1;
  commit();
  for (const item of items) {
    const decision = decisions.get(item.stagedId);
    if (item.status !== "pending" || !decision) continue;
    if (decision === "deny") {
      let rejected: ReturnType<typeof io.reject>;
      try {
        rejected = io.reject(current.botId, item.stagedId);
      } catch (error) {
        item.status = "failed";
        item.error = error instanceof Error ? error.message : String(error);
        changes += 1;
        commit();
        continue;
      }
      if ("applied" in rejected) item.status = "applied";
      else if ("error" in rejected && rejected.error !== "no such staged skill") { item.status = "failed"; item.error = rejected.error; }
      else item.status = "rejected";
      changes += 1;
      commit();
    } else {
      let committed = false;
      let applied: BatchApplyResult;
      try {
        if (typeof item.sha256 !== "string" || !item.sha256) throw new Error(`skill "${item.name}" has no reviewed content to apply`);
        applied = io.apply(current.botId, item.stagedId, {
          expectedSha256: item.sha256!,
          expectedReferencesSha256: item.referencesSha256 ?? null,
          onApplied: () => {
            item.status = "applied";
            changes += 1;
            committed = true;
            commit();
          },
        });
      } catch (error) {
        applied = { error: error instanceof Error ? error.message : String(error) };
      }
      if ("error" in applied) {
        if (committed) item.status = "applied";
        else {
          item.status = "failed";
          item.error = applied.error;
          try { io.reject(current.botId, item.stagedId); } catch { /* the failed status and its error are kept */ }
          changes += 1;
          commit();
        }
      }
      else {
        item.status = "applied";
        if (!committed) { changes += 1; commit(); }
        if ("settlementPending" in applied && applied.settlementPending) {
          settlementPending = true;
          settlementMessage ??= applied.message;
        }
      }
    }
  }
  const summary = skillBatchSummary(batch);
  return { batch, outcome: summary.outcome, complete: summary.complete,
    ...(settlementPending || commitMessage ? { settlementPending: true as const, ...(settlementMessage ?? commitMessage ? { message: settlementMessage ?? commitMessage } : {}) } : {}) };
}
