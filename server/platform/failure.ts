// Why a tenant's chat run failed, as one of the SDK's fixed codes (RunFailure). Security invariant: only a code leaves
// here. The cause it is read from holds the provider's own words, which can name a key, a path or an account.
import { z } from "zod";
import { isStoppedTurnName } from "../../shared/client-cancel.ts";
import { failedTurnCause } from "../../shared/failed-turn.ts";
import { fixedCode, START_CODES } from "../cloud-health.ts";
import { engineFailureKind, httpStatusOf } from "../drivers/engine-errors.ts";
import { classifyError } from "../drivers/retry.ts";
import { rejectsKey } from "../key-rejections.ts";
import type { Message } from "../store.ts";

/** Closed, unlike the SDK's RunFailure: the compiler refuses any other words as a code. */
export type FailureCode = "busy" | "usage_limit" | "spend_cap" | "engine_auth" | "engine_missing" | "model_unknown" | "provider_limit" | "timeout" | "internal";

const refusedStart = z.object({ code: z.enum(["busy", "usage_limit", "spend_cap"]) });

/** The code for a message the bot refused before a turn began; none when the refusal names none of these. */
export const startFailure = (error: unknown): FailureCode | undefined => refusedStart.safeParse(error).data?.code;

const NOT_RUNNABLE = /^`[^`\n]{1,200}` isn't executable\b/;
/** The watchdog's own lines: a silent turn, a command that never ended, a turn past its time. */
const STOPPED_FOR_TIME = /\bfor \d+ minutes\b[^\n]* — the turn was stopped$/;
const LIMIT_USED_UP = /\b(?:limit is|credits are) used up\b/i;
const NO_KEY = /^no (?:[\w.]+ ){0,4}API key\b/i;
/** A model the account or the provider does not have, in the words the providers and their CLIs use. */
const NO_MODEL = new RegExp([
  "\\bmodel_not_found\\b", "\\bno endpoints found for\\b", "\\bnot a valid model\\b", "\\bmodel isn't available\\b",
  "\\bdoes not have access to model\\b", "\\bnot_found_error\\b[^\\n]{0,80}\\bmodel:",
  "\\bmodels?\\b[^\\n]{0,160}?\\b(?:does not exist|may not exist|(?:is )?not found|is not supported when using)\\b",
].join("|"), "i");
const BY_CLASS: Readonly<Record<string, FailureCode>> = {
  auth: "engine_auth", quota: "provider_limit", rate_limited: "provider_limit", unknown_model: "model_unknown", timeout: "timeout",
};

function codeOf(cause: string, tool: NonNullable<Message["tool"]>): FailureCode {
  const fixed = fixedCode(cause);
  if (fixed === START_CODES.notInstalled || NOT_RUNNABLE.test(cause)) return "engine_missing";
  if (fixed === "stalled" || STOPPED_FOR_TIME.test(cause)) return "timeout";
  if (fixed?.startsWith("trial_") || tool.trialCredit) return "provider_limit";
  if (fixed) return "internal";
  if (rejectsKey(httpStatusOf(cause) ?? 0, cause) || NO_KEY.test(cause)) return "engine_auth";
  const kind = engineFailureKind(cause);
  if (tool.limitResetsAt || kind === "credits" || kind === "usage_limit" || kind === "rate_limit" || LIMIT_USED_UP.test(cause)) return "provider_limit";
  if (NO_MODEL.test(cause)) return "model_unknown";
  // A row fixed by setting something up, and by neither installing nor updating the engine, is a sign-in.
  return BY_CLASS[classifyError({ text: cause }).reason] ?? (tool.setup && !tool.claudeUpdate ? "engine_auth" : "internal");
}

/** Whether the bot's last words among `lines` end its answer. They don't when the turn failed or was stopped after them,
 * unless its answer had come back and only a step failed (`partial`). `failed`: the turn did, with or without a line yet. */
export function answered(lines: readonly Message[], failed: boolean): boolean {
  const last = lines.findLastIndex((line) => line.role === "bot" && line.kind === "text" && !!line.text?.trim());
  if (last < 0) return false;
  const end = lines.slice(last).find(({ tool }) => tool && (isStoppedTurnName(tool.name) || (tool.ok === false && failedTurnCause(tool.name) !== null)));
  return lines[last]!.turnSucceeded === true || (end ? end.tool?.partial === true : !failed);
}

/** The code for the last failed turn among `lines`; `internal` when it left no line or its cause is not one of these. */
export function runFailure(lines: readonly Message[]): FailureCode {
  for (const { tool } of lines.toReversed()) {
    const cause = tool?.ok === false ? failedTurnCause(tool.name) : null;
    if (tool && cause !== null) return codeOf(cause, tool);
  }
  return "internal";
}
