// The harness side of the bot trigger tools (trigger_info, trigger): what a bot is shown about
// its schedules, webhooks and app events, and how a trigger request is read before it reaches its service.
import { z } from "zod";

import type { AppTrigger } from "../shared/app-triggers.ts";
import { appWhenText } from "./app-trigger-requests.ts";
import { canManage, type RosterMember } from "./peer-roster.ts";
import { redactSecretsInText } from "./redact.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { localAddressNote } from "./webhook-address.ts";
import type { WebhookTrigger } from "./webhooks.ts";

export const NO_SUCH_TRIGGER = "No trigger with that id belongs to this bot. Call trigger_info without trigger_id to see its ids.";

const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const INSTRUCTIONS_SHOWN = 2_000;
const FIRES_SHOWN = 10;

const timestamp = (value: number | undefined | null) =>
  value !== undefined && value !== null && Number.isFinite(value) ? new Date(value).toISOString() : null;

function agentRun(run: RoutineRun, botId?: string) {
  return {
    id: run.id,
    status: run.status,
    triggerSource: run.triggerSource ?? (run.manual ? "manual" : "schedule"),
    scheduledFor: timestamp(run.scheduledFor),
    startedAt: timestamp(run.startedAt),
    finishedAt: timestamp(run.finishedAt),
    attention: run.attention ? redactSecretsInText(run.attention, botId).slice(0, 500) : null,
    output: run.output ? redactSecretsInText(run.output, botId).slice(0, 1_000) : null,
    error: run.error ? redactSecretsInText(run.error, botId).slice(0, 500) : null,
    executionThreadId: run.threadId ?? null,
  };
}

function instructionsOf(text: string, full = false, botId?: string) {
  // Instructions may hold a credential and the result goes back to the model: scrub the whole value before previewing.
  const safe = redactSecretsInText(text, botId);
  return {
    instructions: full ? safe : safe.slice(0, INSTRUCTIONS_SHOWN),
    instructionsTruncated: !full && safe.length > INSTRUCTIONS_SHOWN,
    instructionsRedacted: safe !== text,
  };
}

function agentSchedule(schedule: Routine["schedule"], resetWarning?: string) {
  if (schedule.type === "event") return { type: "event" as const };
  if (schedule.type === "once") return { type: "once" as const, at: new Date(schedule.at).toISOString() };
  if (schedule.type === "cron") return { ...schedule };
  if (schedule.type === "limit_reset") {
    return { type: "limit_reset" as const, engine: schedule.engine, repeat: schedule.repeat, at: resetWarning ?? (schedule.at === null ? "not known yet; it runs once the engine reports its reset" : new Date(schedule.at).toISOString()) };
  }
  if (schedule.type === "interval") {
    return {
      type: "interval" as const,
      everyMinutes: schedule.everyMinutes,
      anchorAt: new Date(schedule.anchorAt).toISOString(),
      ...(schedule.weekdays === undefined ? {} : { weekdays: schedule.weekdays.map((day) => WEEKDAY_NAMES[day]) }),
      ...(schedule.window === undefined ? {} : { window: { ...schedule.window } }),
      ...(schedule.endsAt === undefined ? {} : { endsAt: new Date(schedule.endsAt).toISOString() }),
    };
  }
  return { type: "weekly" as const, time: schedule.time, weekdays: schedule.weekdays.map((day) => WEEKDAY_NAMES[day]) };
}

/** A JSON value with each string's secrets redacted. */
function redactedJson(value: unknown, botId?: string): unknown {
  if (typeof value === "string") return redactSecretsInText(value, botId);
  if (Array.isArray(value)) return value.map((item) => redactedJson(item, botId));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactedJson(item, botId)]));
  return value;
}

/** A script's code and args as the bot reads them: any secret a person saved in them is redacted here, and stays in
 * the stored script. */
function scriptSource(script: NonNullable<Routine["script"]>, botId?: string) {
  const code = redactSecretsInText(script.code, botId);
  const args = script.args === undefined ? undefined : redactedJson(script.args, botId);
  const redacted = code !== script.code || JSON.stringify(args) !== JSON.stringify(script.args);
  return { code, ...(args === undefined ? {} : { args }), ...(redacted ? { redacted: "Secrets in this code or its args are hidden here; the saved script keeps them. Send them again only if you change them." } : {}) };
}

/** A routine's script as its bot reads it: what it uses and did last; with `full`, its code and args to change it. */
function agentScript(routine: Routine, full: boolean, botId?: string) {
  if (!routine.script) return {};
  const run = routine.scriptRun;
  const lastRun = run
    ? { at: timestamp(run.at), outcome: run.outcome, runs: run.runs, failures: run.failures, ...(run.output ? { output: redactSecretsInText(run.output, botId).slice(0, full ? 4_000 : 500) } : {}) }
    : null;
  return { script: { uses: routine.script.uses, ...(full ? scriptSource(routine.script, botId) : {}), lastRun } };
}

const askToReconnect = (app: string) => `${app} needs to be reconnected; ask the person to reconnect it in Connected apps.`;

export function agentRoutine(routine: Routine, latestRun?: RoutineRun, botId?: string, full = false) {
  return {
    id: routine.id,
    kind: "schedule" as const,
    name: redactSecretsInText(routine.name, botId),
    ...instructionsOf(routine.prompt, false, botId),
    continuity: routine.continuity === true,
    sameConversation: routine.sameConversation === true,
    overlap: routine.overlap ?? "skip",
    runOnStartup: routine.runOnStartup === true,
    skippedRuns: routine.skippedRuns ?? 0,
    lastSkippedAt: timestamp(routine.lastSkippedAt),
    failureStreak: routine.failureStreak ?? 0,
    enabled: routine.enabled,
    ...(routine.pausedForFailures ? { pausedForFailures: { runs: routine.pausedForFailures.runs, at: timestamp(routine.pausedForFailures.at), lastError: redactSecretsInText(routine.pausedForFailures.error, botId) } } : {}),
    runOn: routine.runOn,
    durationMinutes: routine.durationMinutes,
    ...(routine.timeoutMinutes === undefined ? {} : { timeoutMinutes: routine.timeoutMinutes }),
    ...(routine.maxAiRunsPerDay === undefined ? {} : { maxAiRunsPerDay: routine.maxAiRunsPerDay }),
    schedule: agentSchedule(routine.schedule, routine.resetWarning),
    nextRunAt: timestamp(routine.nextRunAt),
    ...(routine.signedOut?.length ? { problem: routine.signedOut.map(({ name }) => askToReconnect(name)).join(" ") } : {}),
    ...agentScript(routine, full, botId),
    latestRun: latestRun ? agentRun(latestRun, botId) : null,
  };
}

export function agentWebhook(webhook: WebhookTrigger, webhookBase: string, latestRun?: RoutineRun, botId?: string) {
  const localNote = localAddressNote(webhookBase);
  return {
    id: webhook.id, ...(webhook.automationId ? { automation_id: webhook.automationId } : {}),
    kind: "webhook" as const,
    name: redactSecretsInText(webhook.name, botId),
    ...instructionsOf(webhook.prompt, false, botId),
    when: `When another app sends something to its address. For the address to paste into that app's setup, call trigger_info with this trigger_id and include_address; the person also has Copy address on the Automations page.${localNote ? ` ${localNote}` : ""}`,
    enabled: webhook.enabled,
    runOn: webhook.runOn,
    eventTypes: webhook.eventTypes ?? [],
    ...(webhook.payloadFilter ? { payloadFilter: webhook.payloadFilter } : {}),
    sameConversation: webhook.sameConversation === true,
    calls: webhook.deliveryCount,
    lastCalledAt: timestamp(webhook.lastReceivedAt),
    latestRun: latestRun ? agentRun(latestRun, botId) : null,
  };
}

export function agentAppTrigger(trigger: AppTrigger, latestRun?: RoutineRun, botId?: string) {
  const problem = trigger.problem?.kind !== "reconnect" ? trigger.problem?.text
    : trigger.problem.chooseAccount ? `The ${trigger.appName} account it used is not connected any more. Ask the person which other account to use, then change this trigger's account.`
      : askToReconnect(trigger.appName);
  const skipped = trigger.skipped ? trigger.skipped.dailyLimit + trigger.skipped.queueFull + trigger.skipped.expired + trigger.skipped.tooMany : 0;
  return {
    id: trigger.id, ...(trigger.automationId ? { automation_id: trigger.automationId } : {}),
    kind: "app_event" as const,
    name: redactSecretsInText(trigger.name, botId),
    ...instructionsOf(trigger.prompt, false, botId),
    when: appWhenText(trigger),
    app: trigger.app,
    event: trigger.event,
    account: trigger.accountLabel ?? trigger.accountId,
    filter: trigger.filter ?? {},
    event_config: trigger.config,
    sameConversation: trigger.sameConversation === true,
    enabled: trigger.enabled,
    runOn: trigger.runOn,
    eventsReceived: trigger.received,
    lastEventAt: timestamp(trigger.lastEventAt),
    ...(trigger.lastEventAt ? {} : { waiting: trigger.delivery === "poll" ? "Waiting for the first event; it can take up to 15 minutes." : "Waiting for the first event." }),
    ...(skipped ? { skippedToday: skipped } : {}),
    ...(problem ? { problem } : {}),
    latestRun: latestRun ? agentRun(latestRun, botId) : null,
  };
}

type AgentTrigger = ReturnType<typeof agentRoutine> | ReturnType<typeof agentWebhook> | ReturnType<typeof agentAppTrigger>;
export interface TriggerListing {
  now: string;
  timeZone: string;
  triggers?: AgentTrigger[];
  trigger?: AgentTrigger & { recentFires: Array<ReturnType<typeof agentRun>> };
  error?: string;
  /** The id asked for is not this bot's: a plain answer, not a failed call. */
  missing?: boolean;
}

/** One bot's triggers of every kind, or one trigger with its recent fires. Runs are listed newest first. */
export function listTriggers(input: {
  botId: string;
  triggerId?: string;
  routines: readonly Routine[];
  webhooks: readonly WebhookTrigger[];
  appTriggers?: readonly AppTrigger[];
  runs: readonly RoutineRun[];
  timeZone: string;
  /** Where webhook addresses start. */
  webhookBase: string;
  now: number;
}): TriggerListing {
  const latest = new Map<string, RoutineRun>();
  for (const run of input.runs) {
    if (run.botId !== input.botId) continue;
    if (!latest.has(run.routineId)) latest.set(run.routineId, run);
    if (run.webhookId && !latest.has(run.webhookId)) latest.set(run.webhookId, run);
  }
  const routines = input.routines.filter((routine) => routine.botId === input.botId);
  const webhooks = input.webhooks.filter((webhook) => webhook.botId === input.botId);
  const apps = (input.appTriggers ?? []).filter((trigger) => trigger.botId === input.botId);
  const header = { now: new Date(input.now).toISOString(), timeZone: input.timeZone };
  if (input.triggerId) {
    const routine = routines.find((candidate) => candidate.id === input.triggerId);
    const webhook = webhooks.find((candidate) => candidate.id === input.triggerId);
    const app = apps.find((candidate) => candidate.id === input.triggerId);
    if (!routine && !webhook && !app) return { ...header, error: NO_SUCH_TRIGGER, missing: true };
    const fires = input.runs.filter((run) => run.botId === input.botId && (run.routineId === input.triggerId || run.webhookId === input.triggerId)).slice(0, FIRES_SHOWN).map((run) => agentRun(run, input.botId));
    const shown = routine ? agentRoutine(routine, latest.get(routine.id), input.botId, true) : webhook ? agentWebhook(webhook, input.webhookBase, latest.get(webhook.id), input.botId) : agentAppTrigger(app!, latest.get(app!.id), input.botId);
    const prompt = (routine ?? webhook ?? app)!.prompt;
    return { ...header, trigger: { ...shown, ...instructionsOf(prompt, true, input.botId), recentFires: fires } };
  }
  return {
    ...header,
    triggers: [
      ...routines.map((routine) => agentRoutine(routine, latest.get(routine.id), input.botId)),
      ...webhooks.map((webhook) => agentWebhook(webhook, input.webhookBase, latest.get(webhook.id), input.botId)),
      ...apps.map((trigger) => agentAppTrigger(trigger, latest.get(trigger.id), input.botId)),
    ].slice(0, 100),
  };
}

const source = { fromBotId: z.string().min(1).max(128), fromThreadId: z.string().min(1).max(128), forBotId: z.unknown().optional(), watchAppCannot: z.boolean().optional() };
const triggerRequestSchema = z.union([
  z.object({ ...source, action: z.literal("create"), kind: z.literal("schedule"), botIds: z.unknown().optional(), routine: z.unknown() }).strict(),
  z.object({ ...source, action: z.literal("create"), kind: z.literal("webhook"), webhook: z.unknown() }).strict(),
  z.object({ ...source, action: z.literal("create"), kind: z.literal("app"), trigger: z.unknown() }).strict(),
  z.object({ ...source, action: z.literal("update"), botIds: z.unknown().optional(), triggerId: z.string().min(1).max(200), changes: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ...source, action: z.enum(["pause", "resume", "run_now", "delete"]), triggerId: z.string().min(1).max(200) }).strict(),
]);

const WEBHOOK_FIELDS = new Set(["name", "instructions", "runOn", "eventTypes", "payloadFilter", "sameConversation"]);
const APP_FIELDS = new Set(["name", "instructions", "runOn", "account", "filter", "config", "sameConversation"]);

export type ParsedTriggerRequest =
  | { ok: false; error: string }
  | { ok: true; kind: "schedule"; forBotId: unknown; proposal: { action: string; botIds?: unknown; routine?: unknown; routineId?: string; changes?: unknown } }
  | { ok: true; kind: "webhook"; forBotId: unknown; operation: { action: string; webhook?: unknown; webhookId?: string; changes?: unknown } }
  | { ok: true; kind: "app"; forBotId: unknown; watchAppCannot?: boolean; operation: { action: string; trigger?: unknown; triggerId?: string; changes?: unknown } };

/** A create names its kind; a change finds it from the trigger id (routine, webhook and app-event ids never collide). */
export function parseTriggerRequest(body: unknown, kindOf: (id: string) => "schedule" | "app" | "webhook"): ParsedTriggerRequest {
  const parsed = triggerRequestSchema.safeParse(body);
  if (!parsed.success) return { ok: false, error: "invalid trigger request" };
  const request = parsed.data;
  const members = "botIds" in request ? { botIds: request.botIds } : {};
  if (request.action === "create") {
    if (request.kind === "app") return { ok: true, kind: "app", forBotId: request.forBotId, watchAppCannot: request.watchAppCannot, operation: { action: "create", trigger: request.trigger } };
    return request.kind === "schedule"
      ? { ok: true, kind: "schedule", forBotId: request.forBotId, proposal: { action: "create", routine: request.routine, ...members } }
      : { ok: true, kind: "webhook", forBotId: request.forBotId, operation: { action: "create", webhook: request.webhook } };
  }
  const kind = kindOf(request.triggerId);
  if (kind !== "schedule" && "botIds" in request) return { ok: false, error: "Only scheduled routines can run for several bots." };
  const asked = request.action === "update" ? request.changes : undefined;
  // A null payload filter clears a webhook's; on another kind it changes nothing.
  const { payloadFilter, ...rest } = asked ?? {};
  const changes = asked && kind !== "webhook" && payloadFilter === null ? rest : asked;
  if (kind === "app") {
    const misplaced = changes && Object.keys(changes).find((key) => !APP_FIELDS.has(key));
    if (misplaced) return { ok: false, error: `An app-event trigger has no ${misplaced} to change. Change name, instructions, run_on, account, filter, event_config or same_conversation; to watch another app or event, delete it and create a new one.` };
    return { ok: true, kind: "app", forBotId: request.forBotId, watchAppCannot: request.watchAppCannot, operation: { action: request.action, triggerId: request.triggerId, ...(changes ? { changes } : {}) } };
  }
  if (kind === "schedule") {
    if (changes && "eventTypes" in changes) return { ok: false, error: "webhook_event_types applies only to webhook triggers" };
    if (changes && "payloadFilter" in changes) return { ok: false, error: "webhook_payload_filter applies only to webhook triggers" };
    if (changes && ("account" in changes || "filter" in changes || "config" in changes)) return { ok: false, error: "account, filter and event_config apply only to app-event triggers" };
    return { ok: true, kind: "schedule", forBotId: request.forBotId, proposal: { action: request.action, routineId: request.triggerId, ...members, ...(changes ? { changes } : {}) } };
  }
  const misplaced = changes && Object.keys(changes).find((key) => !WEBHOOK_FIELDS.has(key));
  if (misplaced) return { ok: false, error: `A webhook trigger has no ${misplaced}; it fires when its link is called. Change name, instructions, run_on, webhook_event_types, webhook_payload_filter or same_conversation.` };
  return { ok: true, kind: "webhook", forBotId: request.forBotId, operation: { action: request.action, webhookId: request.triggerId, ...(changes ? { changes } : {}) } };
}

/** An automation is part of a bot's setup: another bot named by for_bot_id needs the sender's authority, not just reach. */
export function triggerTarget<T extends RosterMember>(from: T, forBotId: unknown, bot: (id: string) => T | null | undefined):
  { forBot?: { botId: string; name: string } } | { status: number; error: string } {
  if (forBotId === undefined) return {};
  const id = typeof forBotId === "string" ? forBotId.trim().slice(0, 128) : "";
  if (!id) return { status: 400, error: 'for_bot_id must be a bot id from list_bots, e.g. { "for_bot_id": "bot-abc123" }' };
  if (id === from.id) return {};
  const target = bot(id);
  if (!target) return { status: 404, error: "no bot with that id — call list_bots and copy the exact id from the result" };
  if (!canManage(from, target)) return { status: 403, error: "that bot's automations are set up by bots in its own department or by its Chief, or it is unavailable. You can still hand it the work itself with coordinate_bots, or tell the person what to set up there." };
  return { forBot: { botId: target.id, name: target.name } };
}
