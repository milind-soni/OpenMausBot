// What a bot's ask is, read from the request the engine raised rather than from its words.
import type { AskQuestion } from "../../shared/ask-question.ts";
import { isOutboundTool } from "../../shared/outbound.ts";

/** The question tools the app's engines ask with: Claude Code's own AskUserQuestion, and `ask_user`, the name the
 * Claude engine's question tool, Codex, ACP agents, Muse and the OpenAI-compatible chat engine raise their asks under. */
const ASK_TOOLS: ReadonlySet<string> = new Set(["askuserquestion", "ask_user"]);

export interface AskRequest {
  tool?: string;
  summary?: string;
  asks?: readonly AskQuestion[];
  choices?: readonly string[];
  declinable?: boolean;
  requiresExplicitApproval?: boolean;
}

/** "person": the request's own shape says only the person answers it: an MCP elicitation form, which reads its answer back
 * into the server's schema; a request that must be declinable or that asks to widen a sandbox; an answer that has to be
 * one of the asker's option ids; several questions at once; a fixed choice that parsed into no question; or a tool that
 * sends, posts, publishes or pays. "choice": one question asked with a known question tool, answered in words. "unknown":
 * anything else. Security: below Full access only a "choice" may be answered by a bot instead of the person. */
export function askKind(ask: AskRequest): "choice" | "person" | "unknown" {
  const tool = ask.tool?.trim() ?? "";
  // A tool's name, not a title some engines raise a prompt under: words are no tool, and are not read as one.
  const named = tool !== "" && !/\s/.test(tool);
  if (ask.declinable || ask.requiresExplicitApproval || tool === "mcp" || tool.startsWith("mcp__") || (named && isOutboundTool(tool, ask.summary))) return "person";
  const count = ask.asks?.length ?? 0;
  if (count > 1 || ask.asks?.some((one) => one.custom === false) || (count === 0 && (ask.choices?.length ?? 0) > 0)) return "person";
  return count <= 1 && ASK_TOOLS.has(tool.toLowerCase()) ? "choice" : "unknown";
}
