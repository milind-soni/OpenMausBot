import type { ServerText } from "../../shared/server-text.ts";
import { noticeFailure } from "../chat-notices.ts";
import type { ModelCatalog } from "../contracts.ts";
import { replacementForRetired } from "../model-manifest/manifest.ts";
import { providerReason } from "./engine-errors.ts";
import { ChatHttpError } from "./openai-chat-refusals.ts";
import { isOpenAIAddress } from "./openai-responses.ts";

const NOT_FOUND = " (model_not_found)";

/** The model OpenAI names in place of one it has shut down. Only at OpenAI's own address: another server may go on serving
 * a model of that name. */
export function openAIReplacement(apiUrl: unknown, model: string): string | null {
  return typeof apiUrl === "string" && isOpenAIAddress(apiUrl) ? replacementForRetired(model) : null;
}

/** The failure of a turn on a model OpenAI shut down, when this connection offers the replacement OpenAI names. `said` is the
 * error's line with its secrets masked. OpenAI answers `model_not_found` also for a model that never existed and for one
 * the key may not use, so its own table of shutdowns decides which it is. */
export function retiredModelFailure(error: unknown, said: string, at: { apiUrl: string; model: string; catalog: ModelCatalog }): { message: string; text: ServerText } | undefined {
  if (!(error instanceof ChatHttpError) || !said.endsWith(NOT_FOUND)) return undefined;
  const replacement = openAIReplacement(at.apiUrl, at.model);
  if (!replacement || !at.catalog.options.some((option) => option.id === replacement)) return undefined;
  const says = providerReason(said.slice(0, -NOT_FOUND.length));
  const detail = ` (HTTP ${error.status}${says ? `; OpenAI says: "${says}"` : ""})`;
  return noticeFailure("chat.notice.modelRetired", { provider: "OpenAI", model: at.model, replacement, detail });
}
