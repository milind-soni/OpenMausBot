import { appendDecision } from "../decision-log.ts";
import type { DirectApply } from "../direct-apply.ts";
import { resolveSkillBatch, resumeAuthorizedSkillBatch, skillBatchSummary, stageSkillBatch } from "../skill-batch.ts";
import { skillWriteRequest } from "../skill-patch.ts";
import { applySkillWriteWithReceipt, rejectStagedSkillWrite } from "../skills.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import type { OptionCardData } from "../../shared/wire.ts";
import type { SkillBatchCardData } from "../../shared/skill-request.ts";

type BatchArgs = {
  botId: string;
  botName?: string;
  threadId: string;
  requestId: string;
  behavior: "allow" | "deny" | "answer";
  decisions?: Record<string, "allow" | "deny">;
  reviewedSha256ByStage?: Record<string, string>;
};

export function createSkillBatchHost(deps: {
  store: Store;
  dataDir: string;
  editable(botId: string, name: string): boolean;
  read(bot: BotRecord, name: string): string | null;
  noteSkillChange(botId: string, threadId: string): void;
  /** With `alreadyAnswered`, a turn that already took its answer reports the delivery instead of taking a second one. */
  answerCardNode(threadId: string, messageId: string, text: string, alreadyAnswered?: boolean): boolean;
}) {
  const { store } = deps;
  function batchCard(card: OptionCardData, batch: SkillBatchCardData, language: string | undefined): OptionCardData {
    const summary = skillBatchSummary(batch);
    const count = (status: SkillBatchCardData["items"][number]["status"]) => batch.items.filter((item) => item.status === status).length;
    const answered = summary.complete ? summary.outcome === "allowed-once" ? "allow" : "deny" : undefined;
    return {
      ...card,
      title: serverLine(language, "server.skillBatch.progress", { applied: count("applied"), rejected: count("rejected"), failed: count("failed") }),
      options: summary.complete ? [] : card.options,
      ...(answered ? { answered, dismissed: answered === "deny" } : {}),
      skillBatch: batch,
    };
  }

  function persistBatch(threadId: string, messageId: string, batch: SkillBatchCardData): void {
    const current = store.messagesFor(threadId).find((message) => message.id === messageId)?.card;
    if (!current || !store.patchMessage(threadId, messageId, { card: batchCard(current, batch, conversationLanguage(threadId)) })) {
      throw new Error("the learned-skill approval card is no longer available");
    }
  }

  function resumeRequest(threadId: string, requestId: string): boolean {
    const message = store.messagesFor(threadId).find((candidate) => candidate.card?.requestId === requestId);
    const card = message?.card;
    if (!message || !card) return false;
    if (card.skillBatch) {
      const batch = card.skillBatch;
      if (batch.resumed) return false;
      let settled = batch;
      if (batch.items.some((item) => item.status === "pending")) {
        // An item nobody decided on still waits for the person; the ones already authorized continue without another message.
        if (batch.items.some((item) => item.status === "pending" && !item.decision)) return false;
        settled = resumeAuthorizedSkillBatch(batch, batchIo(threadId, message.id)).batch;
        try { persistBatch(threadId, message.id, settled); } catch { return false; }
      }
      if (!deps.answerCardNode(threadId, message.id, skillBatchSummary(settled).text, true)) return false;
      const latest = store.messagesFor(threadId).find((candidate) => candidate.id === message.id)?.card;
      if (!latest?.skillBatch) return false;
      return Boolean(store.patchMessage(threadId, message.id, { card: { ...latest, skillBatch: { ...latest.skillBatch, resumed: true } } }));
    }
    const request = card.skillRequest;
    if (!request || request.postTurnReview || request.allBots || request.teammates || (!request.catalog && request.action !== "create" && request.action !== "update") || request.resumed || (!card.answered && !card.dismissed)) return false;
    const outcome = card.answered === "allow" ? "approved and applied" : "rejected";
    const text = `Skill "${request.name}" was ${outcome}. Continue the original request without repeating this write; verify any applied skill is enabled and its SKILL.md matches the approved content.`;
    if (!deps.answerCardNode(threadId, message.id, text, true)) return false;
    const latest = store.messagesFor(threadId).find((candidate) => candidate.id === message.id)?.card;
    if (!latest?.skillRequest) return false;
    return Boolean(store.patchMessage(threadId, message.id, { card: { ...latest, skillRequest: { ...latest.skillRequest, resumed: true } } }));
  }

  function batchIo(threadId: string, messageId: string): Parameters<typeof resolveSkillBatch>[2] {
    return {
      apply: (botId, stagedId, options) => {
        const applied = applySkillWriteWithReceipt(botId, { id: stagedId, sha256: options.expectedSha256, referencesSha256: options.expectedReferencesSha256 ?? undefined },
          (skill) => options.onApplied?.(skill));
        return "error" in applied ? applied : applied.settlementPending
          ? { ...applied.result, settlementPending: true, ...(applied.message ? { message: applied.message } : {}) }
          : applied.result;
      },
      reject: rejectStagedSkillWrite,
      commit: (batch: SkillBatchCardData) => persistBatch(threadId, messageId, batch),
    };
  }

  async function stage(options: {
    from: BotRecord;
    threadId: string;
    value: unknown;
    direct: DirectApply | null;
    importBody(item: Record<string, unknown>): Promise<Record<string, unknown> | { importError: string }>;
    personRules(): readonly string[];
    applyDirect: Parameters<typeof stageSkillBatch>[0]["applyDirect"];
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const { from, threadId } = options;
    return stageSkillBatch({
      botId: from.id,
      threadId,
      value: options.value,
      direct: options.direct,
      prepare: async (item) => options.importBody(skillWriteRequest(item, (name) => deps.read(from, name), options.personRules)),
      editable: (name) => deps.editable(from.id, name),
      applyDirect: options.applyDirect,
      appendCard: (batch) => {
        const language = conversationLanguage(threadId);
        const title = serverLine(language, "server.skillBatch.title", { count: batch.items.length });
        const subtitle = serverLine(language, "server.skillBatch.body", { count: batch.items.length });
        store.appendMessage(threadId, {
          role: "bot",
          kind: "options",
          from: { botId: from.id, name: from.name, color: from.color },
          card: { title, subtitle, options: ["Apply", "Deny"], requestId: batch.batchId, tool: "stage_skill", skillBatch: batch },
        });
        deps.noteSkillChange(from.id, threadId);
        appendDecision(deps.dataDir, {
          threadId, requestId: batch.batchId, botId: from.id, botName: from.name,
          tool: "stage_skill", summary: subtitle, decision: "card-shown", source: "skill",
        });
        return { requestId: batch.batchId, summary: title };
      },
    });
  }

  function resolve(args: BatchArgs, message: Message, card: OptionCardData): { claimed: true; status: number; error: string } | { claimed: true; outcome: "allowed-once" | "rejected"; alreadySettled?: true; settlementPending?: true; message?: string } {
    const current = card.skillBatch;
    if (!current || current.botId !== args.botId || current.batchId !== args.requestId) return { claimed: true, status: 403, error: "this skill batch belongs to a different bot or request" };
    const io = batchIo(args.threadId, message.id);
    if (card.answered || card.dismissed) {
      // A Stop dismisses the card: its pending stages must be released, or the same names stay blocked.
      if (card.dismissed && current.items.some((item) => item.status === "pending")) {
        const denied = resolveSkillBatch(current, { behavior: "deny" }, io);
        if (!("error" in denied)) { try { persistBatch(args.threadId, message.id, denied.batch); } catch { /* the card is already dismissed */ } }
      }
      return { claimed: true, outcome: card.answered === "allow" ? "allowed-once" : "rejected", alreadySettled: true };
    }
    if (args.behavior === "answer") return { claimed: true, status: 400, error: "a skill batch needs allow or deny decisions" };
    const resolved = resolveSkillBatch(current, args, io);
    if ("error" in resolved) return { claimed: true, status: resolved.status, error: resolved.error };
    const settled = resolved.settlementPending
      ? { ...resolved.batch, settlementMessage: resolved.message ?? "Skill changes applied. Recording their outcomes could not finish; do not approve this batch again." }
      : resolved.batch;
    const summary = skillBatchSummary(settled);
    try {
      persistBatch(args.threadId, message.id, settled);
    } catch {
      return { claimed: true, outcome: summary.outcome, settlementPending: true,
        message: resolved.message ?? "Skill changes applied. Recording their outcomes could not finish; do not approve this batch again." };
    }
    appendDecision(deps.dataDir, {
      threadId: args.threadId,
      requestId: args.requestId,
      botId: args.botId,
      botName: args.botName,
      tool: card.tool,
      summary: card.subtitle,
      decision: summary.outcome === "allowed-once" ? "user-approved" : "user-denied",
      source: "user",
    });
    return { claimed: true, outcome: summary.outcome,
      ...(resolved.settlementPending ? { settlementPending: true as const, ...(resolved.message ? { message: resolved.message } : {}) } : {}) };
  }

  /** Resume a settled card before its answer is sent, so a continuation that could not go out is reported as pending. */
  function resumeSettledBatch(threadId: string, requestId: string): { pending?: true; message?: string } {
    const card = store.messagesFor(threadId).find((candidate) => candidate.card?.requestId === requestId)?.card;
    if (!card || card.skillBatch?.items.some((item) => item.status === "pending" && !item.decision)) return {};
    if (card.skillBatch?.resumed || card.skillRequest?.resumed || card.skillRequest?.postTurnReview) return {};
    try {
      return resumeRequest(threadId, requestId) ? {} : { pending: true, message: "The skill request settled, but its continuation could not be sent yet." };
    } catch (error) {
      return { pending: true, message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Stop closed the card, so nothing can answer it any more: its pending stages must not keep the same names blocked. */
  function releaseStoppedBatch(threadId: string, message: Message, card: OptionCardData | undefined): void {
    const batch = card?.skillBatch;
    if (!batch || !batch.items.some((item) => item.status === "pending")) return;
    const current = store.messagesFor(threadId).find((row) => row.id === message.id)?.card ?? card;
    const items = batch.items.map((item) => ({ ...item }));
    for (const item of items) {
      if (item.status !== "pending") continue;
      let rejected: ReturnType<typeof rejectStagedSkillWrite>;
      try {
        rejected = rejectStagedSkillWrite(batch.botId, item.stagedId);
      } catch (error) {
        item.status = "failed";
        item.error = error instanceof Error ? error.message : String(error);
        continue;
      }
      if ("applied" in rejected) item.status = "applied";
      else if ("error" in rejected && rejected.error !== "no such staged skill") { item.status = "failed"; item.error = rejected.error; }
      else item.status = "rejected";
    }
    try {
      store.patchMessage(threadId, message.id, { card: { ...current, skillBatch: { ...batch, items, decisionVersion: batch.decisionVersion + 1 } } });
    } catch { /* the card is already closed; the stages are released either way */ }
  }

  return { stage, resolve, resumeRequest, resumeSettledBatch, releaseStoppedBatch };
}
