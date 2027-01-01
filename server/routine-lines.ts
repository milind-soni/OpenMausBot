import { redactParams, redactSecretsInText } from "../shared/redact.ts";
import { formatServerText, isReferenceParam, type ServerText, type ServerTextParams } from "../shared/server-text.ts";
import { CHAT_NOTICE } from "./chat-notices.ts";
import type { RoutineScriptRun } from "../shared/routines.ts";
import type { RoutineCheckResult } from "./routines.ts";

/** The client words each line by key and falls back to this English, which the server keeps storing for older clients. */
export const ROUTINE_LINE = {
  "routines.server.checksFailed": "The checks could not run; they try again at the next check.",
  "routines.server.nothingNew": "Nothing new since the last check",
  "routines.server.nothingNewBrief": "Checked {checked}: nothing new needed the AI, so no run started. Anything worth knowing goes to your brief.",
  "routines.server.nothingNewChecked": "Checked {checked}: nothing new needed the AI, so no run started.",
  "routines.server.nothingNewHeld": "Checked {checked} while another run of this automation was still going: work that needs a new AI run waits until it ends.",
  "routines.server.part.checkedCalendar": "your calendar",
  "routines.server.part.checkedMail": "your mail",
  "routines.server.part.checkedRuns": "your other automations' results",
  "routines.server.part.checkedCalendarMail": "your calendar and mail",
  "routines.server.part.checkedCalendarRuns": "your calendar and your other automations' results",
  "routines.server.part.checkedMailRuns": "your mail and your other automations' results",
  "routines.server.part.checkedCalendarMailRuns": "your calendar, mail and other automations' results",
  "routines.server.limitWait": "Waiting for the AI's usage limit to reset; this run starts again at {resets}",
  "routines.server.retryAfter": "Starting again shortly after {why}: {failure}",
  "routines.server.retryAfterStreamIdle": "The AI stopped answering. This run will try again shortly.",
  "routines.server.retryAfterRestart": "Starting again shortly after OpenMausBot restarted while it ran",
  "routines.server.backupAi": "Starting again on the backup AI: this bot's AI reached its usage limit",
  "routines.server.waitingToStart": "Waiting to start: {failure}",
  "routines.server.stillBusy": "Did not start: still busy after {minutes} minutes ({failure})",
  "routines.server.failedAfterRetry": "Failed after one automatic retry: {failure}",
  "routines.server.failedAfterStreamIdleRetry": "The AI stopped answering during the automatic retry. Run the automation again to try once more.",
  "routines.server.signedOut": "This bot's AI is signed out. Sign in again in Settings → AI. The AI said: “{failure}”",
  "routines.server.part.stalled": "the AI stalled",
  "routines.server.part.rateLimited": "a rate limit",
  "routines.server.part.provider": "a temporary error",
  "routines.server.part.failed": "a failure",
  "routines.server.backupSignedOut": "Starting again on the backup AI: this bot's AI is signed out",
  "routines.server.busyTooLong": "Did not run: the bot was busy for more than {minutes} minutes",
  "routines.server.overLimit": "Stopped: this run ran longer than the {hours}-hour limit",
  "routines.server.overOwnLimit": "Stopped after reaching the {minutes}-minute run limit",
  "routines.server.unanswered": "Stopped: nobody answered in its chat, and the next run was waiting",
  "routines.server.stopPending": "Its turn has not confirmed that it stopped. The next run waits for that, up to {minutes} minutes.",
  "routines.server.stopUnconfirmed": "Its turn never confirmed that it stopped, so the next run started without that.",
  "routines.server.skippedOne": "Skipped because {why}",
  "routines.server.skippedMany": "Skipped {count} scheduled runs because {why}",
  "routines.server.startSkippedOne": "Not run at this start because {why}",
  "routines.server.startSkippedMany": "Not run at {count} starts because {why}",
  "routines.server.part.stillWaiting": "the previous run of this routine is still waiting",
  "routines.server.part.stillRunning": "the previous run of this routine is still running",
  "routines.server.part.notStarted": "the previous run of this routine has not started yet",
  "routines.server.part.computerNoStart": "its cloud desktop has not started, so its next tries are spaced out",
  "routines.server.part.runsFailed": "its last runs failed, so its next tries are spaced out",
  "routines.server.part.restartedSoon": "OpenMausBot started again soon after the start that last ran it",
  "routines.server.capSkippedOne": "Skipped: {why} ({amount}) is reached. Runs start again after {resets}",
  "routines.server.capSkippedMany": "Skipped {count} runs: {why} ({amount}) is reached. Runs start again after {resets}",
  "routines.server.part.capServerDay": "the daily usage cap for all bots",
  "routines.server.part.capServerMonth": "the monthly usage cap for all bots",
  "routines.server.part.capBotDay": "this bot’s daily usage cap",
  "routines.server.part.capBotMonth": "this bot’s monthly usage cap",
  "routines.server.part.capCustomer": "this customer’s usage cap is reached",
  "routines.server.missedOne": "Missed because {why}",
  "routines.server.missedMany": "Missed {count} scheduled runs because {why}",
  "routines.server.missedTooLate": "Missed because {why} until more than {hours} hours after its time",
  "routines.server.missedTooLateMinutes": "Missed because {why} until more than {minutes} minutes after its time",
  "routines.server.part.computerOff": "this computer was asleep or OpenMausBot was not running",
  "routines.server.part.cloudDown": "this Cloud was asleep or restarting",
  "routines.server.part.heldUp": "the scheduler was held up starting another run",
  "routines.server.restored": "Not run again: this schedule was restored from a backup made before this run had its turn",
  "routines.server.restoredMany": "Not run again: {count} scheduled runs from before this schedule was restored from a backup",
  "routines.server.duplicate": "Not started: this scheduled run had already started once",
  "routines.server.wakeRetry": "The cloud desktop did not wake, so this run has not started yet. It tries again at {resets}",
  "routines.server.noWakeRetried": "The cloud desktop did not wake, even after more tries, so this run did not start. The next scheduled run tries again.",
  "routines.server.noWakeRetriedLast": "The cloud desktop did not wake, even after more tries, so this run did not start.",
  "routines.server.scriptQuiet": "The script found nothing for the AI, so no run started.",
  "routines.server.scriptHeld": "The script asked to wake the bot while another run of this automation was going or its AI runs for the day were used up, so it kept nothing and asks again at its next run.",
  "routines.server.scriptFailed": "The script failed: {failure}",
  "routines.server.scriptHeldOnce": "The script asked to wake the bot while another run of this automation was going or its AI runs for the day were used up. It runs only once, so the bot was not woken.",
  "routines.server.scriptDropped": "The automation changed while its script ran, so what the script found was not kept.",
} as const;

export type RoutineLineKey = keyof typeof ROUTINE_LINE;

export const RUN_LINE_MAX = 500;

export interface RoutineTroubleCode {
  checkTroubleCode?: string;
}

/** Catalog keys and params beside a run's fixed lines. A client words one only while its field still reads as that
 * line's English. */
export interface RoutineLineCodes {
  outputCode?: string;
  outputParams?: ServerTextParams;
  errorCode?: string;
  errorParams?: ServerTextParams;
  attentionCode?: string;
  attentionParams?: ServerTextParams;
}

const template = (key: string): string | undefined =>
  Object.hasOwn(ROUTINE_LINE, key) ? ROUTINE_LINE[key as RoutineLineKey] : Object.hasOwn(CHAT_NOTICE, key) ? CHAT_NOTICE[key as keyof typeof CHAT_NOTICE] : undefined;

function composed(key: string, params?: ServerTextParams): string | undefined {
  const line = template(key);
  if (line === undefined) return undefined;
  const words = params && Object.fromEntries(Object.entries(params).map(([name, value]) => [name, isReferenceParam(name, value) ? template(String(value)) ?? value : value]));
  return formatServerText(line, words);
}

export function routineLine(key: RoutineLineKey, params?: ServerTextParams): string {
  return composed(key, params)!;
}

export type RoutineLine = { text: string; codes: RoutineLineCodes };

/** The code is kept only when its params rebuild the stored text byte for byte. */
export function fittedLine(field: "error" | "attention", english: string, text: ServerText | undefined, botId?: string): RoutineLine {
  const full = redactSecretsInText(english, botId), stored = full.slice(0, RUN_LINE_MAX);
  const none: RoutineLine = { text: stored, codes: { [`${field}Code`]: undefined, [`${field}Params`]: undefined } };
  if (!text || template(text.key) === undefined) return none;
  let params = text.params && redactParams(text.params, botId);
  const last = /\{(\w+)\}$/.exec(template(text.key)!)?.[1];
  const value = last ? params?.[last] : undefined;
  if (stored !== full && last && typeof value === "string" && !isReferenceParam(last, value)) {
    params = { ...params, [last]: value.slice(0, Math.max(0, value.length - (full.length - stored.length))) };
  }
  if (composed(text.key, params) !== stored) return none;
  return { text: stored, codes: { [`${field}Code`]: text.key, [`${field}Params`]: params } };
}

export function codedLine(field: "error" | "attention", key: RoutineLineKey, params?: ServerTextParams): RoutineLine {
  const safe = params && redactParams(params);
  return fittedLine(field, routineLine(key, safe), { key, ...(safe ? { params: safe } : {}) });
}

export function runLineFields(field: "error" | "attention", english: string, text: ServerText | undefined, botId?: string): Partial<Record<"error" | "attention", string>> & RoutineLineCodes {
  const line = fittedLine(field, english, text, botId);
  return { ...line.codes, [field]: line.text };
}

const CHECKED_PART: Record<string, RoutineLineKey> = {
  calendar: "routines.server.part.checkedCalendar",
  mail: "routines.server.part.checkedMail",
  runs: "routines.server.part.checkedRuns",
  "calendar,mail": "routines.server.part.checkedCalendarMail",
  "calendar,runs": "routines.server.part.checkedCalendarRuns",
  "mail,runs": "routines.server.part.checkedMailRuns",
  "calendar,mail,runs": "routines.server.part.checkedCalendarMailRuns",
};

/** The line a Run now with nothing for the AI completes with: the sources its checks read, and for a brief watch where its
 * findings went, so a quiet run does not read as one that never started. `held`: another run of the routine was active,
 * so what the checks read waits for it instead of being judged now. */
export function nothingNewLine(routine: { deliver?: string }, read: readonly string[] = [], held = false): { output: string; outputCode: RoutineLineKey; outputParams?: ServerTextParams } {
  const checked = CHECKED_PART[["calendar", "mail", "runs"].filter((check) => read.includes(check)).join(",")];
  if (!checked) return { output: routineLine("routines.server.nothingNew"), outputCode: "routines.server.nothingNew" };
  const key = held ? "routines.server.nothingNewHeld" : routine.deliver === "brief" ? "routines.server.nothingNewBrief" : "routines.server.nothingNewChecked";
  return { output: routineLine(key, { checked }), outputCode: key, outputParams: { checked } };
}

type Checked = RoutineTroubleCode & { checkTrouble?: string; wakeAt?: number; checkedAt?: number; scriptRun?: RoutineScriptRun; enabled?: boolean; nextRunAt?: number | null; updatedAt?: number };

/** A check's result kept on its routine, a script's run with it; a script's `done` ends the routine. */
export function applyCheckResult(routine: Checked, result: RoutineCheckResult, now: number): void {
  for (const field of ["wakeAt", "checkTrouble", "checkTroubleCode"] as const) delete routine[field];
  const previous = routine.scriptRun?.result;
  const scriptRun = result.script && !result.script.result && previous && previous !== "pending"
    ? { ...result.script, result: previous } : result.script;
  Object.assign(routine, result.wakeAt === undefined ? {} : { wakeAt: result.wakeAt },
    result.trouble ? { checkTrouble: result.trouble.slice(0, 300), ...(result.troubleCode ? { checkTroubleCode: result.troubleCode } : {}) } : {},
    result.trouble || result.run ? {} : { checkedAt: now },
    scriptRun ? { scriptRun } : {});
  if (result.done) Object.assign(routine, { enabled: false, nextRunAt: null, updatedAt: Math.max(now, (routine.updatedAt ?? 0) + 1) });
}

const CLOSING_QUESTION = /^\s*needs input:/i;

/** A run's reply cut to max characters for its stored output. A reply that ends on a NEEDS INPUT question (with at most
 * a default: line after it) keeps that question at the end, whole when it fits and else cut on its own line, so a long
 * reply still reads as waiting on the person. */
export function clipRunOutput(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines = text.split(/\r?\n/);
  const at = lines.findLastIndex((line) => CLOSING_QUESTION.test(line));
  const after = at < 0 ? [] : lines.slice(at + 1).filter((line) => line.trim());
  const closing = at >= 0 && (after.length === 0 || (after.length === 1 && /^default:/i.test(after[0]!.trim())));
  if (!closing) return text.slice(0, max);
  const tail = lines.slice(at).join("\n").trim();
  if (tail.length > max) {
    const question = lines[at]!.trim();
    // A bare NEEDS INPUT: line asks through its default: line, so that line is kept (cut) with it.
    // Blank lines between them and the default: line's own indent say nothing, so they go first; otherwise they could push it out.
    if (!question.replace(CLOSING_QUESTION, "").trim()) return `${[question, ...after.map((line) => line.trim())].join("\n").slice(0, max - 1)}…`;
    return question.length <= max ? question : `${question.slice(0, max - 1)}…`;
  }
  const room = max - tail.length - 3;
  return room > 0 ? `${text.slice(0, room).trimEnd()}\n…\n${tail}` : tail;
}

/** A run's reply, kept: a later item that says nothing does not erase the report the run already delivered. */
export function keptRunOutput(delivered: string | undefined, text: string, max: number): string | undefined {
  return clipRunOutput(text, max) || delivered;
}
