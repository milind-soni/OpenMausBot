import type { BotRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface InternalToolApprovalRouteDeps {
  sender: BotRecord;
  threadId: string;
  ownsThread(botId: string, threadId: string): boolean;
  readBody(): Promise<unknown>;
  approve(sender: BotRecord, threadId: string, raw: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
}

/** A bot's turn answers the tool approval it is waiting on, from inside the capability gate it holds. */
export function createInternalToolApprovalRoutes(deps: InternalToolApprovalRouteDeps): RouteHandler {
  const { sender, threadId, ownsThread, readBody, approve } = deps;
  return async ({ res, path, method, json }) => {
    if (method !== "POST" || path !== "/api/internal/tool-approval") return PASS;
    if (!ownsThread(sender.id, threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    const result = await approve(sender, threadId, await readBody());
    return json(res, result.status, result.body);
  };
}
