import { randomUUID } from "node:crypto";
import type { CampaignConcept, CampaignReport, CampaignRequest } from "../../shared/workflows.ts";
import { hashText } from "../skill-ownership/sections.ts";
import type { WorkflowAccess } from "./access.ts";
import { checkLabel, cohortReport } from "./campaign-cohorts.ts";
import { safeExcerpt } from "./findings.ts";
import { canonical, requestUsed, WorkflowError, type WorkflowStore } from "./store.ts";

export interface CampaignAccess extends WorkflowAccess {
  source:string;
  reviewer:string;
  bots:readonly string[];
}

type Snapshot=Omit<CampaignReport,"canEdit"|"fingerprint">;

function stale():never {
  throw new WorkflowError(409,"Campaign or audience changed. Refresh and try again.");
}

function draft(problem:string,outcome:string,budget:number,currency:string):CampaignConcept[] {
  if (!safeExcerpt(problem,[]) || !safeExcerpt(outcome,[]))
    throw new WorkflowError(422,"Remove contact details, links and private identifiers from the brief.");
  const stop="Stop at "+currency+" "+budget+". After 30 days, retire the variant if no new customer is still paying.";
  return [
    {id:"demo",title:"Show the first win",conversion:outcome,stop,
      hypothesis:"A short walkthrough of “"+outcome+"” will make the first step clear for people facing “"+problem+"”."},
    {id:"checklist",title:"Offer a self-check",conversion:outcome,stop,
      hypothesis:"A checklist about “"+problem+"” will help people spot a missed step and try “"+outcome+"”."},
    {id:"proof",title:"Compare two ways to work",conversion:outcome,stop,
      hypothesis:"A side-by-side trial against the usual workaround for “"+problem+"” will reduce hesitation about “"+outcome+"”."},
  ];
}

function shortlist(concepts:CampaignConcept[], choices:NonNullable<CampaignRequest["assignments"]>) {
  const selected=new Map<string,string>();
  for (const {id,creative} of choices) {
    checkLabel(creative);
    if (!concepts.some(c=>c.id===id) || selected.has(id) || [...selected.values()].includes(creative))
      throw new WorkflowError(422,"Choose a distinct creative ID for each shortlisted concept.");
    selected.set(id,creative);
  }
  return concepts.map(({id,title,hypothesis,conversion,stop})=>{
    const creative=selected.get(id);
    return {id,title,hypothesis,conversion,stop,...(creative && {creative})};
  });
}

function change(before:Snapshot, request:CampaignRequest, now:number):Snapshot {
  const {problem,outcome,currency,budget,assignments,spendCsv,outcomesCsv,asOf}=request;
  if (problem && outcome && budget && currency)
    return {...before,problem,outcome,budget,currency,concepts:draft(problem,outcome,budget,currency)};
  if (assignments) return {...before,concepts:shortlist(before.concepts,assignments)};
  if (spendCsv && outcomesCsv && asOf) return {...before,...cohortReport(spendCsv,outcomesCsv,asOf,now)};
  throw new WorkflowError(422,"Invalid campaign request.");
}

function present(report:Snapshot, canEdit:boolean, fingerprint:string):CampaignReport {
  const warnings=[...report.warnings];
  const ambiguous=new Set<string>();
  if (report.asOf) for (const {title,creative} of report.concepts) {
    if (!creative) continue;
    const matches=report.rows.filter(row=>row.creative===creative);
    if (!matches.length) warnings.push(title+" has no spend record for its creative ID.");
    else if (new Set(matches.map(row=>row.campaign)).size>1) {
      ambiguous.add(creative);
      warnings.push(title+" matches multiple campaigns. Verify the creative ID before comparing.");
    }
  }
  const rows=report.rows.map(row=>({...row,cac:ambiguous.has(row.creative)?null:row.cac}));
  const lowest=Math.min(...rows.map(row=>row.cac??Infinity));
  for (const row of rows) {
    row.recommendation=ambiguous.has(row.creative) ? "Check which campaign used this creative before deciding." :
      report.warnings.length ? "Resolve the cohort warnings before deciding." :
      !row.spend ? "Check spend tracking before comparing costs." :
      !row.retained ? "Pause and check the path from signup to paid retention." :
      row.cac===lowest ? "Test again at a fixed budget. Verify the day-30 result in a new cohort." :
      "Hold this creative. Test the lower retained cost first.";
  }
  return {...report,rows,warnings,canEdit,fingerprint};
}

export function campaignReport(store:WorkflowStore, access:CampaignAccess, request:CampaignRequest):CampaignReport {
  const {scope,source,canEdit,reviewer,bots}=access;
  const {actor,tenant,audience}=scope;
  const {requestId,target}=request;
  if ("botId" in target ? audience.kind!=="private" || actor!==audience.personKey :
      audience.kind!=="room" || target.groupId!==audience.groupId) throw new WorkflowError(404,"Campaign unavailable.");
  if (requestId && !canEdit) throw new WorkflowError(403,"Only a reviewer can change this campaign.");
  const key=[tenant,canonical(audience),canonical(target)] as const;
  const fingerprint=(version:unknown)=>hashText(canonical([scope,source,target,version]));

  return store.transaction((db,now)=>{
    const saved=db.prepare("SELECT * FROM workflow_campaigns WHERE tenant=? AND audience=? AND target=?").get(...key);
    const current=saved?.source===source?saved:undefined;
    const before:Snapshot=current ? JSON.parse(String(current.report)) :
      {concepts:[],rows:[],warnings:[],coverage:null,unmatched:0,multiTouch:0,immature:0};
    const token=fingerprint(current?.version);
    if (!requestId) return present(before,canEdit,token);
    const command=[tenant,actor,requestId] as const;
    const digest=hashText(canonical(request));
    const prior=db.prepare("SELECT * FROM workflow_campaign_requests WHERE tenant=? AND actor=? AND requestId=?").get(...command);
    if (prior) {
      if (!current || prior.digest!==digest || prior.campaignId!==current.id || prior.version!==current.version) stale();
      return present(before,canEdit,token);
    }
    if (request.fingerprint!==token || requestUsed(db,...command)) stale();
    const next=change(before,request,now);
    const version=randomUUID();
    const id=saved?String(saved.id):randomUUID();
    db.prepare(`INSERT INTO workflow_campaigns(id,tenant,audience,target,source,reviewer,bots,version,report)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,audience,target) DO UPDATE SET source=excluded.source,
      reviewer=excluded.reviewer,bots=excluded.bots,version=excluded.version,report=excluded.report`)
      .run(id,...key,source,reviewer,canonical(bots),version,JSON.stringify(next));
    db.prepare(`INSERT INTO workflow_campaign_requests(tenant,actor,requestId,digest,campaignId,version,createdAt)
      VALUES(?,?,?,?,?,?,?)`).run(...command,digest,id,version,now);
    return present(next,canEdit,fingerprint(version));
  });
}
