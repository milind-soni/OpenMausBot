// A routine as a person, a bot or an import asked for it, checked and cleaned before RoutineManager keeps it.
import { approvalModeFor, type ApprovalMode } from "../shared/approval-mode.ts";
import { runsOnce } from "../shared/limit-reset.ts";
import { cleanAttachments, cleanMaxAiRunsPerDay, cleanTimeoutMinutes } from "./routine-attachments.ts";
import { routineComputer } from "./routine-computer.ts";
import { cleanRoutineBots, routineBots, updatedRoutineBots } from "./routine-lanes.ts";
import { routinePushLine } from "./routine-push-line.ts";
import { checkAccountsShape, loadCheckAccounts, loadChecks, loadModelSelection } from "./routine-load.ts";
import { jsonWithin, scanScript, SCRIPT_ARGS_BYTES, scriptSha256, type RoutineScriptInput } from "./routine-script.ts";
import { scriptsRefused } from "./routine-script-place.ts";
import { cleanSchedule, mergeScheduleUpdate, RoutineScheduleError } from "./routine-schedules.ts";
import { parseMentionPicks } from "../shared/room-mentions.ts";
import { canPauseAfterFiring, type RoutineScript } from "../shared/routines.ts";
import type { ModelSelection } from "../shared/wire.ts";
import type { Routine, RoutineInput } from "./routines.ts";
import { userErrorThrown } from "./user-errors.ts";

type Refusal = { status: number; error: string };

/** What a routine's model is held to: the checks a bot's own model change gets. */
export interface RoutineModelChecks {
  check(raw: unknown): { ok: true; selection: ModelSelection } | ({ ok: false } & Refusal);
  bot(botId: string): (Parameters<typeof approvalModeFor>[0] & { modelSelection: ModelSelection }) | null | undefined;
  engineSwitchNeedsAsk(mode: ApprovalMode, from: ModelSelection, to: ModelSelection): boolean;
}

export const ROUTINE_MODEL_PERMISSIONS = "That model runs on another engine, which can't keep this bot's permission level. Choose a model on the bot's own engine, or change the bot's permissions first.";

/** A run's thread keeps its bot's permission level, so its model may change engines only where a bot's own model change could
 * without dropping to Ask: a Custom grant never leaves its engine, and Auto-accept edits stops at an engine without it. */
function keepsPermissions(checks: Pick<RoutineModelChecks, "bot" | "engineSwitchNeedsAsk">, botId: string, selection: ModelSelection): boolean {
  const bot = checks.bot(botId), grant = bot?.approvalGrant; // a new thread inherits the bot's own level, never a grant only for its main thread
  return !bot || !checks.engineSwitchNeedsAsk(approvalModeFor({ ...bot, approvalGrant: grant && typeof grant === "object" && (grant as { threadOnly?: unknown }).threadOnly === true ? undefined : grant }), bot.modelSelection, selection);
}

/** Checks a requested routine model the way a bot's is checked, against every bot it runs for, and leaves the checked form in
 * the body. A move to other bots checks the model the routine already has against them. */
export function routineModelRefusal(body: unknown, checks: RoutineModelChecks, existing?: Pick<Routine, "botId" | "botIds" | "modelSelection">): Refusal | null {
  const fields = body && typeof body === "object" ? body as { modelSelection?: unknown; botId?: unknown; botIds?: unknown } : {};
  if (fields.modelSelection == null && fields.botId === undefined && fields.botIds === undefined) return null;
  let selection = fields.modelSelection === null ? undefined : existing?.modelSelection;
  if (fields.modelSelection != null) {
    const checked = checks.check(fields.modelSelection);
    if (!checked.ok) return { status: checked.status, error: checked.error };
    selection = (body as { modelSelection: ModelSelection }).modelSelection = checked.selection;
  }
  const botId = typeof fields.botId === "string" ? fields.botId.trim() : existing?.botId;
  if (!selection || !botId) return null;
  const asked = Object.hasOwn(fields, "botIds") ? fields.botIds : existing && updatedRoutineBots(existing, { botId });
  const bots = routineBots({ botId, botIds: cleanRoutineBots(botId, asked) });
  return bots.every((bot) => keepsPermissions(checks, bot, selection)) ? null : { status: 400, error: ROUTINE_MODEL_PERMISSIONS };
}

/** The model a run on `botId` (the routine's own bot unless named) opens its thread on: the routine's own, unless that bot's
 * permissions changed since so that it no longer may. */
export function routineThreadModel(routine: Pick<Routine, "botId" | "modelSelection"> | undefined,
  checks: Pick<RoutineModelChecks, "bot" | "engineSwitchNeedsAsk">, botId = routine?.botId): ModelSelection | undefined {
  return routine?.modelSelection && botId && keepsPermissions(checks, botId, routine.modelSelection) ? routine.modelSelection : undefined;
}

/** What a routine's next run works on, for checks made before it starts: a run that continues its trigger's conversation
 * keeps that thread's model; any other opens on its own model unless turn start gives that way to the bot's (undefined: the bot's). */
export function routineRunModel(routine: Pick<Routine, "id" | "botId" | "modelSelection" | "target" | "sameConversation">,
  checks: Pick<RoutineModelChecks, "bot" | "engineSwitchNeedsAsk"> & {
    continued(routine: Pick<Routine, "id" | "botId">): string | null;
    threadModel(botId: string, threadId: string): ModelSelection | undefined;
    givesWay(own: ModelSelection, botModel: ModelSelection): unknown;
  }): ModelSelection | undefined {
  const bot = checks.bot(routine.botId);
  if (!bot) return undefined;
  const thread = routine.sameConversation && routine.target === "bot" ? checks.continued(routine) : null;
  if (thread) return checks.threadModel(routine.botId, thread);
  const own = routineThreadModel(routine, checks);
  return own && !checks.givesWay(own, bot.modelSelection) ? own : undefined;
}

/** A routine that keeps one conversation unless the person turns it off: a bot's own repeating routine on one bot that
 * borrows no lent computer and reports to no daily brief. */
export function keepsOneConversationByDefault(routine: { schedule: Parameters<typeof runsOnce>[0]; target?: Routine["target"]; useLentComputer?: boolean; botIds?: readonly string[]; deliver?: string | null }): boolean {
  return (routine.target ?? "bot") === "bot" && !runsOnce(routine.schedule) && routine.schedule.type !== "limit_reset"
    && routine.useLentComputer !== true && !routine.botIds?.length && routine.deliver == null;
}

/** Turns on keeping one conversation for routines saved before it was the default; returns how many. Off is saved as
 * absent, so the caller runs this once per routines.json and saves a mark: a routine turned off afterwards stays off. */
export function turnOnOneConversation(routines: Routine[]): number {
  const kept = routines.filter((routine) => routine.sameConversation === undefined && keepsOneConversationByDefault(routine));
  for (const routine of kept) routine.sameConversation = true;
  return kept.length;
}

/** `kept`: the script an update leaves as it is, kept exactly as saved and approved: never read again from its code, so
 * a rename or a pause neither approves code edited on disk nor fails on a script that can't be read. `creating`: a left-out
 * sameConversation takes the default; an edit's never does, as a routine saved without it may be one the person turned off. */
export function sanitizeInput(input: RoutineInput, after: number, kept?: RoutineScript, creating = false): Omit<Routine, "id" | "createdAt" | "updatedAt" | "nextRunAt"> {
  const name = String(input.name ?? "").trim().slice(0, 80);
  const prompt = String(input.prompt ?? "").trim().slice(0, 20_000);
  const botId = String(input.botId ?? "").trim();
  if (!name) throw new Error("Give the routine a name");
  if (!prompt) throw new Error("Tell the bot what to do");
  if (!botId) throw new Error("Choose a bot");
  const target = input.target ?? "bot";
  if (target !== "bot" && target !== "room-goal" && target !== "room-message") throw new Error("Choose a valid routine target");
  const roomTarget = target !== "bot";
  // Security: a room goal is a team's, so only a bot routine may opt in to borrowing one person's computer.
  const useLentComputer = input.useLentComputer === true && target === "bot";
  const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
  const runOn = input.runOn ?? "maus";
  if (runOn !== "maus" && runOn !== "cloud") throw new Error("Choose where this routine runs");
  const attachments = cleanAttachments(input.attachments);
  const timeoutMinutes = cleanTimeoutMinutes(input.timeoutMinutes);
  const maxAiRunsPerDay = cleanMaxAiRunsPerDay(input.maxAiRunsPerDay);
  if (roomTarget && runOn === "cloud") {
    throw new Error("Room routines can only run on this computer");
  }
  if (roomTarget && attachments.length > 0) {
    throw new Error("Room routines do not support attachments yet");
  }
  if (target === "room-message" && !groupId) throw new Error("Choose a room for this message");
  if (runOn === "cloud" && attachments.length > 0) {
    throw new Error("Attachments can only run on this computer until cloud file staging is available");
  }
  let continuity = input.continuity === true;
  if (input.overlap !== undefined && input.overlap !== "skip" && input.overlap !== "queue") {
    throw new Error("Choose skip or queue for overlapping runs");
  }
  if (continuity && roomTarget) {
    throw new Error(target === "room-goal" ? "Room goals do not carry continuity yet" : "Room messages do not carry continuity");
  }
  let sameConversation = input.sameConversation === true;
  if (sameConversation && roomTarget) throw new Error(target === "room-goal" ? "Room goals do not keep one conversation" : "Room messages do not keep one conversation");
  if (sameConversation && useLentComputer) throw new Error("A routine that keeps one conversation can't use your lent computer: each run that uses it starts fresh");
  const modelSelection = input.modelSelection == null ? undefined : loadModelSelection(input.modelSelection);
  if (input.modelSelection != null && (!modelSelection || modelSelection.effort === "persistent")) throw new Error("Choose a model: an engine, a model id, and an effort level or a variant, not both");
  if (modelSelection && roomTarget) throw new Error(target === "room-goal" ? "Room goals run on their bots' own models" : "Room messages run on their bots' own models");
  const schedule = cleanSchedule(input.schedule, after);
  const pauseAfterFiring = input.pauseAfterFiring === true && canPauseAfterFiring({ target, schedule, deliver: input.deliver });
  if (input.misfire != null && input.misfire !== "skip" && input.misfire !== "catch_up") throw new Error("Choose skip or catch up for runs missed while offline");
  if (input.catchUpMaxMinutes != null && (!Number.isSafeInteger(input.catchUpMaxMinutes) || input.catchUpMaxMinutes < 5 || input.catchUpMaxMinutes > 10_080)) {
    throw new Error("Choose how late a missed run may still run: between 5 minutes and 7 days");
  }
  // Left out, a routine keeps the catch-up it always had; only a saved choice of skip changes that.
  const misfire = input.misfire === null ? undefined : input.misfire;
  const catchUpMaxMinutes = misfire === "catch_up" ? (input.catchUpMaxMinutes ?? undefined) : undefined;
  if (schedule.type === "event" && (!input.script && !kept || input.runOnStartup || input.target && input.target !== "bot" || input.botIds && input.botIds.length > 1)) throw new Error("Event automations require a script, one bot, and no startup run");
  if (modelSelection && schedule.type === "limit_reset") throw new Error("A limit-reset routine continues its conversation on that conversation's model");
  if (sameConversation && schedule.type === "limit_reset") throw new RoutineScheduleError("A limit-reset routine already continues its conversation");
  if (useLentComputer && schedule.type === "limit_reset") throw new RoutineScheduleError("A limit-reset routine continues its conversation, so it can't use your lent computer");
  const asked = Array.isArray(input.checks) && input.checks.length === 0 ? null : input.checks;
  const checks = asked == null ? undefined : loadChecks(asked);
  if (asked != null && (!checks || checks.length !== new Set(asked).size)) throw userErrorThrown("serverError.routine.checks");
  if (checks && (target !== "bot" || runsOnce(schedule))) throw userErrorThrown("serverError.routine.checksRepeat");
  // An account choice says which connected account each app's checks read; kept only for the apps the checks read.
  if (input.accounts != null && !checkAccountsShape(input.accounts)) throw new Error("Choose a connected account for each app this routine reads");
  const accounts = loadCheckAccounts(input.accounts, checks);
  const script = input.script == null ? kept : cleanScript(input.script, schedule.type === "event");
  if (script && (target !== "bot" || checks || schedule.type === "limit_reset")) throw userErrorThrown("serverError.routine.script");
  if (input.access != null && input.access !== "read-and-draft") throw userErrorThrown("serverError.routine.access");
  if (input.deliver != null && (input.deliver !== "brief" || target !== "bot")) throw userErrorThrown("serverError.routine.deliver");
  if (input.computer != null && !routineComputer(input.computer, { target: "bot", runOn: "maus" })) throw new Error("Choose a computer for this routine");
  const computer = routineComputer(input.computer, { target, runOn });
  const botIds = cleanRoutineBots(botId, input.botIds);
  const mentions = target === "room-message" ? parseMentionPicks(input.mentions) : undefined;
  if (mentions === null) throw new Error("The bots picked from the @ list could not be read");
  if (botIds && (target !== "bot" || checks || input.deliver != null || sameConversation || schedule.type === "limit_reset")) throw userErrorThrown("serverError.routine.severalBots");
  if (script && botIds) throw userErrorThrown("serverError.routine.script");
  if (creating && input.sameConversation === undefined) sameConversation = keepsOneConversationByDefault({ target, schedule, useLentComputer, botIds, deliver: input.deliver });
  // Each run of such a routine starts a new session (routine-same-conversation.ts), so the last run's report is what it knows of it.
  if (creating && input.continuity === undefined && sameConversation && schedule.type !== "event" && !roomTarget) continuity = true;
  return {
    name,
    prompt,
    target,
    botId,
    ...(botIds ? { botIds } : {}),
    groupId: roomTarget && groupId ? groupId : undefined,
    ...(mentions?.length ? { mentions } : {}),
    runOn,
    ...(useLentComputer ? { useLentComputer: true as const } : {}),
    enabled: input.enabled !== false,
    schedule,
    durationMinutes: Math.min(240, Math.max(5, Math.round(Number(input.durationMinutes) || 30))),
    ...(timeoutMinutes === undefined ? {} : { timeoutMinutes }),
    ...(maxAiRunsPerDay === undefined ? {} : { maxAiRunsPerDay }),
    attachments,
    ...(continuity ? { continuity: true } : {}),
    ...(sameConversation ? { sameConversation: true } : {}),
    ...(modelSelection ? { modelSelection } : {}),
    ...(input.overlap === "queue" ? { overlap: "queue" as const } : {}),
    ...(misfire ? { misfire } : {}),
    ...(catchUpMaxMinutes ? { catchUpMaxMinutes } : {}),
    ...(input.runOnStartup === true && !runsOnce(schedule) ? { runOnStartup: true } : {}),
    ...(pauseAfterFiring ? { pauseAfterFiring: true as const } : {}),
    pushLine: routinePushLine(input.pushLine),
    ...(checks ? { checks } : {}),
    ...(accounts ? { accounts } : {}),
    ...(script ? { script } : {}),
    ...(input.access === "read-and-draft" ? { access: "read-and-draft" as const } : {}),
    ...(input.deliver === "brief" ? { deliver: "brief" as const } : {}),
    ...(computer ? { computer } : {}),
  };
}

/** A script as a routine keeps it: its code read for the tools it uses (routine-script.ts), its args as JSON, and the
 * hash its approval is bound to. Throws a sentence the person or the bot can act on. */
export function cleanScript(input: RoutineScriptInput, eventOnly = false): RoutineScript {
  const refused = scriptsRefused();
  const code = typeof input?.code === "string" ? input.code.replace(/\r\n?/g, "\n").trim() : "";
  const scan = scanScript(code);
  if (!scan.ok) throw Object.assign(new Error(scan.error), { status: 400 });
  if (refused && (!eventOnly || scan.uses.length)) throw Object.assign(new Error(refused), { status: 400 });
  const args = input.args === undefined || input.args === null ? undefined : jsonWithin(input.args, SCRIPT_ARGS_BYTES, "The script's args");
  if (args && !args.ok) throw Object.assign(new Error(args.error), { status: 400 });
  return { code, ...(args ? { args: args.value } : {}), sha256: scriptSha256(code), uses: scan.uses };
}

export function sanitizeRoutineUpdate(routine: Routine, patch: Partial<RoutineInput>, now: number, fromCard: boolean) {
  return sanitizeInput({
    name: patch.name ?? routine.name,
    prompt: patch.prompt ?? routine.prompt,
    target: patch.target ?? routine.target,
    botId: patch.botId ?? routine.botId, botIds: updatedRoutineBots(routine, patch),
    groupId: Object.hasOwn(patch, "groupId") ? patch.groupId : routine.groupId, mentions: Object.hasOwn(patch, "mentions") ? patch.mentions : patch.prompt != null && patch.prompt !== routine.prompt ? null : routine.mentions,
    runOn: patch.runOn ?? routine.runOn, useLentComputer: Object.hasOwn(patch, "useLentComputer") && !fromCard ? patch.useLentComputer : routine.useLentComputer, // Security: a chat card never changes it.
    enabled: patch.enabled ?? routine.enabled,
    schedule: patch.schedule ? mergeScheduleUpdate(routine.schedule, patch.schedule) : routine.schedule,
    durationMinutes: patch.durationMinutes ?? routine.durationMinutes,
    maxAiRunsPerDay: Object.hasOwn(patch, "maxAiRunsPerDay") ? patch.maxAiRunsPerDay : routine.maxAiRunsPerDay,
    timeoutMinutes: Object.hasOwn(patch, "timeoutMinutes") ? patch.timeoutMinutes : routine.timeoutMinutes,
    attachments: patch.attachments ?? routine.attachments,
    continuity: patch.continuity ?? routine.continuity, sameConversation: patch.sameConversation ?? routine.sameConversation,
    pauseAfterFiring: Object.hasOwn(patch, "pauseAfterFiring") ? patch.pauseAfterFiring : routine.pauseAfterFiring,
    modelSelection: Object.hasOwn(patch, "modelSelection") ? patch.modelSelection : routine.modelSelection,
    overlap: Object.hasOwn(patch, "overlap") ? patch.overlap : routine.overlap,
    runOnStartup: patch.runOnStartup ?? routine.runOnStartup, misfire: Object.hasOwn(patch, "misfire") ? patch.misfire : routine.misfire, catchUpMaxMinutes: Object.hasOwn(patch, "catchUpMaxMinutes") ? patch.catchUpMaxMinutes : routine.catchUpMaxMinutes, pushLine: Object.hasOwn(patch, "pushLine") ? patch.pushLine : routine.pushLine,
    checks: Object.hasOwn(patch, "checks") ? patch.checks : routine.checks, accounts: Object.hasOwn(patch, "accounts") ? patch.accounts : routine.accounts,
    script: Object.hasOwn(patch, "script") ? patch.script : undefined,
    access: Object.hasOwn(patch, "access") ? patch.access : routine.access,
    deliver: Object.hasOwn(patch, "deliver") ? patch.deliver : routine.deliver, computer: Object.hasOwn(patch, "computer") ? patch.computer : routine.computer,
  }, now, Object.hasOwn(patch, "script") ? undefined : routine.script);
}
