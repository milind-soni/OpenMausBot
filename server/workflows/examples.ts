import { randomUUID } from "node:crypto";
import { normalizeCronSchedule } from "../../shared/routine-schedule.ts";
import {
  sampleRoles, type ExampleInstall, type ExampleReceipt, type ExampleTeam,
  type SampleRule, type SampleView, type WorkflowMutation,
} from "../../shared/workflows.ts";
import type { Routine, RoutineInput } from "../routines.ts";
import { leadTemplate } from "./lead-sample.ts";
import { WorkflowError, type WorkflowStore } from "./store.ts";

export interface ExampleAccess extends Pick<SampleView, "team" | "bots" | "groups"> {
  actor: string;
  tenant: string;
  prepare(body: RoutineInput): (id: string, pending: boolean) => Routine;
}

function stale(): never {
  throw new WorkflowError(409, "Example changed. Refresh before installing.");
}

export function eligible(access: ExampleAccess, target: ExampleTeam) {
  const group = access.groups.find(g => g.id === target.groupId);
  return group && group.reviewers.some(r => r.id === target.reviewerId) &&
    sampleRoles.every(role => group.botIds.includes(target.assignments[role]));
}

export function receipt(id: string, input: ExampleInstall | ExampleTeam): ExampleReceipt {
  if ("botId" in input) return {id, paused: true, routineId: id};
  const {groupId, reviewerId, assignments} = input;
  return {id, paused: true, groupId, reviewerId, assignments};
}

export function previewExample(access: ExampleAccess, slug: string, version: number, rule: SampleRule = "direct",
  existing?: WorkflowStore): SampleView {
  const {team, bots, groups, tenant, actor} = access;
  const {cases, fingerprint, missingConnections, job} = leadTemplate(slug, version, rule);
  const view: SampleView = {
    slug: "lead-shortlist", version: 1, rule, cases, fingerprint, missingConnections, team, bots, groups,
    canInstall: team ? groups.length > 0 : bots.length > 0,
    roles: team ? [...sampleRoles] : [], footprint: team ? "draft-kit" : "paused-routine",
  };
  if (team && existing && view.canInstall) {
    const row = existing.db.prepare(`SELECT e.id,e.selection,e.job FROM workflow_example_requests r
      JOIN workflow_examples e ON e.id=r.exampleId AND e.tenant=r.tenant
      WHERE r.tenant=? AND r.actor=? AND e.status='paused' AND json_extract(e.selection,'$.fingerprint')=?
      ORDER BY r.rowid DESC LIMIT 1`).get(tenant, actor, fingerprint);
    if (row) {
      const target: ExampleInstall = JSON.parse(String(row.selection));
      if ("groupId" in target && eligible(access, target) && (!row.job || row.job === JSON.stringify(job(target)))) {
        view.installed = receipt(String(row.id), target);
      }
    }
  }
  return view;
}

export function reserveDraft(store: WorkflowStore, {tenant, actor, team}: ExampleAccess,
  requestId: string, input: ExampleInstall | (ExampleTeam & {copyDigest: string}), job: string | null) {
  const selection = JSON.stringify(input);
  return store.transaction((sql, now) => {
    const key = [tenant, actor, requestId] as const;
    if (sql.prepare("SELECT 1 FROM workflow_snoozes WHERE tenant=? AND actor=? AND requestId=?").get(...key)) stale();
    if (sql.prepare("SELECT 1 FROM workflow_commands WHERE tenant=? AND actor=? AND requestId=?").get(...key)) stale();
    if ("copyDigest" in input && sql.prepare(`SELECT 1 FROM workflow_examples WHERE tenant=? AND
      json_extract(selection,'$.copyDigest')=? AND json_extract(selection,'$.groupId')=? AND selection<>?`)
      .get(tenant, input.copyDigest, input.groupId, selection)) stale();
    const prior = sql.prepare("SELECT exampleId FROM workflow_example_requests WHERE tenant=? AND actor=? AND requestId=?")
      .get(...key);
    const found = sql.prepare("SELECT id,status,job FROM workflow_examples WHERE tenant=? AND selection=?").get(tenant, selection);
    if (prior && prior.exampleId !== found?.id) stale();
    const id = found ? String(found.id) : randomUUID();
    if (!found) sql.prepare("INSERT INTO workflow_examples(id,tenant,actor,selection,status,createdAt,job) VALUES(?,?,?,?,?,?,?)")
      .run(id, tenant, actor, selection, team ? "paused" : "pending", now, job);
    else if (found.job === null && job && !("copyDigest" in input)) sql.prepare("UPDATE workflow_examples SET job=? WHERE tenant=? AND id=?")
      .run(job, tenant, id);
    else if (found.job !== job) stale();
    if (!prior) sql.prepare("INSERT INTO workflow_example_requests(tenant,actor,requestId,exampleId) VALUES(?,?,?,?)")
      .run(...key, id);
    return {id, pending: found?.status !== "paused"};
  });
}

export function installExample(store: WorkflowStore, access: ExampleAccess,
  {expectedRevision, input, requestId}: WorkflowMutation<ExampleInstall>): ExampleReceipt {
  const {team, tenant, actor} = access;
  const template = leadTemplate(input.slug, input.version, input.rule);
  if (expectedRevision !== input.version || input.fingerprint !== template.fingerprint) stale();
  if (team !== ("groupId" in input)) throw new WorkflowError(422, "Invalid example destination");
  if (!access.bots.length) throw new WorkflowError(403, "Example installation unavailable");
  if ("groupId" in input ? !eligible(access, input) : !access.bots.some(b => b.id === input.botId)) {
    throw new WorkflowError(404, "Example destination unavailable");
  }
  const body = "botId" in input ? template.routine(input.botId, input.timeZone) : undefined;
  if (body) {
    try { normalizeCronSchedule(body.schedule); }
    catch { throw new WorkflowError(422, "Invalid time zone"); }
  }
  const stage = body && access.prepare(body);
  // Reserve the schedule ID before the JSON write. A retry may only recover this same paused draft.
  const job = "groupId" in input ? JSON.stringify(template.job(input)) : null;
  const {id, pending} = reserveDraft(store, access, requestId, input, job);
  if (body && stage) {
    const saved = stage(id, pending);
    if (saved.id !== id || saved.enabled || saved.target !== "bot" || saved.botId !== body.botId ||
        saved.access !== "read-and-draft" || saved.prompt !== body.prompt || saved.name !== body.name ||
        saved.createdAt !== saved.updatedAt || saved.sameConversation || saved.runOnStartup || saved.script ||
        saved.botIds || saved.checks || saved.runOn !== "maus" || saved.schedule.type !== "cron" ||
        body.schedule.type !== "cron" || saved.schedule.timeZone !== body.schedule.timeZone ||
        saved.schedule.expression !== body.schedule.expression) stale();
    if (pending) {
      store.bind({tenant, actor, audience: {kind: "private", personKey: actor}}, {kind: "routine", routineId: id},
        {owner: actor, botId: body.botId});
      const updated = store.db.prepare("UPDATE workflow_examples SET status='paused' WHERE tenant=? AND actor=? AND id=?")
        .run(tenant, actor, id);
      if (!updated.changes) stale();
    }
  }
  return receipt(id, input);
}
