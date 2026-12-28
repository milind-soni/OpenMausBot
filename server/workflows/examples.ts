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

function eligible(access: ExampleAccess, target: ExampleTeam) {
  const group = access.groups.find(g => g.id === target.groupId);
  return group && group.reviewers.some(r => r.id === target.reviewerId) &&
    sampleRoles.every(role => group.botIds.includes(target.assignments[role]));
}

function receipt(id: string, input: ExampleInstall): ExampleReceipt {
  if ("botId" in input) return {id, paused: true, routineId: id};
  const {groupId, reviewerId, assignments} = input;
  return {id, paused: true, groupId, reviewerId, assignments};
}

export function previewExample(access: ExampleAccess, slug: string, version: number, rule: SampleRule = "direct",
  existing?: WorkflowStore): SampleView {
  const {team, bots, groups, tenant, actor} = access;
  const {cases, fingerprint, missingConnections} = leadTemplate(slug, version, rule);
  const view: SampleView = {
    slug: "lead-shortlist", version: 1, rule, cases, fingerprint, missingConnections, team, bots, groups,
    canInstall: team ? groups.length > 0 : bots.length > 0,
    roles: team ? [...sampleRoles] : [], footprint: team ? "draft-kit" : "paused-routine",
  };
  if (team && existing && view.canInstall) {
    const rows = existing.db.prepare(`SELECT id,selection FROM workflow_examples
      WHERE tenant=? AND id IN (SELECT exampleId FROM workflow_example_requests WHERE tenant=? AND actor=?)
      AND status='paused' AND json_extract(selection,'$.fingerprint')=?
      ORDER BY createdAt DESC`).iterate(tenant, tenant, actor, fingerprint);
    for (const row of rows) {
      const target: ExampleInstall = JSON.parse(String(row.selection));
      if ("groupId" in target && eligible(access, target)) {
        view.installed = receipt(String(row.id), target);
        break;
      }
    }
  }
  return view;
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
  const selection = JSON.stringify(input);
  const {id, pending} = store.transaction((sql, now) => {
    const key = [tenant, actor, requestId] as const;
    if (sql.prepare("SELECT 1 FROM workflow_commands WHERE tenant=? AND actor=? AND requestId=?").get(...key)) stale();
    const prior = sql.prepare("SELECT exampleId FROM workflow_example_requests WHERE tenant=? AND actor=? AND requestId=?")
      .get(...key);
    const found = sql.prepare("SELECT id,status FROM workflow_examples WHERE tenant=? AND selection=?").get(tenant, selection);
    if (prior && prior.exampleId !== found?.id) stale();
    const id = found ? String(found.id) : randomUUID();
    if (!found) sql.prepare("INSERT INTO workflow_examples(id,tenant,actor,selection,status,createdAt) VALUES(?,?,?,?,?,?)")
      .run(id, tenant, actor, selection, team ? "paused" : "pending", now);
    if (!prior) sql.prepare("INSERT INTO workflow_example_requests(tenant,actor,requestId,exampleId) VALUES(?,?,?,?)")
      .run(...key, id);
    return {id, pending: found?.status !== "paused"};
  });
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
