import type { CaseLabel, ModelScore, RuleDraft } from "../../shared/workflows.ts";
import { labels, type ComparisonModel } from "./compare.ts";
import type { TextGenerationUsage } from "../contracts.ts";
import { listPriceFor } from "../model-prices.ts";
import { rejectCredentials } from "./lessons.ts";
import { WorkflowError } from "./store.ts";

export const rubric: RuleDraft = {
  when:"Reviewing hiring leads for direct employers",
  doThis:"Keep employers hiring for themselves. Downrank agencies recruiting on behalf of clients.",
  except:"Exclude listed accounts first. Ask if the employer is uncertain.",
  reason:"This shortlist is for direct employers.",
};

const sample: [string, CaseLabel, string][] = [
  ["Hospital nurses","keep","A hospital seeks staff nurses for its own wards."],
  ["Factory search","downrank","An agency seeks machine operators for a client in manufacturing."],
  ["University","exclude","Excluded account: A university is recruiting its next librarian."],
  ["Consulting project","ask","Consultants seek engineers for a project. Their employer is unclear."],
  ["In-house recruiting","keep","A retailer is recruiting its own recruiting manager."],
  ["Design agency","keep","A design agency needs its own full-time office manager."],
  ["Search firm","downrank","Executive search is hiring a CFO for a client in banking."],
  ["Staffing office","exclude","Excluded account: A staffing office wants an internal accountant."],
  ["Remote sales","ask","A broker advertises remote sales jobs. Who signs the contracts is unclear."],
  ["School","keep","A school seeks its own teaching assistants."],
  ["Startup","exclude","Excluded account: A new startup seeks two founding engineers."],
  ["Internal team","keep","A software company seeks recruiters to staff its internal product team."],
  ["Contractors","ask","Construction jobs are listed anonymously. The employer is unclear."],
  ["Warehouse","downrank","A staffing firm advertises warehouse openings for a client near the port."],
  ["Pharmacy","keep","A pharmacy chain seeks pharmacists for its own stores."],
  ["Technology search","downrank","A headhunter seeks developers for a client building robotics software."],
  ["Lab","keep","A research lab needs a technician to join its team."],
  ["Listed agency","exclude","Excluded account: Recruiters seek a chef for a client opening a restaurant."],
  ["Accounting roles","ask","An adviser advertises accounting roles. The hiring entity is unclear."],
  ["Internal legal","keep","A recruitment firm needs its own general counsel."],
];
export const holdout=sample.map(([id,expected,input])=>({id:id.toLowerCase().replaceAll(" ","-"),expected,input}));
const size=5;

export function estimatedTestCost(model:string) {
  const price=listPriceFor(model);
  return price ? (holdout.length/size)*(450*price.inputPerMillion+40*price.outputPerMillion)/1e6 : null;
}

export function safeIdentity(value:string) {
  if (!value || value.length>500 || /[\s?#=]/.test(value)) return false;
  try { return rejectCredentials(value)===value; } catch { return false; }
}

export type Candidate = {
  providerVersion?:string;
  sampleOnly?:boolean;
  choice:ModelScore["choice"];
  metered:boolean;
  writer:ComparisonModel;
  usage:TextGenerationUsage[];
  version:string;
};

function trial(candidate:Candidate) {
  const {choice,writer,usage,metered}=candidate;
  const cases:ModelScore["cases"]=[];
  let failures=0,retries=0,tokens:number|null=0,costUsd:number|null=metered?0:null,verified=true;
  const times:number[]=[];
  const actual=new Set<string>();
  async function batch(start:number,verify:()=>void,deadline:number) {
    const tests=holdout.slice(start,start+size);
    const began=performance.now();
    let graded:(CaseLabel|null)[]=[];
    for(let attempt=0;attempt<2;attempt++) {
      verify();
      const remaining=deadline-performance.now();
      if(remaining<=0) throw new WorkflowError(503,"Comparison timed out.");
      if(attempt) retries++;
      const prior=usage.length;
      graded=await labels(writer,tests,rubric,verify,remaining);
      verify();
      const rows=usage.slice(prior);
      if(rows.length!==1) {
        verified=false;
        costUsd=tokens=null;
      }
      for(const row of rows) {
        if(row.modelUnconfirmed || !row.model || row.model!==choice.model) verified=false;
        if(!row.modelUnconfirmed && safeIdentity(row.model)) actual.add(row.model);
        const {input,output}=row;
        tokens=tokens!==null && input!=null && output!=null && Number.isSafeInteger(input) && Number.isSafeInteger(output) &&
          input>=0 && output>=0 ? tokens+input+output : null;
        costUsd=costUsd!==null && row.costUsd!=null && Number.isFinite(row.costUsd) && row.costUsd>=0
          ? costUsd+row.costUsd : null;
      }
      if(graded.length===tests.length && graded.every(Boolean)) break;
      failures++;
      if(!verified) break;
    }
    times.push(performance.now()-began);
    tests.forEach(({id,expected},i)=>cases.push({id,expected,actual:graded[i]??"unknown",passed:graded[i]===expected}));
  }
  function score():ModelScore {
    for(const {id,expected} of holdout.slice(cases.length)) cases.push({id,expected,actual:"unknown",passed:false});
    times.sort((a,b)=>a-b);
    const accepted=cases.filter(c=>c.passed).length;
    const middle=Math.floor(times.length/2);
    const median=times.length ? (times[middle]+times[Math.floor((times.length-1)/2)])/2 : 0;
    return {choice,version:candidate.providerVersion,...(!verified && {actualModel:[...actual].join(", ")||"unknown"}),
      accepted,total:cases.length,retries,failures,tokens,costUsd,cases,
      perAcceptedUsd:accepted && costUsd!==null ? costUsd/accepted : null,
      medianMs:Math.round(median),p90Ms:Math.round(times[Math.ceil(times.length*0.9)-1]??0)};
  }
  return {batch,score,verified:()=>verified};
}

export async function measurePair(current:Candidate,alternative:Candidate,verify:()=>void) {
  const deadline=performance.now()+90_000;
  const a=trial(current), b=trial(alternative);
  for(let start=0;start<holdout.length;start+=size) {
    for(const item of (start/size)%2 ? [b,a] : [a,b]) {
      if(a.verified() && b.verified()) await item.batch(start,verify,deadline);
    }
  }
  const baseline=a.score(), test=b.score();
  const results=[baseline,test];
  const complete=results.every(s=>s.total>=20 && s.cases.every(c=>c.actual!=="unknown"));
  const safe=test.accepted>=baseline.accepted && test.cases.every(c=>
    c.passed || (c.expected!=="exclude" && c.expected!=="keep" && c.actual!=="keep"));
  const priced=baseline.perAcceptedUsd!==null && test.perAcceptedUsd!==null;
  const better=priced && (test.perAcceptedUsd!<baseline.perAcceptedUsd! ||
    (test.medianMs<baseline.medianMs && test.p90Ms<baseline.p90Ms && test.perAcceptedUsd!<=baseline.perAcceptedUsd!));
  const reason=!a.verified() || !b.verified() ? "The responding model could not be verified." :
    !complete ? "Some labels were missing or invalid." : !safe ? "Lead quality or exclusions would suffer." :
    !priced ? "Comparable metered costs are unavailable." :
    !better ? "No measured improvement at matched quality." : "Quality held on the labeled examples.";
  if(current.sampleOnly || alternative.sampleOnly) {
    return {results,recommend:false,reason:reason+" Codex reports requested models only. Model switching is disabled."};
  }
  return {results,reason,recommend:a.verified() && b.verified() && complete && safe && better};
}
