import { isDeepStrictEqual } from "node:util";
import type { JobChoice, JobContext, JobFact, JobMemoryChange, WorkflowMutation } from "../../shared/workflows.ts";
import { foldForMatch } from "../memory-entries.ts";
import { MemoryStoreError } from "../memory-store.ts";
import { RECALL_MAX_CHARS } from "../recall.ts";
import { indexNotes, matchNotes, noteTerms, recallSlice } from "../recall-notes.ts";
import { TEAM_MEMORY_PROMPT_MAX_BYTES, TeamMemoryConflict } from "../team-memory.ts";
import { memoryDate } from "../workspace.ts";
import type { WorkflowAccess } from "./access.ts";
import { authorities } from "./authority.ts";
import { optionalFacts, stale, type Fact, type MemoryAccess } from "./context-facts.ts";
import { explainResult, requiredRules } from "./evidence.ts";
import { rejectCredentials } from "./lessons.ts";
import { readOutcomes, reconcile, type OutcomeSource } from "./outcomes.ts";
import { WorkflowError, type WorkflowBinding, type WorkflowStore } from "./store.ts";

type Access = WorkflowAccess & { memory: MemoryAccess; source: OutcomeSource };
type Resolution = { access: Access; binding: WorkflowBinding };

export function choice({scope,memory}: Access, {id,revision,origin}: WorkflowBinding): JobChoice {
  return {id,revision,origin,audience:scope.audience,title:memory.title};
}

function date(at?: number) {
  return at === undefined ? "" : new Date(at).toISOString().slice(0,10);
}

function rank(records: Fact[], query: string) {
  const today = memoryDate();
  const terms = noteTerms(query);
  const scores = new Map<string,number>();
  if (terms.length) {
    const index = indexNotes(records.map(({fact}) => ({
      name:fact.id,text:"- "+(date(fact.at) || today)+" · "+fact.text.replace(/\s+/g," "),
    })));
    for (const hit of matchNotes(index,terms,()=>"",today,records.length) ?? []) scores.set(hit.note.file,hit.score);
  }
  return records.filter(({fact}) => scores.has(fact.id) ||
    foldForMatch([fact.document,fact.text,date(fact.at)].join(" ")).includes(query))
    .sort((a,b)=>(scores.get(b.fact.id) ?? 0)-(scores.get(a.fact.id) ?? 0) || (b.fact.at ?? 0)-(a.fact.at ?? 0));
}

export function buildContext(store: WorkflowStore, {access,binding}: Resolution, query: string): JobContext {
  const {scope,source,memory,canEdit} = access;
  const {id} = binding;
  const search = foldForMatch(query);
  const visible = reconcile(store,scope,binding,source);
  const history = readOutcomes(store,scope,binding,[],0,50,{matches: row =>
    foldForMatch([row.id,row.runId,row.messageId,row.status,row.verdict,row.reasonCode,date(row.at)].join(" ")).includes(search),
  },visible);
  for (const result of history.results) {
    const evidence = explainResult(store,access,id,result.id,memory.botId,origin => origin.kind !== "work" ||
      (source.kind === "work" && source.item.handoff?.deliveries.some(entry=>entry.at === origin.deliveryAt) === true));
    if (evidence) result.evidence = evidence;
  }
  const view: JobContext = {...choice(access,binding),always:[],lessons:[],previous:history.results,
    memoryOff:!memory.enabled,truncated:history.total > history.results.length};
  const rule = store.rule(scope,id);
  if (rule.draft && rule.botId === memory.botId && rule.activeLessonId) {
    const revision = String(rule.revision);
    const locked = {revision,canCorrect:false,canForget:false};
    const constraints = canEdit && memory.skills ? requiredRules(rule,memory.skills) : [];
    for (const [i,entry] of constraints.entries()) {
      view.always.push({...locked,kind:"constraint",id:"constraint-"+i,text:entry.rule});
    }
    const text = [rule.draft.when,rule.draft.doThis,rule.draft.except,rule.draft.reason].filter(Boolean).join("\n");
    if (foldForMatch(text).includes(search)) view.lessons.push({...locked,id:rule.activeLessonId,kind:"rule",text});
  }
  let chars = RECALL_MAX_CHARS;
  let bytes = TEAM_MEMORY_PROMPT_MAX_BYTES;
  const seen = new Set<string>();
  const all = [...optionalFacts(memory,scope,canEdit,true)];
  const choices = authorities({...access,store},binding,all);
  if (choices.length) view.authorities=choices;
  const records = all.filter(row=>row.expiresAt===undefined || row.expiresAt>store.now());
  for (const {fact,always} of rank(records,search || foldForMatch(memory.title)).concat(search ? [] : records.filter(r=>r.always))) {
    const key = fact.id + "/" + fact.revision;
    if (seen.has(key)) continue;
    seen.add(key);
    let item: JobFact = fact;
    if (fact.kind === "note") {
      if (fact.text.length > chars) {
        view.truncated = true;
        if (!chars) continue;
        item = {...fact,text:recallSlice(fact.text,0,chars),canCorrect:false,canForget:false};
      }
      chars -= item.text.length;
    } else {
      const size = Buffer.byteLength([fact.document,fact.text].join("\n"));
      if (size > bytes) { view.truncated = true; continue; }
      bytes -= size;
    }
    (always ? view.always : view.lessons).push(item);
  }
  return view;
}

export async function changeMemory(store: WorkflowStore, resolve: () => Resolution,
  mutation: WorkflowMutation<JobMemoryChange>) {
  const first = resolve();
  const {input} = mutation;
  if (input.text) rejectCredentials(input.text);
  await first.access.memory.guard(() => {
    const {access,binding} = resolve();
    const {scope,canEdit,memory} = access;
    if (!isDeepStrictEqual(first.access.scope,scope) || first.access.memory.botId !== memory.botId ||
        binding.id !== first.binding.id || !canEdit || !memory.enabled) throw new WorkflowError(403,"Memory unavailable");
    const intent = [scope,binding.id,"change-memory",mutation] as const;
    const receipt = store.beginEffect(...intent);
    if (receipt.status === "complete") return;
    if (receipt.status === "pending") stale();
    const record = [...optionalFacts(memory,scope,canEdit)].find(row=>row.fact.id === input.id);
    if (!record || record.fact.revision !== input.revision) stale();
    if (!record.change || !(input.action === "correct" ? record.fact.canCorrect : record.fact.canForget)) {
      throw new WorkflowError(403,"Memory is read-only");
    }
    try {
      record.change(input.text);
    } catch (error) {
      if (error instanceof TeamMemoryConflict || error instanceof MemoryStoreError) stale();
      throw error;
    }
    store.completeEffect(...intent,input.id);
  });
  return {ok:true};
}
