import { cloudHomeConfigured } from "../cloud-home.ts";
import { hostTimeZone } from "../turn-clock.ts";
import { INVALID_ENCRYPTED_CONTENT, USAGE_LIMIT } from "./retry.ts";
import { CODEX_USAGE_LIMIT_REACHED } from "../../shared/codex-usage-limit.ts";
import type { ServerText } from "../../shared/server-text.ts";
import { noticeFailure, noticePlan } from "../chat-notices.ts";
import { plainRecord } from "./codex-app-approval.ts";

/** How a Codex turn reaches OpenAI: OpenMausBot's ChatGPT plan, Codex's own sign-in, or any other provider. */
export type CodexRoute = "plan" | "own" | "other";

// codex-cli 0.160.1 holding no login sends no Authorization header and gets this 401.
export const CODEX_MISSING_CREDENTIALS = /missing bearer or basic authentication/i;

// codex-cli 0.167.0's app-server takes a cross-process writer lock on a loaded thread (codex-rs/rollout/src/writer_lock.rs);
// a second app-server's thread/resume gets this rejection while the first still holds it.
const CODEX_THREAD_BUSY = /\bthread\b[^\n]*\balready has an active writer\b/;

export function codexNotSignedIn(): string {
  return `Codex isn't signed in on this computer.${cloudHomeConfigured() ? " Sign-ins don't copy over when you move to My Cloud." : ""} Sign in to Codex in Settings → AI → Providers, on Codex.`;
}

/** Codex's own words name ChatGPT's plans ("Upgrade to Pro"), which read as MausBot's. codex-cli 0.160.1 ends them
 * with "Try again at 5:23 PM." or "…or try again at Oct 17th, 2026 5:23 PM.", in its local time. */
export function codexLimitMessage(said: string, timeZone = hostTimeZone()): string {
  const resets = /\btry again at ([^.]+)/i.exec(said)?.[1]?.trim();
  return `${CODEX_USAGE_LIMIT_REACHED}${noticePlan() ? " This is OpenAI's limit, not your MausBot plan." : ""} ${resets
    ? `It resets at ${resets} (${timeZone}). Until then, manage your Codex usage in ChatGPT or switch this bot to another AI.`
    : "Manage your Codex usage in ChatGPT, or switch this bot to another AI until it resets."}`;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function clockHours(hour: string, meridiem: string): number {
  return (Number(hour) % 12) + (meridiem.toUpperCase() === "PM" ? 12 : 0);
}

/** When Codex says its usage limit resets, from its words "try again at 5:23 PM" (today) or "try again at
 * Oct 17th, 2026 5:23 PM", in this computer's local time; undefined when it names no time. */
export function codexLimitResetsAt(said: string, now = Date.now()): number | undefined {
  if (!USAGE_LIMIT.test(said)) return undefined;
  const when = /\btry again at ([^.]+)/i.exec(said)?.[1]?.trim() ?? "";
  const time = /^(\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(when);
  if (time) {
    // codex-rs/protocol/src/error.rs format_retry_timestamp prints only the time, without seconds, when the reset is on
    // its own local date. A minute already begun is the reset arriving within it or just past, so it ends with the minute.
    const hour = clockHours(time[1]!, time[3]!);
    const minute = Number(time[2]);
    let at = new Date(now).setHours(hour, minute, 0, 0);
    // When a DST change repeats this hour, setHours gives the first of the two; once that has passed, Codex meant the second.
    const later = at + (new Date(at + 3 * 3_600_000).getTimezoneOffset() - new Date(at).getTimezoneOffset()) * 60_000;
    if (later > at && at + 59_999 < now && new Date(later).getHours() === hour && new Date(later).getMinutes() === minute) at = later;
    return at <= now ? at + 59_999 : at;
  }
  const dated = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(when);
  const month = dated ? MONTHS.indexOf(dated[1]!.toLowerCase()) : -1;
  if (!dated || month < 0) return undefined;
  const at = new Date(Number(dated[3]), month, Number(dated[2]), clockHours(dated[4]!, dated[6]!), Number(dated[5]), 0, 0).getTime();
  return Number.isFinite(at) ? at : undefined;
}

/** The runtime.error fields a Codex usage-limit refusal adds: that it is one, for the whole account or for one model
 * ("You've hit your usage limit for gpt-6.1-sol. Switch to another model now…"), and when it resets, if Codex said. */
export function codexLimitFacts(raw: string, route: CodexRoute, codexErrorInfo?: unknown): { limit?: "engine" | "model"; limitResetsAt?: number } {
  if (codexErrorInfo !== "usageLimitExceeded" && !USAGE_LIMIT.test(raw) && !raw.includes("subscription_sharing_usage_limit_exceeded")) return {};
  const at = route === "own" ? codexLimitResetsAt(raw) : undefined;
  return { limit: /\busage limit for \S+?\.(?:\s|$)/i.test(raw) ? "model" : "engine", ...(at === undefined ? {} : { limitResetsAt: at }) };
}

// ChatGPT's words, reported 2026-11-03, for a model its /models lists but the plan can't use through Codex:
// "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."
const PLAN_MODEL_REFUSED = /model is not supported when using Codex with a ChatGPT account/i;

// A ChatGPT plan takes only text, image and file input (2026-11-17 report on OpenMausBot 0.1.169): it refuses a request
// that carries audio with this code, and Codex keeps that audio in the saved session it resends every turn.
export function codexPlanUnsupportedInput(raw: string, route: CodexRoute): boolean {
  return route === "plan" && raw.includes("subscription_sharing_unsupported_capability");
}

/** A ChatGPT plan turn refused because the signed-in account can't use the selected model. */
export function codexPlanModelRefused(value: string, route: CodexRoute): boolean {
  return route === "plan" && PLAN_MODEL_REFUSED.test(value);
}

export function codexUserFailure(value: string, route: CodexRoute, codexErrorInfo?: unknown): { message: string; text?: ServerText } {
  return codexPlanModelRefused(value, route)
    ? noticeFailure("chat.notice.codexModelUnavailable")
    : { message: codexUserError(value, route, codexErrorInfo) };
}

export function codexUserError(value: string, route: CodexRoute, codexErrorInfo?: unknown): string {
  if (codexPlanModelRefused(value, route)) return noticeFailure("chat.notice.codexModelUnavailable").message;
  if (CODEX_THREAD_BUSY.test(value)) return codexThreadBusyHelp();
  if (route === "plan" && value.includes("subscription_sharing_usage_limit_exceeded")) {
    return "subscription_sharing_usage_limit_exceeded: Your ChatGPT plan usage limit was reached. Manage usage in ChatGPT Settings, or explicitly choose another provider.";
  }
  if (route === "own" && (codexErrorInfo === "usageLimitExceeded" || USAGE_LIMIT.test(value))) return codexLimitMessage(value);
  if (route === "own" && CODEX_MISSING_CREDENTIALS.test(value)) return codexNotSignedIn();
  if (value.includes("provider_not_configured")) {
    return route === "plan"
      ? "provider_not_configured: ChatGPT has not enabled this model for the selected account. Refresh models or reconnect ChatGPT plan in Settings. API billing will not be used."
      : "provider_not_configured: This Codex account cannot use the selected route. For the new ChatGPT plan models, choose ChatGPT plan in Settings → AI → Providers and Continue with ChatGPT, then select a model from that account.";
  }
  return value.slice(0, 400);
}

// Codex's own words when OpenAI refuses its stored ChatGPT login (codex-cli 0.160 login/src/auth).
const CODEX_SIGN_IN_REFUSED = /workspace routing discovery unauthorized|access token could not be refreshed|authentication session could not be refreshed|ChatGPT login is required|auth data is not available|please (?:log out and )?sign in again/i;

/** A turn error saying Codex's own sign-in was refused (`unauthorized`, a model-backend 401, or its
 * sign-in words). A 401 from an MCP server or tool reaches the model as a tool result, never here. */
export function codexSignInRefused(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { message, codexErrorInfo: info } = error as { message?: unknown; codexErrorInfo?: unknown };
  if (info === "unauthorized") return true;
  if (info && typeof info === "object" &&
    Object.values(info).some((variant) => (variant as { httpStatusCode?: unknown } | null)?.httpStatusCode === 401)) return true;
  return typeof message === "string" && CODEX_SIGN_IN_REFUSED.test(message);
}

export const CODEX_SIGN_IN_EXPIRED = "Codex's ChatGPT sign-in has expired. Sign in again in Settings → AI → Providers, on Codex.";

export function codexSignInExpired(raw: string): string {
  return `${CODEX_SIGN_IN_EXPIRED} Codex said: ${raw.slice(0, 300)}`;
}

export class CodexRpcError extends Error {
  code: unknown;
  data: unknown;

  constructor(error: { code?: unknown; message?: string; data?: unknown }) {
    super(error.message ?? JSON.stringify(error));
    this.code = error.code;
    this.data = error.data;
  }
}

/** Codex refused this thread because another Codex app or process still has it loaded. */
export const codexThreadBusy = (error: unknown): boolean =>
  error instanceof CodexRpcError && CODEX_THREAD_BUSY.test(error.message);

export function codexThreadBusyHelp(): string {
  return "This conversation is open in another Codex app or process, which still has it. Close the conversation there or quit the other Codex app, then send this message again. MausBot did not stop the other run.";
}

export function missingNativeCodexThread(error: unknown, cursor: string): boolean {
  // Codex's local thread/resume rejection, verified with an empty native home; unknown versions fail closed.
  return error instanceof CodexRpcError && error.code === -32600 &&
    error.message === `no rollout found for thread id ${cursor}`;
}

/** codex-cli 0.167.0 refuses to resume a session saved under another provider: "This chat uses custom, but your current
 * provider is magpie. Switch to custom to continue.", with data { type: "modelProviderMismatch" }. codex-cli 0.169.0
 * refuses while loading the configuration, with no data: "failed to load configuration: Cannot change this thread's
 * model provider from `a` to `b` on resume." */
export const codexProviderMismatch = (error: unknown): boolean =>
  error instanceof CodexRpcError && (
    (error.code === -32600 && plainRecord(error.data)?.type === "modelProviderMismatch") ||
    /Cannot change this thread's model provider from .+ to .+ on resume/.test(error.message));

/** Codex refuses to resume an archived session: "session <id> is archived. Run `codex unarchive <id>` to unarchive it first." */
export const archivedNativeCodexThread = (error: unknown, cursor: string): boolean =>
  error instanceof CodexRpcError && error.message.includes(cursor) && /\bis archived\b/.test(error.message);

export function codexInvalidEncryptedContent(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { message, additionalDetails, codexErrorInfo, data } = error as {
    message?: unknown; additionalDetails?: unknown; codexErrorInfo?: unknown; data?: unknown;
  };
  for (const field of [message, additionalDetails, codexErrorInfo]) {
    if (typeof field === "string" && INVALID_ENCRYPTED_CONTENT.test(field)) return true;
  }
  return [codexErrorInfo, data].some((detail) => Boolean(detail && typeof detail === "object" && INVALID_ENCRYPTED_CONTENT.test(JSON.stringify(detail))));
}

/** A strict-resume turn can rebuild from the chat when Codex no longer has the thread, keeps it under another provider,
 * rejects encrypted reasoning state on resume, or another Codex app or process still holds its writer lock. `busy` tells
 * the turn which notice to show. */
export function codexResumeRebuild(error: unknown, cursor: string, recoveryText: string | undefined): { busy: boolean } | null {
  if (!recoveryText?.trim()) return null;
  const busy = codexThreadBusy(error);
  return missingNativeCodexThread(error, cursor) || archivedNativeCodexThread(error, cursor) ||
    codexProviderMismatch(error) || (error instanceof CodexRpcError && codexInvalidEncryptedContent(error)) || busy
    ? { busy } : null;
}
