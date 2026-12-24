// A bot's show_draft block: text it wrote for the person to reuse, drawn as a block they edit in place. The bot's call
// writes it; the person's Save replaces its text, so a reload, the phone and the bot's next turn read their version.
import { z } from "zod";

import { DRAFT_BLOCK_LIMITS, DRAFT_BLOCK_PATH, type DraftBlockCardData } from "../shared/draft-block.ts";
import { speakerIn, type AgentCardArgs, type AgentCardResult, type AgentCardStore } from "./chat-widgets.ts";
import { redactSecretsInText } from "./redact.ts";
import type { RequestAuth } from "./request-auth.ts";
import { PASS, type RouteHandler } from "./routes/table.ts";
import { userError } from "./user-errors.ts";

/** The message's own text: what a client without the block, a copy of the conversation and the bot's next turn read. */
export const draftBlockText = (block: Pick<DraftBlockCardData, "title" | "text">): string =>
  block.title ? `${block.title}\n\n${block.text}` : block.text;

export function createDraftBlock(args: Omit<AgentCardArgs, "input"> & { input: Record<string, unknown> }): AgentCardResult {
  const { store, bot, threadId, input } = args;
  if (typeof input.text !== "string" || !input.text.trim() || input.text.length > DRAFT_BLOCK_LIMITS.text) {
    return { ok: false, status: 400, error: `text: give the words to show, up to ${DRAFT_BLOCK_LIMITS.text} characters.` };
  }
  if (input.title !== undefined && (typeof input.title !== "string" || input.title.length > DRAFT_BLOCK_LIMITS.title)) {
    return { ok: false, status: 400, error: `title: a short plain name, up to ${DRAFT_BLOCK_LIMITS.title} characters.` };
  }
  const given = typeof input.title === "string" ? input.title.trim() : "";
  const title = redactSecretsInText(given);
  const text = redactSecretsInText(input.text);
  const block: DraftBlockCardData = { botId: bot.id, ...(title ? { title } : {}), text };
  const message = store.appendMessage(threadId, { role: "bot", kind: "text", text: draftBlockText(block), draftBlock: block, ...speakerIn(store, threadId, bot) });
  args.authored?.(message.id);
  return { ok: true, messageId: message.id, ...(text !== input.text || title !== given ? { masked: true as const } : {}) };
}

export interface DraftBlockRouteDeps {
  store: Pick<AgentCardStore, "messagesFor" | "patchMessage">;
  sees(auth: RequestAuth, threadId: string): boolean;
  /** A room shows the block view-only. */
  inRoom(threadId: string): boolean;
  mayChat(auth: RequestAuth, botId: string): boolean;
  now?(): number;
}

const saveBody = z.object({
  threadId: z.string().min(1).max(200),
  messageId: z.string().min(1).max(200),
  text: z.string().max(DRAFT_BLOCK_LIMITS.text).refine((text) => text.trim().length > 0),
}).strict();

/** Save: the person's edited version replaces the block's text. */
export function createDraftBlockRoutes(deps: DraftBlockRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== DRAFT_BLOCK_PATH) return PASS;
    if (method !== "POST") return json(res, 405, { error: "Use POST." });
    let raw: unknown;
    try { raw = await readBody(req, DRAFT_BLOCK_LIMITS.text * 4 + 4_096); } catch { return json(res, 400, { error: "Send threadId, messageId and text." }); }
    const parsed = saveBody.safeParse(raw);
    if (!parsed.success) return json(res, 400, { error: "Send threadId, messageId and text." });
    const { threadId, messageId, text } = parsed.data;
    const block = deps.sees(auth, threadId) && !deps.inRoom(threadId)
      ? deps.store.messagesFor(threadId).find((message) => message.id === messageId)?.draftBlock
      : undefined;
    if (!block || !deps.mayChat(auth, block.botId)) return json(res, 404, userError("serverError.draftBlock.notHere"));
    const next: DraftBlockCardData = { ...block, text: redactSecretsInText(text), editedAt: (deps.now ?? Date.now)() };
    deps.store.patchMessage(threadId, messageId, { text: draftBlockText(next), draftBlock: next });
    return json(res, 200, { ok: true });
  };
}
