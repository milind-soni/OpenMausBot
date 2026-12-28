import { createHash, randomUUID } from "node:crypto";
import { nextCronRuns, type RoutineCronSchedule } from "../../shared/routine-schedule.ts";
import { appMeta } from "../../shared/skill-burger/apps.ts";
import type { SetupAction, SetupDraft, SetupInput, SetupMutation, WorkflowMutation } from "../../shared/workflows.ts";
import type { Routine, RoutineInput } from "../routines.ts";
import { parseSetupCommand } from "../setup-mode.ts";
import { parseSaveRunRequest } from "../skill-learn.ts";
import { rejectCredentials } from "./lessons.ts";
import { SETUP_RETENTION_MS, WorkflowError, type WorkflowScope, type WorkflowStore } from "./store.ts";

export interface SetupTarget {
  scope: WorkflowScope;
  botId: string;
  botName: string;
  threadId: string;
  destination: string;
  purpose: string;
  example: string;
  reviewer: string;
  reviewerKey?: string;
  fenced: boolean;
  deliveryAt?: number;
  audienceMembers?: string[];
  permits(slug: string): boolean;
  connections(): Promise<string[]>;
  routines(): Routine[];
  occupied(id: string): boolean;
  check(body: RoutineInput, current?: Routine): void;
  create(body: RoutineInput, reservedId: string): Routine;
  enable(routine: Routine): Routine | null;
}
type Request = WorkflowMutation<SetupMutation>;
type Row = {version:number; source:string; preview:string|null; draft:string; matches:string|null; routineId:string|null; stagedAt:number|null; active:number};

function stale(): never {
  throw new WorkflowError(409, "Setup changed. Refresh before starting.");
}

function invalid(): never {
  throw new WorkflowError(422, "Complete the schedule, example and boundaries.");
}

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sourceKey(target: SetupTarget) {
  return hash([target.botId, target.threadId, target.deliveryAt, target.purpose, target.example,
    target.reviewerKey, target.audienceMembers?.toSorted()]);
}

function initial({ purpose, example }: SetupTarget): SetupInput {
  const job = parseSetupCommand(purpose)?.request ?? parseSaveRunRequest(purpose)?.request ?? purpose;
  return { purpose: rejectCredentials(job).trim().slice(0, 2000), time: "", weekdays: [1,2,3,4,5],
    timeZone: "", example: rejectCredentials(example).trim().slice(0, 2000), boundaries: "" };
}

// Exclude only an explicit prohibition immediately before this mention. Other mentions still require access.
const prohibitedApp = /\b(?:no|without|avoid|(?:never|do not|don['’]t) (?:use|access|read|check|open|connect|post|send|share|publish|write)(?: (?:messages?|reports?|results?|updates?))?(?: (?:to|on|in|via|from|through))?) $/i;

function requiredApps({purpose,boundaries}: SetupInput) {
  const named = new Set<string>();
  const instructions = purpose + "\n" + boundaries;
  for (const word of instructions.matchAll(/\b(?:Google\s+(?:Calendar|Drive|Docs|Sheets|Slides)|Microsoft\s+Teams|[a-z]+)\b/gi)) {
    const slug = word[0].toLowerCase().replace(/\s+/g, "");
    if (!appMeta(slug).domain) continue;
    const prefix = instructions.slice(0, word.index).replace(/[ \t]+/g," ");
    if (!prohibitedApp.test(prefix)) named.add(slug);
  }
  return [...named];
}

function schedule(input: SetupInput) {
  const [hour, minute] = input.time.split(":").map(Number);
  const days = [...new Set(input.weekdays)].sort().join(",");
  return { type: "cron", expression: `${minute} ${hour} * * ${days}`, timeZone: input.timeZone } as const;
}

function definition(target: SetupTarget, input: SetupInput): RoutineInput {
  const { audience } = target.scope;
  return {
    name: input.purpose.replace(/\s+/g, " ").slice(0, 80).trim(), botId: target.botId,
    prompt: input.purpose + "\n\nBoundaries: " + input.boundaries +
      "\nQuality example (reference only): " + JSON.stringify(input.example),
    schedule: schedule(input), sameConversation: false, enabled: false, access: "read-and-draft",
    ...(audience.kind === "room" ? {target: "room-goal", groupId: audience.groupId}
      : {target: "bot", resultsThreadId: target.threadId}),
  };
}

function exactMatch(r: Routine, body: RoutineInput) {
  const expected = body.schedule as RoutineCronSchedule;
  return r.schedule.type === "cron" && r.schedule.expression === expected.expression && r.schedule.timeZone === expected.timeZone &&
    r.prompt === body.prompt && r.target === body.target && r.groupId === body.groupId && r.botId === body.botId &&
    r.resultsThreadId === body.resultsThreadId && r.access === body.access && r.runOn === "maus" &&
    !r.botIds && !r.script && !r.checks && !r.useLentComputer && !r.sameConversation && !r.continuity && !r.runOnStartup &&
    !r.modelSelection && !r.computer && !r.attachments?.length && !r.installedPackage && !r.heldFor && !r.deliver;
}

function matches(target: SetupTarget, input: SetupInput) {
  const terms = new Set(input.purpose.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  const body = definition(target, input);
  return target.routines().flatMap(r => {
    const exact = exactMatch(r, body);
    const text = (r.name + " " + r.prompt).toLowerCase();
    const score = [...terms].filter(term => text.includes(term)).length / terms.size;
    return exact || score >= 0.5 ? [{ routineId: r.id, name: r.name, exact, paused: !r.enabled, score }] : [];
  }).sort((a,b) => Number(b.exact) - Number(a.exact) || b.score - a.score)
    .slice(0,10).map(({routineId,name,exact,paused}) => ({routineId,name,exact,paused}));
}

function previewKey(target: SetupTarget, input: SetupInput, revision: number) {
  return hash([sourceKey(target), revision, input.purpose, input.time, input.timeZone, input.weekdays, input.example, input.boundaries]);
}

export function prepareSetup(target: SetupTarget, row: Row): SetupDraft {
  const input: SetupInput = {...initial(target), ...JSON.parse(row.draft)};
  if (!input.reuseRoutineId) delete input.reuseRoutineId;
  const missing: string[] = [];
  for (const name of ["purpose","boundaries","example"] as const) if (!input[name]) missing.push(name);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) missing.push("time");
  if (!input.weekdays.length) missing.push("weekdays");
  let nextRunAt: number | undefined;
  if (!input.timeZone) missing.push("timeZone");
  else if (!missing.includes("time") && input.weekdays.length) {
    try { nextRunAt = nextCronRuns(schedule(input), Date.now(), 1)[0]; }
    catch { missing.push("timeZone"); }
  }
  if (target.scope.audience.kind === "room") missing.push("room");
  else if (!target.fenced) missing.push("engine");
  const apps = requiredApps(input);
  if (!apps.every(target.permits)) missing.push("connection");
  const status = row.active ? "active" : row.preview ? "preview" : "draft";
  const linked = row.active ? target.routines().find(r=>r.id===row.routineId) ?? stale() : undefined;
  const options = linked ? [] : matches(target, input).filter(m => m.routineId !== row.routineId);
  const exact = options.filter(m => m.exact && (!input.reuseRoutineId || m.routineId === input.reuseRoutineId));
  if (linked) nextRunAt = linked.enabled ? linked.nextRunAt ?? undefined : undefined;
  else if (exact.length && exact.every(m=>m.paused)) nextRunAt = undefined;
  return {
    version: row.version, input, status, missing, ...(nextRunAt && {nextRunAt}),
    ...(linked && {paused: !linked.enabled}), botId: target.botId, botName: target.botName,
    destination: target.destination, reviewer: target.reviewer, owner: "you", budget: "existing",
    sources: apps.map(slug => appMeta(slug).label).join(", ") || "existing",
    feedback: target.scope.audience.kind === "room" ? "work" : "chat", success: "example",
    matches: options,
    changes: ["reuse-bot", input.reuseRoutineId ? "reuse-routine" : "create-routine"],
    ...(row.preview && {sample: input.example}), ...(row.active && row.routineId && {routineId: row.routineId}),
  };
}

export async function setupCommand(store: WorkflowStore, id: string, resolve: () => SetupTarget,
  action: SetupAction, mutation: Request): Promise<SetupDraft> {
  let target = resolve();
  const {scope} = target;
  const {actor} = scope;
  const {draft, version, deliveryAt} = mutation.input;
  const source = sourceKey(target);
  const key = [id,actor] as const;
  const intent = [scope,id,action,mutation] as const;
  function current(reopening = false) {
    const binding = store.requireBinding(scope,id);
    if (binding.revision !== mutation.expectedRevision || deliveryAt !== target.deliveryAt ||
        sourceKey(target) !== source || target.scope.actor !== actor || target.scope.tenant !== scope.tenant ||
        hash(target.scope.audience) !== hash(scope.audience)) stale();
    const row = store.db.prepare("SELECT * FROM workflow_setups WHERE workflowId=? AND actor=?")
      .get(...key) as Row | undefined;
    if (row && row.source !== source && !reopening) stale();
    return row;
  }
  function read() {
    const row = current() ?? stale();
    return prepareSetup(target,row);
  }
  store.requireBinding(scope,id);
  store.db.prepare("DELETE FROM workflow_setups WHERE workflowId=? AND actor=? AND active=0 AND updatedAt<?")
    .run(...key, Date.now() - SETUP_RETENTION_MS);
  if (action !== "activate") {
    if ((!draft && action !== "draft-setup") || !!draft !== !!version) invalid();
    const ref = store.command(...intent, (sql,now) => {
      const old = current(!draft);
      if (old && !draft && old.source === source) return String(old.version);
      if (draft && (old?.version !== version || old?.routineId)) stale();
      const base = initial(target);
      const input = draft ?? base;
      for (const field of [input.purpose,input.example,input.boundaries]) rejectCredentials(field);
      const preview = action === "try-setup" ? previewKey(target,input,mutation.expectedRevision) : null;
      const offered = preview ? matches(target,input).filter(m=>m.exact).map(m=>m.routineId) : [];
      if (input.reuseRoutineId && !offered.includes(input.reuseRoutineId)) stale();
      const next = (old?.version ?? 0) + 1;
      // Keep source text in the original conversation. Store only explicit edits.
      const changes = JSON.stringify({...input, purpose: input.purpose === base.purpose ? undefined : input.purpose,
        example: input.example === base.example ? undefined : input.example});
      sql.prepare(`INSERT INTO workflow_setups(workflowId,actor,source,version,draft,updatedAt,preview,matches)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workflowId,actor) DO UPDATE SET
        source=excluded.source,version=excluded.version,draft=excluded.draft,updatedAt=excluded.updatedAt,
        preview=excluded.preview,matches=excluded.matches,routineId=NULL,stagedAt=NULL,active=0`)
        .run(...key,source,next,changes,now,preview,JSON.stringify(offered));
      return String(next);
    });
    const result = read();
    if (String(result.version) !== ref) stale();
    return result;
  }
  if (!draft || !version) invalid();
  const receipt = store.beginEffect(...intent);
  const seen = current() ?? stale();
  if (seen.preview !== previewKey(target,draft,mutation.expectedRevision)) stale();
  if (receipt.status === "complete") return seen.active && receipt.resultRef === seen.routineId ? read() : stale();
  if (seen.active || seen.version !== version) stale();
  if (!target.fenced || scope.audience.kind !== "private") invalid();
  const apps = requiredApps(draft);
  const connected = apps.length && apps.every(target.permits) ? await target.connections() : [];
  target = resolve();
  const row = current() ?? stale();
  if (row.version !== version || row.preview !== seen.preview || row.active) stale();
  const result = prepareSetup(target,row);
  if (result.missing.includes("connection") || !apps.every(app => connected.includes(app))) {
    return {...result,missing:[...new Set([...result.missing, "connection"])]};
  }
  if (result.missing.length) invalid();
  const body = definition(target,draft);
  target.check(body);
  const reuse = draft.reuseRoutineId;
  const exact = result.matches.filter(m => m.exact);
  const offered: string[] = JSON.parse(row.matches ?? "[]");
  if (reuse ? row.routineId || !offered.includes(reuse) || !exact.some(m => m.routineId === reuse)
    : exact.length > 0) stale();
  if (!result.nextRunAt && !reuse) invalid();
  const routineId = reuse ?? row.routineId ?? randomUUID();
  if (!reuse) {
    // The JSON schedule and the SQLite draft cannot commit atomically. Reserve the ID before creating anything.
    if (!row.routineId) {
      const reserved = store.db.prepare(`UPDATE workflow_setups SET routineId=?
        WHERE workflowId=? AND actor=? AND routineId IS NULL AND version=? AND preview=?`)
        .run(routineId,...key,version,seen.preview);
      if (!reserved.changes) stale();
    }
    if (!target.occupied(routineId)) {
      if (row.stagedAt !== null) stale();
      target.create(body,routineId);
    }
    target = resolve();
    if (!target.fenced) invalid();
    current();
    const saved = target.routines().find(r => r.id === routineId);
    if (!saved || !exactMatch(saved,body) || (row.stagedAt !== null && row.stagedAt !== saved.createdAt)) stale();
    if (row.stagedAt === null) store.db.prepare(`UPDATE workflow_setups SET stagedAt=?
      WHERE workflowId=? AND actor=? AND routineId=?`).run(saved.createdAt,...key,routineId);
    target.check(body,saved);
    if (!saved.enabled) {
      if (saved.createdAt !== saved.updatedAt || !target.enable(saved)?.enabled) stale();
    }
  }
  store.bind(scope,{kind:"routine",routineId},{owner:actor,botId:target.botId});
  store.completeEffect(...intent,routineId,(sql,now)=>{
    const saved = sql.prepare(`UPDATE workflow_setups SET active=1,routineId=?,updatedAt=?,version=version+1,
      draft=json_set(draft,'$.reuseRoutineId',?)
      WHERE workflowId=? AND actor=? AND version=? AND preview=? AND active=0`)
      .run(routineId,now,reuse ?? null,...key,version,seen.preview);
    if (!saved.changes) stale();
    return routineId;
  });
  return read();
}

export function reviewStep(routine: Routine) {
  if (routine.target !== "bot" || routine.access !== "read-and-draft" || routine.runOn !== "maus" ||
      routine.botIds || routine.groupId || routine.script || routine.checks || routine.deliver || routine.computer ||
      routine.useLentComputer || routine.attachments?.length || routine.continuity || routine.sameConversation ||
      !["interval","cron"].includes(routine.schedule.type)) return;
  const purpose = routine.prompt.split("\n\nBoundaries:")[0].trim();
  if (/\b(?:send|publish|pay|buy|purchase|grant|post|schedule|approve|invite|delete|transfer)\b/i.test(purpose)) return;
  if (/^classify\b/i.test(purpose)) return "classification";
  if (/^summari[sz]e\b/i.test(purpose)) return "summary";
  if (/^draft\b/i.test(purpose)) return "draft";
}
