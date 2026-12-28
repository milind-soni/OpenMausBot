import type { Execution } from "./evidence.ts";
import { sourcePlan } from "./authority.ts";
import { WorkflowError, type WorkflowStore } from "./store.ts";

function changed(): never {
  throw new WorkflowError(409,"Check the source before continuing.");
}

export function planSources(store:WorkflowStore,execution:Execution,required?:string[]) {
  const {scope,binding,memory,key,step}=execution;
  if (!memory) return;
  return sourcePlan({store,scope,memory,canEdit:false,attempt:key},binding,step ?? memory.title,required);
}

export function verifySources(store:WorkflowStore,execution:Execution,initial?:ReturnType<typeof planSources>) {
  const {binding,key,botId,threadId}=execution;
  const row=store.db.prepare(`SELECT * FROM workflow_source_uses WHERE workflowId=? AND attempt=?`).get(binding.id,key);
  if (row && (row.botId!==botId || row.threadId!==threadId)) changed();
  const current=planSources(store,execution,row ? JSON.parse(String(row.fields)) : undefined);
  if ((initial && current?.digest!==initial.digest) || (row && current?.digest!==row.digest) ||
      (!row && !initial && current)) changed();
  return current;
}

export function recordSources(store:WorkflowStore,execution:Execution,initial:ReturnType<typeof planSources>,at:number) {
  const {scope,binding,key,botId,threadId}=execution;
  // A Work key names the next delivery. Its owner may re-run a held draft, never replace a submitted snapshot.
  if (binding.origin.kind==="work" && execution.holderSince!==undefined && initial) {
    store.db.prepare(`DELETE FROM workflow_source_uses WHERE workflowId=? AND attempt=? AND botId=? AND threadId=?
      AND digest<>? AND NOT EXISTS (SELECT 1 FROM workflow_uses WHERE workflowId=? AND attempt=? AND resultId IS NOT NULL)`)
      .run(binding.id,key,botId,threadId,initial.digest,binding.id,key);
  }
  const plan=verifySources(store,execution,initial);
  if (!plan) return;
  store.db.prepare(`INSERT INTO workflow_source_uses(workflowId,attempt,botId,threadId,fields,digest,createdAt)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(workflowId,attempt) DO NOTHING`)
    .run(binding.id,key,botId,threadId,JSON.stringify(plan.fields),plan.digest,at);
  for (const field of plan.once) {
    store.db.prepare(`UPDATE workflow_authorities SET usedBy=? WHERE seq=(
      SELECT seq FROM workflow_authorities WHERE tenant=? AND workflowId=? AND field=? AND cleared=0
        AND scope IN ('once','job') AND (usedBy IS NULL OR usedBy=?) ORDER BY seq DESC LIMIT 1)
      AND scope='once' AND usedBy IS NULL`).run(key,scope.tenant,binding.id,field,key);
  }
}
