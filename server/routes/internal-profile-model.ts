import { z } from "zod";
import type { DecisionRow } from "../decision-log.ts";
import type { ModelRequestService } from "../model-requests.ts";
import type { ProfileRequestService } from "../profile-requests.ts";
import type { BotRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export type ProfileModelSenderBot = Pick<BotRecord, "id" | "name" | "color">;

export interface InternalProfileModelDeps {
  readBody(): Promise<unknown>;
  bot(id: string): ProfileModelSenderBot | null | undefined;
  connectorThread(botId: string, threadId: string): { group?: unknown } | null | undefined;
  validateProfileTarget(proposerBotId: string, targetBotId: string): string | null;
  profileRequests: Pick<ProfileRequestService, "submit">;
  ownerOnlyTarget: boolean;
  threadVisible(threadId: string): boolean;
  modelRequests: Pick<ModelRequestService, "submit">;
  appendDecision(row: Omit<DecisionRow, "at">): void;
}

const baseProposalFields = {
  fromBotId: z.string().min(1).max(128),
  fromThreadId: z.string().min(1).max(128),
  forBotId: z.string().max(128).optional(),
  reason: z.unknown(),
};

const profileProposalSchema = z.object({
  ...baseProposalFields,
  changes: z.unknown(),
  targetCheck: z.literal(true).optional(),
}).strict();

const modelProposalSchema = z.object({
  ...baseProposalFields,
  forThreadId: z.string().max(128).optional(),
  modelSelection: z.unknown(),
}).strict();

interface ResolvedSender {
  from: ProfileModelSenderBot;
  owner: { group?: unknown };
}

type ProposalResult =
  | ReturnType<ProfileRequestService["submit"]>
  | ReturnType<ModelRequestService["submit"]>;

/** Handles internal profile and model proposal routes and records authorization decisions. */
export function createInternalProfileModelRoutes(deps: InternalProfileModelDeps): RouteHandler {
  const {
    readBody,
    bot,
    connectorThread,
    validateProfileTarget,
    profileRequests,
    modelRequests,
    appendDecision,
  } = deps;

  function resolveSender(
    res: Parameters<RouteHandler>[0]["res"],
    json: Parameters<RouteHandler>[0]["json"],
    fromBotId: string,
    fromThreadId: string,
  ): ResolvedSender | null {
    const from = bot(fromBotId);
    if (!from) {
      json(res, 403, { error: "unknown sender" });
      return null;
    }
    const owner = connectorThread(from.id, fromThreadId);
    if (!owner) {
      json(res, 403, { error: "source conversation does not belong to sender" });
      return null;
    }
    return { from, owner };
  }

  function recordAndReply(
    res: Parameters<RouteHandler>[0]["res"],
    json: Parameters<RouteHandler>[0]["json"],
    threadId: string,
    from: ProfileModelSenderBot,
    tool: "update_profile" | "update_model",
    defaultSource: "profile" | "model",
    proposed: ProposalResult,
  ) {
    appendDecision({
      threadId,
      requestId: proposed.requestId,
      botId: from.id,
      botName: from.name,
      tool,
      summary: proposed.detail,
      decision: proposed.state === "applied" ? "auto-approved" : "card-shown",
      source: proposed.state === "applied" ? proposed.appliedBy ?? "full-access" : defaultSource,
    });
    return json(res, 201, proposed);
  }

  return async ({ res, path, method, json }) => {
    if (method === "POST" && path === "/api/internal/profile-requests") {
      const parsed = profileProposalSchema.safeParse(await readBody());
      if (!parsed.success) return json(res, 400, { error: "invalid profile proposal" });
      const body = parsed.data;
      const sender = resolveSender(res, json, body.fromBotId, body.fromThreadId);
      if (!sender) return;
      const { from, owner } = sender;
      const targetBotId = body.forBotId?.trim() || from.id;
      if (body.targetCheck) {
        const refusal = targetBotId === from.id ? null : validateProfileTarget(from.id, targetBotId);
        return json(res, refusal ? 403 : 200, refusal ? { error: refusal } : { ok: true });
      }
      const proposed = profileRequests.submit({
        botId: from.id,
        threadId: body.fromThreadId,
        targetBotId,
        changes: body.changes,
        reason: body.reason,
        from: owner.group ? { botId: from.id, name: from.name, color: from.color } : undefined,
      });
      return recordAndReply(res, json, body.fromThreadId, from, "update_profile", "profile", proposed);
    }

    if (method === "POST" && path === "/api/internal/model-requests") {
      const parsed = modelProposalSchema.safeParse(await readBody());
      if (!parsed.success) return json(res, 400, { error: "invalid model proposal" });
      const body = parsed.data;
      const sender = resolveSender(res, json, body.fromBotId, body.fromThreadId);
      if (!sender) return;
      const { from, owner } = sender;
      const targetThreadId = body.forThreadId?.trim();
      if (targetThreadId && !deps.threadVisible(targetThreadId)) return json(res, 404, { error: "That thread no longer exists on that bot" });
      const proposed = modelRequests.submit({
        botId: from.id,
        threadId: body.fromThreadId,
        targetBotId: body.forBotId?.trim() || from.id,
        targetThreadId: targetThreadId || undefined,
        ...(targetThreadId && deps.ownerOnlyTarget ? { ownerOnlyTarget: true } : {}),
        selection: body.modelSelection,
        reason: body.reason,
        from: owner.group ? { botId: from.id, name: from.name, color: from.color } : undefined,
      });
      return recordAndReply(res, json, body.fromThreadId, from, "update_model", "model", proposed);
    }

    return PASS;
  };
}
