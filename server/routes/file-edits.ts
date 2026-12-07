import { FILE_EDIT_LIMITS } from "../../shared/file-edit.ts";
import type { FileEdits } from "../file-edits.ts";
import { messageReferencesFile } from "../message-file.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Message, Store } from "../store.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const ROUTE = /^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)\/file\/edit\/(open|save|version)$/;
/** JSON escapes can grow the text; anything past this could never be a file within FILE_EDIT_LIMITS.bytes. */
const BODY_LIMIT = FILE_EDIT_LIMITS.bytes * 2 + 64 * 1024;

export interface FileEditRouteDeps {
  store: Pick<Store, "botByThread" | "messagesFor">;
  sees(auth: RequestAuth, threadId: string): boolean;
  mayEdit(auth: RequestAuth, botId: string): boolean;
  /** Why this person may not change this conversation (a Cloud guest's other conversations), or null. */
  threadRefusal(auth: RequestAuth, threadId: string): string | null;
  /** The bot's own folders for this conversation, never the app's stored attachments. */
  roots(botId: string, threadId: string): string[];
  paused(): boolean;
  edits: FileEdits;
}

/** The bot's own file a message's file stands for: a linked file itself, or the file an attached copy was made from.
 * Security: only a file this exact bot message shares; never a person's upload or a stored copy. */
export function handEditTarget(message: Pick<Message, "role" | "kind" | "text" | "attachments">, href: string): string | null {
  if (message.role !== "bot") return null;
  const attached = message.attachments?.find((attachment) => attachment.path === href);
  if (attached) return attached.kind === "file" && typeof attached.source === "string" && attached.source ? attached.source : null;
  return message.kind === "text" && messageReferencesFile(message.text ?? "", href) ? href : null;
}

function errorBody(error: unknown): { status: number; body: { error: string; code?: string } } {
  const { status, code, message } = (error ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof status !== "number" || status < 400 || status >= 500) return { status: 500, body: { error: "the file could not be saved" } };
  return { status, body: { error: typeof message === "string" && message ? message : "the file could not be saved", ...(typeof code === "string" ? { code } : {}) } };
}

export function createFileEditRoutes(deps: FileEditRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const m = path.match(ROUTE);
    if (!m || method !== "POST") return PASS;
    const [, threadId, messageId, action] = m as unknown as [string, string, string, "open" | "save" | "version"];
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }
    const bot = deps.store.botByThread(threadId);
    if (!bot || !deps.sees(auth, threadId)) return json(res, 404, { error: "no such conversation" });
    if (!deps.mayEdit(auth, bot.id)) return json(res, 403, { error: "you can't change this bot's files", code: "not_allowed" });
    const read = await readBody(req, BODY_LIMIT).then((body: unknown) => ({ body }), (error: unknown) => ({ failed: errorBody(error) }));
    if ("failed" in read) return json(res, read.failed.status, read.failed.body);
    const body = read.body as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "the request must be a JSON object" });
    if (!deps.sees(auth, threadId)) return json(res, 404, { error: "no such conversation" });
    const message = deps.store.messagesFor(threadId).find((candidate) => candidate.id === messageId);
    if (!message) return json(res, 404, { error: "no such message" });
    const href = typeof body.path === "string" && body.path.length <= FILE_EDIT_LIMITS.path ? body.path : "";
    const target = href ? handEditTarget(message, href) : null;
    if (!target) return json(res, 403, { error: "that message does not share a file you can edit", code: "not_editable" });
    const roots = deps.roots(bot.id, threadId);
    try {
      if (action === "open") return json(res, 200, { path: target, ...(await deps.edits.open(threadId, target, roots)) });
      if (action === "version") {
        if (typeof body.id !== "string") return json(res, 400, { error: "id is required" });
        return json(res, 200, await deps.edits.version(threadId, target, roots, body.id));
      }
      if (typeof body.text !== "string" || typeof body.base !== "string") return json(res, 400, { error: "text and base are required" });
      const refused = deps.threadRefusal(auth, threadId);
      if (refused) return json(res, 403, { error: refused, code: "not_allowed" });
      if (deps.paused()) return json(res, 409, { error: "files can't be saved while a backup or move is running", code: "paused" });
      return json(res, 200, await deps.edits.save({ threadId, target, roots, text: body.text, base: body.base, force: body.force === true }));
    } catch (error) {
      const failed = errorBody(error);
      return json(res, failed.status, failed.body);
    }
  };
}
