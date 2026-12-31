import { createHash, createHmac, randomUUID } from "node:crypto";
import { scrubText } from "../../shared/publish-scrub.ts";
import { holdsHeldCredential, redactSecretsInText } from "../../shared/redact.ts";
import type { FindingDelivery, FindingDestination, FindingInput, FindingPreview, WorkflowMutation } from "../../shared/workflows.ts";
import { REVIEW_RETENTION_MS, WorkflowError, type WorkflowBinding, type WorkflowScope, type WorkflowStore } from "./store.ts";

export interface FindingAccess {
  scope: WorkflowScope;
  sourceVersion: unknown;
  restricted: readonly string[];
  destinations: { choice: FindingDestination; members: string[] }[];
  draftable(botId:string,threadId:string,creationKey:string):boolean;
  visible(destination: FindingDestination, threadId: string): boolean;
  open(destination: FindingDestination, excerpt: string, creationKey: string): string;
}

type Command = WorkflowMutation<FindingInput>;

function stale(): never {
  throw new WorkflowError(409, "The finding changed. Review it again.");
}

export function safeExcerpt(text: string, restricted: readonly string[]) {
  if (!text || scrubText(text).text !== text || holdsHeldCredential(text) || redactSecretsInText(text) !== text) return false;
  const normalized = text.normalize("NFKC").toLowerCase();
  if (/@|:\/\/|\b(?:data|file|mailto):|\/[\w-]+\/|[\p{L}\p{N}_-]\.[a-z][a-z0-9]{0,14}\b|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/u.test(normalized)) return false;
  const padded = " " + normalized.replace(/[^\p{L}\p{N}]+/gu," ") + " ";
  return restricted.every(value => {
    const term = value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();
    return !term || !padded.includes(" "+term+" ");
  });
}

function findingReasons(store: WorkflowStore, binding: WorkflowBinding, results: ReadonlySet<string>) {
  const work = binding.origin.kind==="work";
  const choices = store.db.prepare(`WITH current AS (
    SELECT CASE WHEN ? THEN CASE o.verdict
      WHEN 'changes' THEN 'returned' WHEN 'accepted' THEN 'accepted' ELSE 'submitted' END
      ELSE o.reasonCode END AS code, coalesce(o.at,r.at) AS at
    FROM workflow_results r LEFT JOIN workflow_outcomes o ON o.seq=(
      SELECT max(seq) FROM workflow_outcomes WHERE resultId=r.id AND verdict IS NOT NULL)
    WHERE r.workflowId=? AND r.id IN (SELECT value FROM json_each(?)) AND o.verdict IS NOT 'reversed'
  ) SELECT code FROM current WHERE code IS NOT NULL AND at>=?
    GROUP BY code ORDER BY count(*) DESC,max(at) DESC,code LIMIT 50`)
    .all(Number(work),binding.id,JSON.stringify([...results]),store.now()-REVIEW_RETENTION_MS).map(row=>String(row.code));
  return work && !choices.length ? ["follow_up"] : choices;
}

function approvedTargets(store: WorkflowStore, access: FindingAccess, binding: WorkflowBinding, command: Command,
  results: ReadonlySet<string>) {
  if (binding.revision !== command.expectedRevision) stale();
  const { excerpt, destinations, reason } = command.input;
  const targets = new Map(access.destinations.map(target => [target.choice.id,target]));
  const selected = destinations.map(id => targets.get(id));
  const reasons = findingReasons(store,binding,results);
  const canShare = (!reason || reasons.includes(reason)) && destinations.length > 0 && selected.every(target => target?.choice.allowed) &&
    safeExcerpt(excerpt,access.restricted);
  const key = store.db.prepare("SELECT secret FROM workflow_finding_key").get()!.secret as Uint8Array;
  const fingerprint = createHmac("sha256",key).update(JSON.stringify([
    access.scope, binding.id, binding.revision, access.sourceVersion, excerpt, reason, destinations, selected,
  ])).digest("hex");
  return {canShare,fingerprint,targets,reasons};
}

export function prepareFinding(store: WorkflowStore, access: FindingAccess, binding: WorkflowBinding, command: Command,
  results: ReadonlySet<string>): FindingPreview {
  const {canShare,fingerprint,targets,reasons} = approvedTargets(store,access,binding,command,results);
  const deliveries: FindingDelivery[] = [];
  for (const row of store.db.prepare(`SELECT destinationId,threadId FROM workflow_findings
      WHERE workflowId=? AND actor=? AND threadId IS NOT NULL ORDER BY createdAt DESC LIMIT 50`)
    .all(binding.id,access.scope.actor)) {
    const destinationId = String(row.destinationId), threadId = String(row.threadId);
    const target = targets.get(destinationId)?.choice;
    if (target && access.visible(target,threadId)) deliveries.push({destinationId,threadId,kind:target.kind,status:"existing"});
  }
  return {destinations:access.destinations.map(target=>target.choice),canShare,fingerprint,reasons,deliveries};
}

export function shareFinding(store: WorkflowStore, access: FindingAccess, binding: WorkflowBinding, command: Command,
  results: ReadonlySet<string>) {
  const {canShare,fingerprint,targets} = approvedTargets(store,access,binding,command,results);
  if (command.input.fingerprint !== fingerprint) stale();
  if (!canShare) throw new WorkflowError(403,"Finding unavailable");
  const {scope} = access;
  const effect = [scope,binding.id,"share-finding",command] as const;
  const prior = store.beginEffect(...effect);
  const {excerpt,destinations,reason} = command.input;
  const digest = createHash("sha256").update(excerpt).digest("hex");
  const deliveries: FindingDelivery[] = [];
  for (const destinationId of destinations) {
    const target = targets.get(destinationId)!.choice;
    const {kind} = target;
    const row = store.transaction((db,time) => {
      if (store.requireBinding(scope,binding.id).revision !== command.expectedRevision) stale();
      const values = [binding.id,destinationId,digest] as const;
      const existing = db.prepare(`SELECT creationKey,threadId,actor,requestId FROM workflow_findings
        WHERE workflowId=? AND destinationId=? AND digest=?`).get(...values);
      if (existing) return existing;
      if (prior.status === "complete") stale();
      const creationKey = "finding:"+randomUUID();
      db.prepare(`INSERT INTO workflow_findings(workflowId,destinationId,digest,actor,requestId,creationKey,reason,createdAt)
        VALUES(?,?,?,?,?,?,?,?)`).run(...values,scope.actor,command.requestId,creationKey,reason ?? null,time);
      return {creationKey,threadId:null,actor:scope.actor,requestId:command.requestId};
    });
    const threadId = row.threadId ? String(row.threadId) : access.open(target,excerpt,String(row.creationKey));
    if (!row.threadId) store.db.prepare("UPDATE workflow_findings SET threadId=? WHERE workflowId=? AND creationKey=? AND threadId IS NULL")
      .run(threadId,binding.id,row.creationKey);
    const created = row.actor===scope.actor && row.requestId===command.requestId;
    if (!access.visible(target,threadId)) deliveries.push({destinationId,kind,status:"blocked"});
    else {
      const draftable = kind==="bot" && row.actor===scope.actor && access.draftable(destinationId,threadId,String(row.creationKey));
      deliveries.push({destinationId,kind,threadId,status:created?"created":"existing",...(draftable && {draftable:true})});
    }
  }
  store.completeEffect(...effect,digest);
  return {deliveries};
}
