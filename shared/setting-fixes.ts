// The setting that fixes a failed turn, read from its stored row: another model for the bot (its AI is out of credits,
// at a usage or rate limit, overloaded, or cannot run this model), the AI's sign-in, or the workspace's spend limit.
// Null for anything a setting does not fix.
import { failedTurnCause, type FailedTurnTool } from "./failed-turn.ts";
import { typedOpenCodeModel } from "./opencode-model-id.ts";

export type SettingFix = "model" | "sign-in" | "spend-limit";

/** How our own spend-cap refusal (server/spend.ts) begins; no provider's words about its own limits begin this way. */
export const SPEND_LIMIT_REFUSAL = "this workspace has reached its monthly spend limit";

/** On the row of a turn a team's limit refused, in the team's own words: its `tool.nameCode`. */
export const TEAM_LIMIT_ROW = "team-limit";

const MODEL_NOTICES = /^chat\.notice\.(?:usageLimit\w*|claudeExtraUsage|claudeLimit\w*|toolCount\w*|modelNoRoute\w*)$/;
/** engine-errors.ts's own sentences for an AI that is out of credits, limited, overloaded or failing. */
const MODEL_WORDS = /\baccount is out of credits\b|\bhit a rate limit\b|\bhas reached its usage limit\b|\busage limit is used up\b|\bis overloaded right now\b|\bhad a temporary server problem\b|\bswitch (?:this|the) bot to another (?:AI|model)\b/i;
const SIGNED_OUT = /\b(?:is signed out|isn't signed in|sign in again|sign-in has expired)\b/i;

/** The server's own sentences for a model the bot can no longer run; each names it. */
const MODEL_GONE = new Set(["chat.notice.modelRetired", "chat.notice.modelNoRoute"]);

/** The provider has no such model for this key. Chat providers close their line with this code; a gateway also sends it with
 * a 429 or 5xx while its model is only busy. */
function modelIsGone(tool: Pick<FailedTurnTool, "name" | "nameCode">): boolean {
  if (tool.nameCode && MODEL_GONE.has(tool.nameCode)) return true;
  return tool.name.endsWith("(model_not_found)") && !/^(?:429|5)/.test(/\bHTTP (\d{3})\b/.exec(tool.name)?.[1] ?? "");
}

/** Whether the row says its bot cannot run the saved model `model` any more. A row outlives a switch to another model, and a
 * conversation can run on a model its bot doesn't. */
export function saysModelIsGone(tool: Pick<FailedTurnTool, "name" | "nameCode" | "nameParams">, model: string): boolean {
  if (tool.nameCode && MODEL_GONE.has(tool.nameCode)) return tool.nameParams?.model === (typedOpenCodeModel(model) ?? model);
  return modelIsGone(tool) && (tool.name.match(/[\w.:/@+-]+/g) ?? []).some((word) => word.replace(/[.:]+$/, "") === model);
}

export function settingFix(tool: Pick<FailedTurnTool, "name" | "nameCode" | "setup">): SettingFix | null {
  const cause = failedTurnCause(tool.name);
  if (cause === null) return null;
  if (cause.toLowerCase().includes(SPEND_LIMIT_REFUSAL) || tool.nameCode === TEAM_LIMIT_ROW) return "spend-limit";
  if (tool.nameCode && MODEL_NOTICES.test(tool.nameCode)) return "model";
  if (MODEL_WORDS.test(cause) || modelIsGone(tool)) return "model";
  if (tool.setup && SIGNED_OUT.test(cause)) return "sign-in";
  return null;
}
