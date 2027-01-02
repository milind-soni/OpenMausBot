// Transient-failure classification and capped backoff for turn drivers: a provider hiccup
// (429/5xx/overloaded/reset) gets up to MAX_ATTEMPTS tries, an auth or request-shape problem none.
import type { ProviderErrorCode } from "../contracts.ts";
import { isProviderSafetyBlock } from "../../shared/provider-safety.ts";

export const RETRY_MAX_ATTEMPTS = 3;

/** Backoff schedule before attempt N (N is 1-based over retries): 1s / 3s / 8s. */
export const BACKOFF_BASE_MS = [1_000, 3_000, 8_000] as const;

export type TransientReason =
  | "rate_limited"
  | "overloaded"
  | "server_error"
  | "connection_reset"
  | "timeout"
  | "stream_cut";

export type TerminalReason =
  | "auth"
  | "quota"
  | "unknown_model"
  | "invalid_request"
  | "not_found"
  | ProviderErrorCode
  | "terminal_exit"
  | "interrupted"
  | "unknown";

export interface ErrorClassification {
  transient: boolean;
  reason: string;
}

const TRANSIENT_PATTERNS: Array<{ pattern: RegExp; reason: TransientReason }> = [
  { pattern: /\b(?:429|rate.?limit|too many requests)\b/i, reason: "rate_limited" },
  { pattern: /\boverloaded\b|\bcapacity\b/i, reason: "overloaded" },
  { pattern: /\b5\d{2}\b|\binternal server error\b|\binternal service failure\b|\bServiceUnavailableError\b|\bbad gateway\b|\bservice unavailable\b/i, reason: "server_error" },
  // Codex's ChatGPT workspace routing lookup (codex-cli 0.160); only its "unauthorized" variant is a sign-in problem.
  { pattern: /\bworkspace routing discovery (?:failed|timed out)\b/i, reason: "server_error" },
  {
    pattern:
      /\b(?:econnreset|econnrefused|epipe|etimedout|eai_again|unexpected_eof_while_reading|connection reset|connection refused|socket hang up|network error|fetch failed)\b/i,
    reason: "connection_reset",
  },
  { pattern: /\btimeout(ed)?\b|\btimed? out\b/i, reason: "timeout" },
  // A provider stream cut: undici ends the read with the bare word "terminated", the SSE error chunk says "streaming completion error: terminated".
  { pattern: /\bstreaming completion error: terminated\b|^terminated\b|\bstream ended before completion\b/i, reason: "stream_cut" },
];

/** A subscription's usage running out: terminal even when phrased as a rate limit. Claude Code 2.1.295
 * says "You've hit your weekly limit · resets …", "…your session limit", "…your Opus limit", "…your
 * team's shared budget", "You're out of usage credits", "You're out of extra usage". An Anthropic API key at the
 * spend limit its owner set answers HTTP 400 "You have reached your specified API usage limits". */
export const USAGE_LIMIT = /(?<!\bnot\s+(?:your\s+|a\s+)?)\busage limit\b|\breached your (?:specified )?(?:API )?usage limits\b|\bhit your (?:(?!rate\b)[\w'’-]+ ){0,3}(?:limit|budget)\b|\b(?:weekly|daily|monthly|subscription|session|5-hour) limit reached\b|\bout of (?:usage(?: credits)?|extra usage|credits)\b/i;

/** An engine that cannot run the model it was given, whatever the turn: OpenCode 2.2.5 answers session/prompt for a model
 * it has no route to with `{code: -32603, message: "Internal error: Unsupported package for <provider>/<model>: …",
 * data: {service: "session", errorName: "provider.no-route"}}`. */
export const MODEL_NO_ROUTE = /\bunsupported package for\b|\bprovider\.no-route\b/i;
/** The same failure in the plain words a person is shown, which stay as final as the raw ones. */
export const MODEL_NO_ROUTE_PLAIN = /\bcan't use (?:the|this bot's) model\b|\bhas shut down the model\b/i;

const STATUS_404 = /\b404\b/;
const TRANSIENT_ENTITY_NOT_FOUND_PHRASE = /\brequested entity was not found\b/i;
const TRANSIENT_ENTITY_NOT_FOUND_MARKER = /\bNOT_FOUND\b|\bhad a temporary server problem\b/;
const PERMANENT_ENDPOINT_NOT_FOUND = /\b(?:invalid|unknown)\s+(?:endpoint|url|route|path)\b|\b(?:endpoint|route)\s+not\s+found\b|\bno\s+endpoints?\s+found\b/i;

/** Google Gemini and Antigravity intermittently answer HTTP 404 NOT_FOUND ("Requested entity was not found")
 * on transient edge routing or stale session state; genuine 404s stay terminal. */
export function isTransientEntityNotFound(text: string, status?: number | null): boolean {
  return (status === 404 || (status == null && STATUS_404.test(text)))
    && TRANSIENT_ENTITY_NOT_FOUND_PHRASE.test(text)
    && TRANSIENT_ENTITY_NOT_FOUND_MARKER.test(text)
    && !PERMANENT_ENDPOINT_NOT_FOUND.test(text);
}

/** OpenAI Responses API rejects resumed encrypted reasoning items that the current model or backend cannot decrypt:
 * "The encrypted content for item rs_... could not be verified. Reason: Encrypted content could not be decrypted or parsed." */
export const INVALID_ENCRYPTED_CONTENT =
  /\binvalid_encrypted_content\b|encrypted content[^\n]{0,120}could not be (?:verified|decrypted)/i;

const TERMINAL_PATTERNS: Array<{ pattern: RegExp; followedBy?: RegExp; reason: TerminalReason }> = [
  {
    pattern: /\b(?:40[13]|unauthorized|forbidden|invalid api key|missing bearer|authentication required|not logged in|logged out)\b/i,
    reason: "auth",
  },
  // every terminal pattern is read before the transient 429 one
  { pattern: USAGE_LIMIT, reason: "quota" },
  { pattern: /\b402\b|\bquota\b|\bbilling\b|\bsubscription\b/i, reason: "quota" },
  { pattern: /\bmodel not found\b|\bunknown model\b|\bdoes not exist for model\b|\bunsupported model\b/i, reason: "unknown_model" },
  { pattern: MODEL_NO_ROUTE, reason: "unknown_model" },
  { pattern: MODEL_NO_ROUTE_PLAIN, reason: "unknown_model" },
  { pattern: /\bHTTP 400\b/i, followedBy: /\bno models? loaded\b/i, reason: "unknown_model" },
  { pattern: /\bHTTP 40[04]\b/i, followedBy: /\bmodel_not_found\b/i, reason: "unknown_model" },
  { pattern: INVALID_ENCRYPTED_CONTENT, reason: "invalid_request" },
  { pattern: /\b400\b|\b422\b|\binvalid request\b|\binvalid_request_error\b|\bmalformed\b/i, reason: "invalid_request" },
  { pattern: STATUS_404, reason: "not_found" },
  { pattern: /\bno such thread\b|\bthread gone\b/i, reason: "not_found" },
  // A turn the user stopped must never come back as an auto-retry.
  { pattern: /\b(?:interrupted|cancelled by user)\b/i, reason: "interrupted" },
  { pattern: /\bcertificate[ _]verify[ _]failed\b/i, reason: "unknown" },
];

interface CliExit {
  exitCode: number | null;
  stderr?: string;
}

interface FailureText {
  text: string;
  status?: number | null;
}

type FailureInput = Error | CliExit | FailureText | null;

const messageOf = (err: FailureInput): string => {
  if (!err) return "";
  if (err instanceof Error) return `${err.message}${err.cause ? ` ${String(err.cause)}` : ""}`;
  if ("text" in err) return err.text;
  return [err.stderr ?? "", ""].join(" ").trim();
};

/** The three status-carrying forms the drivers' errors use (the STATUS pattern in engine-errors.ts):
 * Grok Build's "(status 409 …)", the chat drivers' "xAI HTTP 409: …" and Claude Code's "API Error: 409 …".
 * A bare number is not a status. The API Error form names the response's own status, so it matches wherever
 * it appears: a status quoted inside the provider's message never wins over it.
 * A status quoted from a nested backend error still must not shadow a transient failure the same string
 * reports in a later clause: a CLI stderr tail, or a chained cause (messageOf joins it after "Error: ").
 * Such a later status only decides when it opens its own report: the start of a line (a provider name
 * may precede it), or right after the cause marker. A status quoted mid-clause ("proxy said HTTP 409")
 * stays nested. */
const HTTP_STATUS = /\(status (\d{3})\b[^)]*\)|\bHTTP (\d{3})\b|\bAPI Error:? (\d{3})\b/i;

/** A link in a provider's message is where to read more, not what failed: Groq's per-minute limit ends with
 * "Upgrade to Dev Tier today at https://console.groq.com/settings/billing". A raw JSON body may write "/" as "\/", and a
 * line break after the link as "\n", which would join the next word. */
const LINK = /\bhttps?:(?:\\?\/){2}(?:[^\s"'`<>()[\]\\]|\\\/)+(?:\\[nrt])*/gi;

function terminalPatternText(message: string): string {
  const text = message.replace(LINK, "");
  const statusOffsets = new Set<number>();
  for (const match of text.matchAll(/\(status (\d{3})\b|\bHTTP (\d{3})\b|\bAPI Error:? (\d{3})\b/gi)) {
    statusOffsets.add(match.index + match[0].search(/\d{3}/));
  }
  if (!statusOffsets.size) return text;
  return text.replace(/\b(?:40[0-4]|422)\b/g, (status, offset: number) => statusOffsets.has(offset) ? status : "?");
}

function opensOwnReport(
  text: string,
  match: RegExpExecArray,
  gapStart: number,
  lineStart: number,
  lineHasMatch: boolean,
): boolean {
  const gap = text.slice(gapStart, match.index);
  const causeAt = gap.lastIndexOf("Error: ");
  if (causeAt !== -1 && /^[\w-]*\s*$/.test(gap.slice(causeAt + "Error: ".length))) return true;
  if (lineHasMatch) return false;
  const prefix = text.slice(lineStart, match.index).trim();
  return prefix === "" || /^[A-Za-z][\w.-]*$/.test(prefix);
}

/** The transient verdict a status carries on its own, if any: 5xx reads server_error here because this runs
 * before the body patterns, which would read the same number the same way — unless the report body says
 * overloaded, which keeps that reason, matching the report on its own. The body is the report itself: its
 * status form, the rest of its line, and the line after it, where a provider puts the detail. */
function transientStatusVerdict(
  status: number,
  provider: { openAi?: boolean },
  body = "",
): ErrorClassification | undefined {
  if (status === 429) return { transient: true, reason: "rate_limited" };
  if (status === 408) return { transient: true, reason: "timeout" };
  if (status === 409 && provider.openAi) return { transient: true, reason: "server_error" };
  if (status === 404 && isTransientEntityNotFound(body, status)) return { transient: true, reason: "server_error" };
  if (status >= 500 && status < 600) {
    return { transient: true, reason: /\boverloaded\b|\bcapacity\b/i.test(body) ? "overloaded" : "server_error" };
  }
  return undefined;
}

/** A failure line that names its HTTP status is decided by the status, not by numbers in its body: a 409
 * whose body says "max 500 tokens" is a request the provider will refuse again, not a server failure.
 * 429 stays a rate limit and 408 stays a timeout; 5xx stays with the body patterns (so 529 still reads
 * as overloaded). Any other 4xx is terminal, except a 409 from OpenAI: its SDK retries one by default,
 * so it reads as a server error when the caller says the endpoint is OpenAI's. A terminal 4xx quoted
 * from a nested backend error does not decide when a later clause reports a transient failure of its own. */
function httpStatusVerdict(text: string, provider: { openAi?: boolean }): ErrorClassification | undefined {
  const match = HTTP_STATUS.exec(text);
  const status = Number(match?.[1] ?? match?.[2] ?? match?.[3]);
  if (status === 429) return { transient: true, reason: "rate_limited" };
  if (status === 408) return { transient: true, reason: "timeout" };
  if (status === 409 && provider.openAi) return { transient: true, reason: "server_error" };
  if (status === 404 && isTransientEntityNotFound(text)) return { transient: true, reason: "server_error" };
  if (status >= 400 && status < 500) {
    const rest = new RegExp(HTTP_STATUS.source, "gi");
    rest.lastIndex = match!.index + match![0].length;
    let prevEnd = rest.lastIndex;
    let lineStart = text.lastIndexOf("\n", match!.index - 1) + 1;
    let lineHasMatch = true;
    let nextNewline = text.indexOf("\n", prevEnd);
    let later: RegExpExecArray | null;
    while ((later = rest.exec(text)) !== null) {
      if (nextNewline !== -1 && nextNewline < prevEnd) nextNewline = text.indexOf("\n", prevEnd);
      while (nextNewline !== -1 && nextNewline < later.index) {
        lineStart = nextNewline + 1;
        lineHasMatch = false;
        nextNewline = text.indexOf("\n", lineStart);
      }
      if (opensOwnReport(text, later, prevEnd, lineStart, lineHasMatch)) {
        const matchEnd = later.index + later[0].length;
        const lineEnd = text.indexOf("\n", matchEnd);
        const nextLineEnd = lineEnd === -1 ? -1 : text.indexOf("\n", lineEnd + 1);
        const verdict = transientStatusVerdict(
          Number(later[1] ?? later[2] ?? later[3]),
          provider,
          text.slice(later.index, nextLineEnd === -1 ? undefined : nextLineEnd),
        );
        if (verdict) return verdict;
      }
      prevEnd = later.index + later[0].length;
      lineHasMatch = true;
    }
    return { transient: false, reason: "invalid_request" };
  }
  return undefined;
}

function terminalPatternReason(text: string, skip?: RegExp): TerminalReason | undefined {
  for (const { pattern, followedBy, reason } of TERMINAL_PATTERNS) {
    if (pattern === skip) continue;
    const match = pattern.exec(text);
    if (match && (!followedBy || followedBy.test(text.slice(match.index + match[0].length)))) return reason;
  }
  return undefined;
}

/** A nonzero exit with no error text is terminal (`terminal_exit`): the CLI already reported its own
 * failure. A signal kill (negative code) is never retried. */
export function classifyError(err: FailureInput, provider: { openAi?: boolean } = {}): ErrorClassification {
  const text = messageOf(err);
  const terminalText = terminalPatternText(text);
  // A surrounding HTTP 5xx/429 must not replay a provider safety block.
  if (isProviderSafetyBlock(text)) return { transient: false, reason: "provider_safety" };
  const isExit = err !== null && "exitCode" in err;
  if (isExit && err.exitCode !== null && err.exitCode < 0) return { transient: false, reason: "interrupted" };
  const status = err !== null && "status" in err ? err.status : undefined;
  const transientEntityNotFound = isTransientEntityNotFound(text, status);
  const terminalReason = terminalPatternReason(terminalText, transientEntityNotFound ? STATUS_404 : undefined);
  if (terminalReason) return { transient: false, reason: terminalReason };
  const statusVerdict = httpStatusVerdict(text, provider);
  if (statusVerdict) return statusVerdict;
  if (transientEntityNotFound) return { transient: true, reason: "server_error" };
  for (const { pattern, reason } of TRANSIENT_PATTERNS) {
    if (pattern.test(text)) return { transient: true, reason };
  }
  return { transient: false, reason: isExit ? "terminal_exit" : "unknown" };
}

/** Whether a turn whose CLI exited before its result may be sent again. Only work the provider never did is resent:
 * a launch that ended before taking the prompt, or a transient failure before any model call answered or any text
 * streamed. Once a call answered, the subscription has paid for it and the CLI already retried its own API calls. */
export function mayResendTurn(turn: { endedBeforeTurn: boolean; exitCode: number | null; transient: boolean; streamed: boolean;
  answered: boolean; attempt: number }): boolean {
  if (turn.endedBeforeTurn) return true;
  return turn.exitCode !== 0 && turn.transient && !turn.streamed && !turn.answered && turn.attempt < RETRY_MAX_ATTEMPTS - 1;
}

export function computeBackoff(attempt: number, random: () => number = Math.random): number {
  const base = BACKOFF_BASE_MS[Math.min(Math.max(attempt, 0), BACKOFF_BASE_MS.length - 1)];
  const jitter = base * 0.25;
  return Math.round(base - jitter + random() * jitter * 2);
}

/** The longest single wait a provider's Retry-After is followed for. With RETRY_MAX_ATTEMPTS it bounds the Retry-After waits of one model request, and so of each step of a turn, to two minutes. */
export const RETRY_AFTER_MAX_MS = 60_000;

/** A 429 that no try of this request can get past: it names a wait longer than all of them together, as a limit per day
 * does, or a limit of 0, as Mistral's Free mode does for its main chat models
 * (https://docs.mistral.ai/resources/error-glossary). */
export const NO_TRY_IN_TIME = Infinity;

/** The wait a 429 or 503 asks for: `retry-after-ms` (OpenAI and Azure OpenAI send it) before RFC 9110 `Retry-After`,
 * which is delay-seconds or an HTTP date. Every HTTP-date format starts with the day's name; Date.parse alone also reads
 * "-2030" as a year. */
export function providerRetryDelay(status: number, headers: Headers, now = Date.now()): number | undefined {
  if (status !== 429 && status !== 503) return undefined;
  const millis = headers.get("retry-after-ms")?.trim();
  const seconds = headers.get("retry-after")?.trim();
  const named = millis && /^\d+(?:\.\d+)?$/.test(millis) ? Number(millis)
    : seconds && /^\d+$/.test(seconds) ? Number(seconds) * 1_000 : undefined;
  if (status === 429 && ((named ?? 0) > RETRY_AFTER_MAX_MS * (RETRY_MAX_ATTEMPTS - 1)
    || headers.get("x-ratelimit-limit-req-minute")?.trim() === "0")) return NO_TRY_IN_TIME;
  const asked = named ?? (seconds && /^[A-Za-z]/.test(seconds) ? Date.parse(seconds) - now : NaN);
  return Number.isFinite(asked) && asked >= 0 ? Math.min(Math.ceil(asked), RETRY_AFTER_MAX_MS) : undefined;
}

/** An interrupt during the wait resolves "cancelled" at once, so no relaunch outlives the user's stop. */
export interface BackoffWait {
  promise: Promise<"elapsed" | "cancelled">;
  cancel: () => void;
}

export function interruptibleDelay(ms: number, signal?: AbortSignal): BackoffWait {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onCancel: (() => void) | null = null;
  const promise = new Promise<"elapsed" | "cancelled">((resolve) => {
    const settle = (result: "elapsed" | "cancelled") => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (onCancel) signal?.removeEventListener("abort", onCancel);
      onCancel = null;
      resolve(result);
    };
    onCancel = () => settle("cancelled");
    if (signal?.aborted) return settle("cancelled");
    timer = setTimeout(() => settle("elapsed"), Math.max(1, ms));
    timer.unref?.();
    signal?.addEventListener("abort", onCancel, { once: true });
  });
  return {
    promise,
    cancel: () => onCancel?.(),
  };
}
