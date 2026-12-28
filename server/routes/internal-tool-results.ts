import { TOOL_RESULT_MAX_CHARS, type ToolResults } from "../tool-results.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface InternalToolResultRouteDeps {
  capability: { botId: string; threadId: string };
  readBody(): Promise<unknown>;
  toolResults: Pick<ToolResults, "save" | "read">;
}

/** Stores and pages overflowed internal tool outputs scoped to a single bot conversation. */
export function createInternalToolResultRoutes(deps: InternalToolResultRouteDeps): RouteHandler {
  const { capability, readBody, toolResults } = deps;
  return async ({ res, url, path, method, json }) => {
    if (path !== "/api/internal/tool-result") return PASS;

    if (method === "POST") {
      const body = await readBody() as { text?: unknown; truncated?: unknown } | null | undefined;
      if (
        !body
        || typeof body !== "object"
        || Array.isArray(body)
        || typeof body.text !== "string"
        || !body.text
        || body.text.length > TOOL_RESULT_MAX_CHARS
        || (body.truncated !== undefined && typeof body.truncated !== "boolean")
      ) {
        return json(res, 400, { error: "Expected bounded text and an optional truncated boolean." });
      }
      return json(res, 201, toolResults.save(capability, body.text, body.truncated));
    }

    if (method === "GET") {
      const id = url.searchParams.get("id") ?? "";
      const offset = Number(url.searchParams.get("offset") ?? "0");
      if (!/^r-[0-9a-f-]{36}$/.test(id) || !Number.isSafeInteger(offset) || offset < 0) {
        return json(res, 400, { error: "Expected a saved result id and a non-negative integer offset." });
      }
      const result = toolResults.read(capability, id, offset);
      return result
        ? json(res, 200, result)
        : json(res, 404, { error: "Saved result unavailable in this bot's conversation, expired, or offset out of range. Do not repeat an action to retrieve its output." });
    }

    return PASS;
  };
}
