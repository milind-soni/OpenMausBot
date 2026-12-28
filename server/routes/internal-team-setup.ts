import { z } from "zod";
import type { TeamSetupRequest } from "../../shared/team-setup.ts";
import type { DecisionRow } from "../decision-log.ts";
import type { BotRecord } from "../store.ts";
import type { TeamSetupRequestService } from "../team-setup-requests.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export type TeamSetupChiefBot = Pick<BotRecord, "id" | "name" | "color">;

export interface InternalTeamSetupDeps {
  readBody(): Promise<unknown>;
  threadId: string;
  bot(): TeamSetupChiefBot | null | undefined;
  connectorThread(botId: string, threadId: string): { group?: unknown } | null | undefined;
  canCommit(): boolean;
  /** Why whoever is behind this turn may not have a setup done, in words for the bot, or null. */
  refusal?(request: TeamSetupRequest): string | null;
  teamSetupRequests: Pick<TeamSetupRequestService, "submit" | "submitDeletion">;
  appendDecision(row: Omit<DecisionRow, "at">): void;
}

const teamSetupSchema = z.object({
  fromBotId: z.string().optional(),
  fromThreadId: z.string().optional(),
  plan: z.unknown(),
}).strict();

const botDeletionSchema = z.object({
  fromBotId: z.string().optional(),
  fromThreadId: z.string().optional(),
  targetBotId: z.string().min(1),
  reason: z.string().trim().min(1).max(500),
}).strict();

type SubmissionResult = Awaited<ReturnType<TeamSetupRequestService["submit"]>>;

/** Submits Chief team-setup and bot-deletion requests and logs the authorization decision. */
export function createInternalTeamSetupRoutes(deps: InternalTeamSetupDeps): RouteHandler {
  const { readBody, threadId, bot, connectorThread, canCommit, refusal, teamSetupRequests, appendDecision } = deps;

  async function handleSubmission(
    res: Parameters<RouteHandler>[0]["res"],
    json: Parameters<RouteHandler>[0]["json"],
    tool: "set_up_team" | "delete_bot",
    run: (
      chief: TeamSetupChiefBot,
      from: { from: TeamSetupChiefBot & { botId: string } } | Record<never, never>,
    ) => Promise<SubmissionResult>,
  ) {
    const chief = bot();
    const owner = chief ? connectorThread(chief.id, threadId) : null;
    if (!chief || !owner) return json(res, 403, { error: "Source conversation no longer belongs to the Chief" });
    const from = owner.group ? { from: { botId: chief.id, name: chief.name, color: chief.color } } : {};
    const proposed = await run(chief, from);
    if (proposed.state === "applied" || proposed.state === "pending") {
      appendDecision({
        threadId,
        requestId: proposed.requestId,
        botId: chief.id,
        tool,
        summary: proposed.detail,
        decision: proposed.state === "applied" ? "auto-approved" : "card-shown",
        source: "appliedBy" in proposed ? proposed.appliedBy : "profile",
      });
    }
    return json(res, 201, proposed);
  }

  return async ({ res, path, method, json }) => {
    if (method === "POST" && path === "/api/internal/team-setup-requests") {
      const parsed = teamSetupSchema.safeParse(await readBody());
      if (!parsed.success) return json(res, 400, { error: "Invalid team setup request" });
      return handleSubmission(res, json, "set_up_team", (chief, from) =>
        teamSetupRequests.submit({ botId: chief.id, threadId, plan: parsed.data.plan, canCommit, ...(refusal ? { refusal } : {}), ...from }),
      );
    }

    if (method === "POST" && path === "/api/internal/bot-deletion-requests") {
      const parsed = botDeletionSchema.safeParse(await readBody());
      if (!parsed.success) return json(res, 400, { error: "An exact bot id and deletion reason are required" });
      return handleSubmission(res, json, "delete_bot", (chief, from) =>
        teamSetupRequests.submitDeletion({
          botId: chief.id,
          threadId,
          targetBotId: parsed.data.targetBotId,
          reason: parsed.data.reason,
          canCommit,
          ...(refusal ? { refusal } : {}),
          ...from,
        }),
      );
    }

    return PASS;
  };
}
