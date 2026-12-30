import { z } from "zod";
import type { FeedbackRequest, FeedbackResponse } from "../../shared/chat-feedback.d.ts";
import type { FeedbackCheck } from "../chat-feedback.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const id = z.string().min(1).max(200);
const request = z.object({ botId: id, threadId: id, sendId: id, answerId: id }).strict();

export function createChatFeedbackRoute(current: (auth: RequestAuth, request: FeedbackRequest) => FeedbackCheck | undefined): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/chat-feedback") return PASS;
    if (method !== "POST") return json(res, 405, { error: "Use POST." });
    const parsed = request.safeParse(await readBody(req, 4096).catch(() => null));
    if (!parsed.success) return json(res, 400, { error: "Invalid feedback request" });
    const check = current(auth, parsed.data);
    const result = await check?.decide();
    if (res.destroyed || res.writableEnded) return;
    const draft = result?.kind === "feedback" && current(auth, parsed.data) ? result.preference : null;
    return json(res, 200, { draft } satisfies FeedbackResponse);
  };
}
