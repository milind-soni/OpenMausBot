import { z } from "zod";

import {
  clippedAnswer, isSideId, sideContext, sideQuestionPrompt, SIDE_ANSWER_MAX_TOKENS, SIDE_QUESTION_MAX_CHARS,
  type SideContextRow, type SideQuestionAnswer,
} from "../../shared/side-question.ts";
import type { RequestAuth } from "../request-auth.ts";
import { sideConversationFull, type SideConversations } from "../side-conversations.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const SIDE_QUESTION_PATH = "/api/side-question";
export const SIDE_QUESTION_TIMEOUT_MS = 120_000;

export interface SideQuestionDeps {
  /** The bot's name, when this thread is one of its own conversations or a room it is in (`sideQuestionOwnerName`). */
  ownerName(botId: string, threadId: string): string | null;
  sees(auth: RequestAuth, threadId: string): boolean;
  /** The person may write to this bot. */
  mayChat(auth: RequestAuth, botId: string): boolean;
  actor(auth: RequestAuth): string;
  /** The conversation's messages on its active branch. */
  messages(threadId: string): readonly SideContextRow[];
  /** A tool-free one-off call on this conversation's own engine, or null when it has none. */
  writer(botId: string, threadId: string, auth: RequestAuth): { generateText(prompt: string, options?: { signal?: AbortSignal; timeoutMs?: number; maxOutputTokens?: number }): Promise<string> } | null;
  /** Why this bot may not answer now, the same as for a chat turn: held or paused, past a spending cap, a model the workspace does not allow. */
  refusal(botId: string, threadId: string): string | null;
  conversations: SideConversations;
}

/** The bot's name when it may answer a side question in this conversation: one of its own, or a room it is a member of.
 * A bot-to-bot channel takes none. */
export function sideQuestionOwnerName(
  store: {
    bot(id: string): { name: string; threadId: string; hidden?: boolean } | null | undefined;
    taskByThread(botId: string, threadId: string): unknown;
    groupByThread(threadId: string): { dm?: boolean; memberIds: readonly string[] } | null | undefined;
  },
  botId: string,
  threadId: string,
): string | null {
  const bot = store.bot(botId);
  if (!bot) return null;
  if (bot.threadId === threadId || store.taskByThread(botId, threadId)) return bot.name;
  const room = store.groupByThread(threadId);
  return room && !room.dm && !bot.hidden && room.memberIds.includes(botId) ? bot.name : null;
}

const ask = z.object({
  botId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  text: z.string().trim().min(1).max(SIDE_QUESTION_MAX_CHARS),
  sideId: z.string().refine(isSideId).optional(),
}).strict();
const dropPath = /^\/api\/side-question\/([\w-]{1,100})$/;
const dropBody = z.object({ botId: z.string().min(1).max(200), threadId: z.string().min(1).max(200) }).strict();

export function createSideQuestionRoutes(deps: SideQuestionDeps): RouteHandler {
  // A follow-up is answered from the turns before it, so a side conversation takes one at a time.
  const answering = new Set<string>();
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const dropped = dropPath.exec(path);
    if (dropped) {
      if (method !== "DELETE") return json(res, 405, { error: "Use DELETE." });
      let raw: unknown;
      try { raw = await readBody(req, 1_024); } catch { return json(res, 400, { error: "Send botId and threadId." }); }
      const owner = dropBody.safeParse(raw);
      if (!owner.success) return json(res, 400, { error: "Send botId and threadId." });
      deps.conversations.drop(dropped[1]!, { ...owner.data, actor: deps.actor(auth) });
      return json(res, 200, {});
    }
    if (path !== SIDE_QUESTION_PATH) return PASS;
    if (method !== "POST") return json(res, 405, { error: "Use POST." });
    let raw: unknown;
    try { raw = await readBody(req, SIDE_QUESTION_MAX_CHARS * 4 + 1_024); } catch { return json(res, 400, { error: "Send botId, threadId and text." }); }
    const parsed = ask.safeParse(raw);
    if (!parsed.success) return json(res, 400, { error: "Send botId, threadId and text." });
    const { botId, threadId, text, sideId } = parsed.data;
    const botName = deps.ownerName(botId, threadId);
    if (!botName || !deps.sees(auth, threadId) || !deps.mayChat(auth, botId)) return json(res, 404, { error: "No such conversation." });
    const owner = { botId, threadId, actor: deps.actor(auth) };
    const side = sideId === undefined ? null : deps.conversations.get(sideId, owner);
    if (sideId !== undefined && !side) return json(res, 404, userError("serverError.sideQuestion.ended"));
    // Checked before the call, so a full conversation never pays for an answer it cannot keep.
    if (side && sideConversationFull(side)) return json(res, 409, userError("serverError.sideQuestion.full"));
    if (side && answering.has(side.id)) return json(res, 409, userError("serverError.sideQuestion.busy"));
    const context = sideContext(deps.messages(threadId), side?.anchorId, botId);
    if (!context) return json(res, side ? 404 : 409, userError(side ? "serverError.sideQuestion.ended" : "serverError.sideQuestion.noText"));
    const refused = deps.refusal(botId, threadId);
    if (refused) return json(res, 409, { error: refused });
    const writer = deps.writer(botId, threadId, auth);
    if (!writer) return json(res, 409, userError("serverError.sideQuestion.unavailable"));
    if (side) answering.add(side.id);
    const stop = new AbortController();
    const gone = () => { if (!res.writableFinished) stop.abort(); };
    res.once("close", gone);
    let answer: string;
    try {
      answer = clippedAnswer(await writer.generateText(
        sideQuestionPrompt({ botName, context: context.rows, earlier: side?.turns ?? [], question: text }),
        { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(SIDE_QUESTION_TIMEOUT_MS)]), timeoutMs: SIDE_QUESTION_TIMEOUT_MS, maxOutputTokens: SIDE_ANSWER_MAX_TOKENS },
      ));
    } catch (error) {
      if (res.writableEnded || res.destroyed) return;
      const spendCap = error instanceof Error && "code" in error && error.code === "spend_cap";
      return json(res, spendCap ? 409 : 502, spendCap ? { error: error.message, code: "spend_cap" } : userError("serverError.sideQuestion.failed"));
    } finally {
      if (side) answering.delete(side.id);
      res.off("close", gone);
    }
    if (res.writableEnded || res.destroyed) return;
    if (!answer) return json(res, 502, userError("serverError.sideQuestion.failed"));
    const saved = deps.conversations.add(side?.id, owner, context.anchorId, text, answer);
    if (saved === "gone") return json(res, 404, userError("serverError.sideQuestion.ended"));
    if (saved === "full") return json(res, 409, userError("serverError.sideQuestion.full"));
    return json(res, 200, { sideId: saved.id, text: answer } satisfies SideQuestionAnswer);
  };
}
