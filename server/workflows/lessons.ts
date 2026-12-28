import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { scrubText } from "../../shared/publish-scrub.ts";
import { holdsHeldCredential, redactSecretsInText } from "../../shared/redact.ts";
import type { LessonInput, LessonView, RuleDraft, WorkflowMutation } from "../../shared/workflows.ts";
import { routeLesson, type MatchableSkill } from "../skill-ownership/matcher.ts";
import { likelyNames, scrubNames } from "../skill-ownership/privacy.ts";
import type { WorkflowAccess } from "./access.ts";
import { WorkflowError, type WorkflowBinding, type WorkflowStore } from "./store.ts";

export type LessonSkill = MatchableSkill & { sha256: string };
export interface Teaching {
  skills(): readonly LessonSkill[];
  botId?: string;
  returned?: { at: number; feedback: string; personKey?: string; updatedAt: number };
}
export type Access = WorkflowAccess & { teaching: Teaching };
type LessonRow = Record<string, SQLOutputValue>;

// Restart invalidates uncommitted previews. Completed commands replay from the authorized receipt.
const previewKey = randomBytes(32);

function stale(): never {
  throw new WorkflowError(409, "This result changed. Refresh and try again.");
}

export function rejectCredentials(raw: string) {
  const scrubbed = scrubText(raw);
  if (scrubbed.counts.secrets || holdsHeldCredential(raw) || redactSecretsInText(raw) !== raw) {
    throw new WorkflowError(422, "Remove credentials before continuing.");
  }
  return scrubbed.text;
}

function checkDraft(draft: RuleDraft, feedback?: string): RuleDraft {
  const clean = { ...draft };
  const fields = Object.keys(draft) as (keyof RuleDraft)[];
  const names = feedback === undefined ? [] : likelyNames(
    "for " + [...Object.values(draft), feedback].join(" ").replace(/[.!?;:\n]/g, " "),
    "reviewing downrank hiring agency agencies direct recruiting campaign",
  );
  for (const field of fields) {
    const raw = draft[field]!;
    if (!raw) continue;
    const scrubbed = rejectCredentials(raw);
    if (feedback !== undefined) {
      clean[field] = scrubNames(scrubbed, names).replace(/(^|\s)@[\p{L}\p{N}_.-]+/gu, "$1<name>").trim() || "<private>";
    }
  }
  return clean;
}

function view(access: Access, row: LessonRow): LessonView {
  const discarded = row.status === "discarded";
  return {
    id: String(row.id), revision: Number(row.revision), baseDigest: String(row.baseDigest),
    audience: access.scope.audience, canApply: access.canEdit && !discarded, warnings: [],
    draft: row.draft ? JSON.parse(String(row.draft)) : { when: "", doThis: "", reason: "" },
    status: row.status as LessonView["status"],
    ...(access.canEdit && row.destination ? { destination: String(row.destination) } : {}),
  };
}

export function findLesson(store: WorkflowStore, access: Access, workflowId: string, id: string) {
  store.requireBinding(access.scope, workflowId);
  const row = store.db.prepare("SELECT * FROM workflow_lessons WHERE workflowId=? AND id=?").get(workflowId, id);
  if (!row || (!access.canEdit && row.actor !== access.scope.actor)) throw new WorkflowError(404, "Lesson unavailable");
  if (row.botId !== (access.teaching.botId ?? null)) stale();
  return row;
}

export function listLessons(store: WorkflowStore, access: Access, workflowId: string): LessonView[] {
  store.requireBinding(access.scope, workflowId);
  return store.db.prepare(`SELECT * FROM workflow_lessons WHERE workflowId=? AND status!='discarded'
    AND botId IS ? AND (actor=? OR ?) ORDER BY createdAt DESC LIMIT 50`)
    .all(workflowId, access.teaching.botId ?? null, access.scope.actor, Number(access.canEdit))
    .map(row => view(access, row));
}

export function matchLessonSkill(access: Access, draft: RuleDraft) {
  if (!access.canEdit) return;
  return routeLesson(Object.values(draft).join(" "), undefined, access.teaching.skills());
}

export function proposeLesson(store: WorkflowStore, access: Access, binding: WorkflowBinding,
  mutation: WorkflowMutation<LessonInput>): LessonView {
  const { scope, canEdit, teaching } = access;
  const { input, expectedRevision } = mutation;
  const { id, revision } = store.requireBinding(scope, binding.id);
  const shared = scope.audience.kind !== "private";
  if (revision !== expectedRevision) stale();
  if (shared) {
    if (!teaching.returned || input.deliveryAt !== teaching.returned.at) stale();
    if (input.mode === "once") throw new WorkflowError(403, "Return this item in Work.");
  } else if (input.shared || input.deliveryAt !== undefined || !canEdit) {
    throw new WorkflowError(403, "This correction is private.");
  }
  const draft = checkDraft(input.draft, teaching.returned?.feedback);
  const warnings = [];
  if (JSON.stringify(draft) !== JSON.stringify(input.draft)) warnings.push("redacted");
  if (shared && !input.shared) warnings.push("confirm-sharing");
  const once = input.mode === "once";
  const match = once ? undefined : matchLessonSkill(access, draft);
  const baseDigest = match?.sha256 ?? createHash("sha256").update(JSON.stringify([id, revision])).digest("hex");
  const previewToken = createHmac("sha256", previewKey).update(JSON.stringify([
    scope, id, revision, teaching.botId, teaching.returned, canEdit, draft, baseDigest, match?.name,
  ])).digest("hex");
  if (input.mode !== "save") {
    return {
      draft, status: once ? "once" : "preview", revision, baseDigest, audience: scope.audience, warnings,
      canApply: !once && canEdit, ...(match && { destination: match.name }), ...(!once && { previewToken }),
    };
  }

  const lessonId = store.command(scope, id, "lessons", mutation, (db, time) => {
    if (warnings.length || input.previewToken !== previewToken) stale();
    const text = JSON.stringify(draft);
    const delivery = input.deliveryAt ?? null;
    const bot = teaching.botId ?? null;
    const duplicate = db.prepare(`SELECT id FROM workflow_lessons WHERE workflowId=? AND revision=? AND actor=?
      AND deliveryAt IS ? AND botId IS ? AND draft=? AND status!='discarded' AND baseDigest=? AND destination IS ?`)
      .get(id, revision, scope.actor, delivery, bot, text, baseDigest, match?.name ?? null);
    if (duplicate) return String(duplicate.id);
    const ref = randomUUID();
    db.prepare(`INSERT INTO workflow_lessons
      (id,workflowId,revision,actor,deliveryAt,botId,destination,baseDigest,draft,status,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ref, id, revision, scope.actor, delivery, bot, match?.name ?? null, baseDigest, text,
        canEdit ? "saved" : "suggested", time);
    return ref;
  });
  return view(access, findLesson(store, access, id, lessonId));
}

export function discardLesson(store: WorkflowStore, access: Access, binding: WorkflowBinding,
  mutation: WorkflowMutation<{ lessonId: string }>): LessonView {
  const { id } = binding;
  const lessonId = store.command(access.scope, id, "discard-lesson", mutation, db => {
    const row = findLesson(store, access, id, mutation.input.lessonId);
    if (db.prepare("SELECT 1 FROM workflow_rules WHERE workflowId=? AND lessonId=?").get(id, row.id)) stale();
    db.prepare("DELETE FROM workflow_comparisons WHERE workflowId=? AND lessonId=?").run(id, row.id);
    db.prepare("UPDATE workflow_lessons SET status='discarded', draft=NULL, destination=NULL WHERE workflowId=? AND id=?")
      .run(id, row.id);
    return String(row.id);
  });
  return view(access, findLesson(store, access, id, lessonId));
}
