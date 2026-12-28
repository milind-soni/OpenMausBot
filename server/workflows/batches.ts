import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type { BatchAction, BatchItem, BatchRequest, BatchRow, BatchView, WorkflowOrigin } from "../../shared/workflows.ts";
import { createJobSlots } from "../job-slots.ts";
import { hashText } from "../skill-ownership/sections.ts";
import type { WorkflowAccess } from "./access.ts";
import { canonical, WorkflowError, type WorkflowBinding, type WorkflowStore } from "./store.ts";

export interface BatchAccess extends WorkflowAccess {
  origin:WorkflowOrigin;
  botId:string;
  material:string;
  deliveryKey?:string;
  busy:boolean;
}
type Resolve=()=>BatchAccess|undefined;
type Input=Omit<BatchRequest,"origin">;
type Runner=(kind:BatchItem["kind"])=>Promise<string>;
type Report=NonNullable<BatchView["batch"]>;
const budget={count:20,bytes:1024,usd:0};
const slots=createJobSlots(2);
const leaseMs=30_000;
const digest=(...values:unknown[])=>hashText(canonical(values));
const classifier=`
  const {parentPort}=require("node:worker_threads");
  parentPort.on("message",kind=>{
    parentPort.postMessage({direct:"keep",agency:"downrank",excluded:"exclude",unknown:"ask"}[kind]);
  });
`;

// Workers receive only a closed category. Account names, prompts and credentials never cross this boundary.
function localLane() {
  let worker:Worker|undefined;
  async function close() {
    const current=worker;
    worker=undefined;
    await current?.terminate();
  }
  const run:Runner=async kind=>{
    const active=worker??=new Worker(classifier,{eval:true,env:{},execArgv:[]});
    try {
      return await new Promise<string>((resolve,reject)=>{
        function clear() {
          clearTimeout(timer);
          active.off("error",failed).off("exit",failed).off("message",result);
        }
        function failed() {
          clear();
          reject(new Error("Local classifier unavailable"));
        }
        function result(value:string) {
          clear();
          resolve(value);
        }
        const timer=setTimeout(failed,5000);
        active.once("error",failed).once("exit",failed).once("message",result);
        active.postMessage(kind);
      });
    } catch(error) {
      await close();
      throw error;
    }
  };
  return {run,close};
}

function stale():never { throw new WorkflowError(409,"Batch changed. Refresh and try again."); }
function forbidden():never { throw new WorkflowError(403,"Batch unavailable"); }
function invalid():never { throw new WorkflowError(422,"Invalid batch"); }

function source(access:BatchAccess,revision:number) {
  return digest(classifier,access.scope.tenant,access.scope.audience,access.origin,revision,
    access.material,access.deliveryKey,access.botId);
}

export function planBatch(access:BatchAccess,ref:Pick<WorkflowBinding,"id"|"revision">,items:BatchItem[],limit:typeof budget) {
  if(!access.canEdit || access.busy) forbidden();
  if(limit.usd!==0 || !Number.isSafeInteger(limit.count) || !Number.isSafeInteger(limit.bytes) ||
    !items.length || items.length>Math.min(budget.count,limit.count)) invalid();
  const resources=new Set<string>();
  const pinned=source(access,ref.revision);
  let bytes=0;
  const rows=items.map(({key,kind})=>{
    const resource=digest(ref.id,key.trim().normalize("NFC").toLowerCase());
    if(!key.trim() || key!==key.trim() || key.length>64 || /[\p{Cc},]/u.test(key) ||
      !["direct","agency","unknown","excluded"].includes(kind) || resources.has(resource)) invalid();
    bytes+=Buffer.byteLength(key);
    resources.add(resource);
    return {id:randomUUID(),resource,key,kind,fingerprint:digest(pinned,resource,kind)};
  });
  if(bytes>Math.min(budget.bytes,limit.bytes)) invalid();
  return {pinned,rows,bytes};
}

function finish(db:DatabaseSync,id:string) {
  db.prepare(`UPDATE workflow_batches SET expires=NULL,state=CASE
    WHEN EXISTS(SELECT 1 FROM workflow_batch_items WHERE batchId=? AND state='stopped') THEN 'stopped'
    WHEN NOT EXISTS(SELECT 1 FROM workflow_batch_items WHERE batchId=? AND state='failed') THEN 'complete'
    WHEN EXISTS(SELECT 1 FROM workflow_batch_items WHERE batchId=? AND state='done') THEN 'partial' ELSE 'failed' END
    WHERE id=? AND state='running' AND NOT EXISTS(
      SELECT 1 FROM workflow_batch_items WHERE batchId=? AND state IN ('queued','running'))`).run(id,id,id,id,id);
}

function halt(db:DatabaseSync,id:string,now:number,state:"failed"|"stopped") {
  db.prepare(`UPDATE workflow_batch_items SET state=?,epoch=epoch+1,expires=NULL,
    waitMs=waitMs+CASE WHEN state='queued' THEN max(0,?-queuedAt) ELSE 0 END,
    runMs=runMs+CASE WHEN state='running' THEN max(0,?-startedAt) ELSE 0 END
    WHERE batchId=? AND state IN ('queued','running')`).run(state,now,now,id);
  finish(db,id);
}

function recover(db:DatabaseSync,access:BatchAccess,now:number) {
  const expired=db.prepare(`SELECT id FROM workflow_batches WHERE tenant=? AND botId=? AND state='running'
    AND (expires<=? OR EXISTS(SELECT 1 FROM workflow_batch_items WHERE batchId=workflow_batches.id AND expires<=?))`)
    .get(access.scope.tenant,access.botId,now,now);
  if(expired) halt(db,String(expired.id),now,"failed");
}

function view(store:WorkflowStore,access:BatchAccess,binding?:WorkflowBinding,receipt?:string):BatchView {
  const {db}=store;
  const pinned=source(access,binding?.revision??1);
  const parent=binding && db.prepare(`SELECT * FROM workflow_batches WHERE workflowId=? AND source=?
    AND (? IS NULL OR id=?) ORDER BY rowid DESC LIMIT 1`).get(binding.id,pinned,receipt??null,receipt??null);
  if(receipt && !parent) stale();
  const active=binding && db.prepare("SELECT id FROM workflow_batches WHERE workflowId=? AND state='running'").get(binding.id);
  const parallel=!!binding && !!db.prepare(`SELECT 1 FROM workflow_batches b WHERE workflowId=? AND source=?
    AND slots=1 AND state='complete' AND epoch=1 AND EXISTS(
      SELECT 1 FROM workflow_batch_items WHERE batchId=b.id AND position>0 AND waitMs>0)`).get(binding.id,pinned);
  const busy=access.busy || !!active;
  const canStart=access.canEdit && !busy;
  const result:BatchView={
    fingerprint:digest(pinned,parent?.id,parent?.epoch),canStart,canStop:false,canRetry:false,parallel,limit:budget.count,
    reason:!access.canEdit?"review":access.busy?"busy":!parallel?"serial":"",
  };
  if(!parent) return result;
  const id=String(parent.id);
  const rows:BatchRow[]=db.prepare("SELECT * FROM workflow_batch_items WHERE batchId=? ORDER BY position").all(id)
    .map(row=>({id:String(row.id),key:String(row.name),kind:row.kind as BatchItem["kind"],state:row.state as BatchRow["state"],
      waitMs:Number(row.waitMs),runMs:Number(row.runMs),...(row.label ? {label:String(row.label)} : {})}));
  result.canStop=access.canEdit && active?.id===id;
  result.canRetry=canStart && Number(parent.epoch)<3 && rows.some(row=>row.state==="failed");
  result.batch={id,state:parent.state as Report["state"],slots:parent.slots as 1|2,rows,reservedUsd:Number(parent.reservedUsd),
    waitMs:rows.reduce((n,r)=>n+r.waitMs,0),runMs:rows.reduce((n,r)=>n+r.runMs,0)};
  return result;
}

function dispatch(store:WorkflowStore,resolve:Resolve,access:BatchAccess,binding:WorkflowBinding,
  id:string,epoch:number,lanes:number,execute?:Runner) {
  const pinned=source(access,binding.revision);
  const generation=store.generation;
  function authorized<T>(action:(db:DatabaseSync,now:number)=>T) {
    if(store.generation!==generation) return;
    return store.transaction((db,now)=>{
      recover(db,access,now);
      if(!db.prepare(`SELECT 1 FROM workflow_batches WHERE id=? AND workflowId=? AND source=?
        AND state='running' AND epoch=?`).get(id,binding.id,pinned,epoch)) return;
      const current=resolve();
      const job=current && store.get(current.scope,binding.id);
      if(!job || !current?.canEdit || current.busy || current.scope.actor!==access.scope.actor ||
        source(current,job.revision)!==pinned) {
        halt(db,id,now,"stopped");
        return;
      }
      return action(db,now);
    });
  }
  async function child(run:Runner) {
    const row=authorized((db,now)=>{
      const claimed=db.prepare(`UPDATE workflow_batch_items SET state='running',startedAt=?,expires=?,
        waitMs=waitMs+max(0,?-queuedAt) WHERE id=(SELECT id FROM workflow_batch_items
          WHERE batchId=? AND state='queued' ORDER BY position LIMIT 1) RETURNING *`).get(now,now+leaseMs,now,id);
      if(claimed) db.prepare("UPDATE workflow_batches SET expires=? WHERE id=?").run(now+leaseMs,id);
      return claimed;
    });
    if(!row) return false;
    const kind=row.kind as BatchItem["kind"];
    let label:string|null=null;
    if(row.fingerprint===digest(pinned,row.resource,kind)) {
      try {
        const value=await run(kind);
        if(["keep","downrank","exclude","ask"].includes(value)) label=value;
      } catch { label=null; }
    }
    return authorized((db,now)=>{
      const changed=db.prepare(`UPDATE workflow_batch_items SET state=?,label=?,expires=NULL,runMs=runMs+max(0,?-startedAt)
        WHERE batchId=? AND id=? AND epoch=? AND state='running' AND expires>?`)
        .run(label?"done":"failed",label,now,id,row.id,row.epoch,now);
      if(changed.changes) finish(db,id);
      return !!changed.changes;
    });
  }
  async function lane() {
    const local=localLane();
    try {
      while(await child(execute??local.run)) continue;
    } finally {
      await local.close();
    }
  }
  for(let i=0;i<lanes;i++) void slots.run(lane).catch(()=>{
    console.warn("Batch interrupted. Expired leases will be marked failed.");
  });
}

export function batch(store:WorkflowStore,resolve:Resolve,action:BatchAction,input:Input={},execute?:Runner):BatchView {
  const access=resolve();
  if(!access) throw new WorkflowError(404,"Batch unavailable");
  const {scope,origin,botId}=access;
  const existing=store.find(scope,origin);
  if(existing?.botId && existing.botId!==botId) stale();
  if(existing && scope.audience.kind!=="room" && existing.owner!==scope.actor) stale();
  if(action==="batch") return store.transaction((db,now)=>{
    recover(db,access,now);
    return view(store,access,existing);
  });
  if(!access.canEdit) forbidden();
  const {requestId,fingerprint,batchId,slots:lanes=1,items}=input;
  if(!requestId || !fingerprint || (action==="start-batch"?!items:!batchId)) invalid();
  if(!existing && action!=="start-batch") stale();
  const options={owner:scope.actor,botId:origin.kind==="routine"?botId:undefined};
  const mutation={requestId,expectedRevision:existing?.revision??1,input};
  let launch=()=>{};
  const {binding,receipt}=store.boundCommand(scope,origin,options,action,mutation,(db,now,current)=>{
    if(existing && existing.id!==current.id) stale();
    recover(db,access,now);
    const before=view(store,access,current);
    if(before.fingerprint!==fingerprint || (batchId && before.batch?.id!==batchId)) stale();
    if(action==="stop-batch" && batchId) {
      if(!before.canStop) stale();
      halt(db,batchId,now,"stopped");
      return batchId;
    }
    if(!before.canStart || db.prepare("SELECT 1 FROM workflow_batches WHERE tenant=? AND botId=? AND state='running'")
        .get(scope.tenant,botId)) stale();
    if(action==="retry-failed" && batchId) {
      if(!before.canRetry) stale();
      const parent=db.prepare(`UPDATE workflow_batches SET state='running',expires=?,epoch=epoch+1
        WHERE id=? RETURNING epoch,slots`).get(now+leaseMs,batchId)!;
      db.prepare(`UPDATE workflow_batch_items SET state='queued',epoch=epoch+1,queuedAt=?,startedAt=NULL
        WHERE batchId=? AND state='failed'`).run(now,batchId);
      launch=()=>dispatch(store,resolve,access,current,batchId,Number(parent.epoch),Number(parent.slots),execute);
      return batchId;
    }
    if(!items || (lanes===2 && !before.parallel)) stale();
    const {rows,pinned,bytes}=planBatch(access,current,items,budget);
    const id=randomUUID();
    db.prepare(`INSERT INTO workflow_batches(id,tenant,actor,botId,workflowId,revision,source,deliveryKey,createdAt,
      slots,reservedUsd,reservedBytes,reservedCount,expires,state) VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?,?,'running')`)
      .run(id,scope.tenant,scope.actor,botId,current.id,current.revision,pinned,access.deliveryKey??null,
        now,lanes,bytes,rows.length,now+leaseMs);
    const insert=db.prepare(`INSERT INTO workflow_batch_items
      (id,batchId,position,resource,fingerprint,name,kind,state,queuedAt) VALUES(?,?,?,?,?,?,?,'queued',?)`);
    rows.forEach((row,index)=>insert.run(row.id,id,index,row.resource,row.fingerprint,row.key,row.kind,now));
    launch=()=>dispatch(store,resolve,access,current,id,1,lanes,execute);
    return id;
  });
  launch();
  return view(store,access,binding,receipt);
}
