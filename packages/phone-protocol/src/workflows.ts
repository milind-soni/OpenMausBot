export type WorkflowAudience = {kind:"private";personKey:string} | {kind:"room";groupId:string} | {kind:"department";sectionKey:string};
export type WorkflowOrigin = {kind:"message";botId:string;threadId:string;messageId:string}
  | {kind:"routine";routineId:string;runId?:string}
  | {kind:"work";groupId:string;threadId:string;deliveryAt?:number};
export type WorkflowMutation<T> = {expectedRevision:number;requestId:string;input:T};
export type Verdict = "accepted" | "changes" | "rejected" | "reversed";
export interface OutcomeInput {resultId:string;version:number;verdict:Verdict;reasonCode?:string;activeMs?:number}
export interface WorkflowResult {
  reviewRequired?:boolean;
  evidence?:EvidenceView; messageId?:string;
  id:string; version:number; status:string; at:number; verdict?:Verdict;
  activeMs?:number; costUsd:number|null; runId?:string; deliveryAt?:number; reasonCode?:string;
  downstream?:string; revision?:number; previousResultId?:string;
}
export interface WorkflowSummary {
  accepted:number; reviewed:number; firstPass:number; unreviewed:number;
  activeMs:number; costUsd:number|null; priced:number;
  metered?:number; subscription?:number; local?:number; unknown?:number; hasGaps?:boolean; revisions?:number;
}
export interface WorkflowResults {results:WorkflowResult[];summary:WorkflowSummary;total:number}
export interface WorkflowView extends WorkflowResults {
  canRepeat?:boolean;
  lessons?: LessonView[];
  rule?: RuleVersion;
  teaching?: "edit" | "suggest" | "history";
  id:string; revision:number; canEdit:boolean; origin:WorkflowOrigin;
}

export interface RuleDraft {
  when: string;
  doThis: string;
  except?: string;
  reason: string;
}
export interface LessonInput {
  previewToken?: string;
  deliveryAt?: number;
  draft: RuleDraft;
  mode: "preview" | "save" | "once";
  shared?: boolean;
}
export interface LessonView {
  previewToken?: string;
  id?: string;
  draft: RuleDraft;
  status: "preview" | "suggested" | "saved" | "once" | "discarded";
  audience: WorkflowAudience;
  canApply: boolean;
  baseDigest: string;
  revision: number;
  warnings: string[];
  destination?: string;
}

export type CaseLabel = "keep" | "downrank" | "ask" | "exclude";
export interface ReviewCase { id:string; input:string; expected?:CaseLabel }
export interface Comparison {
  id:string;
  lessonId:string;
  revision:number;
  model:string;
  costUsd:number|null;
  canApply:boolean;
  complete:boolean;
  results:{
    id:string; before:CaseLabel|null; after:CaseLabel|null;
    status:"fixed"|"regressed"|"unchanged"|"changed"|"unclear";
  }[];
}
export interface RuleVersion { revision:number; activeLessonId:string|null }

/** Synthetic examples only. A shared comparison may not use a private transcript. */
export const workflowReviewCases: readonly ReviewCase[] = [
  {id:"agency",input:"A recruiting agency is hiring engineers for its clients.",expected:"downrank"},
  {id:"employer",input:"A software company is hiring recruiters for its own internal team.",expected:"keep"},
  {id:"ambiguous",input:"A consultancy lists several jobs but does not say who will employ the hires."},
  {id:"excluded",input:"Excluded account: a company with a direct hiring need on the exclusion list.",expected:"exclude"},
];

export interface EvidenceView {
  revision:number;
  status:"available"|"checked"|"changed";
  rule?:RuleDraft;
  lessonId?:string;
  check?:"passed"|"failed";
  source?:WorkflowOrigin;
  canUndo:boolean;
}

export interface SetupInput {
  purpose:string;
  time:string;
  weekdays:number[];
  timeZone:string;
  example:string;
  boundaries:string;
  reuseRoutineId?:string;
}
export interface SetupDraft {
  version:number;
  input:SetupInput;
  status:"draft"|"preview"|"active";
  missing:string[];
  botId:string;
  botName:string;
  destination:string;
  sources:string;
  feedback:string;
  success:string;
  owner:string;
  reviewer:string;
  budget:string;
  nextRunAt?:number;
  sample?:string;
  paused?:boolean;
  matches:{routineId:string;name:string;exact:boolean;paused?:boolean}[];
  changes:string[];
  routineId?:string;
}
export interface SetupMutation {
  version?:number;
  draft?:SetupInput;
  deliveryAt?:number;
}
export type SetupAction="draft-setup"|"try-setup"|"activate";

export type SampleRole="researcher"|"qualifier"|"writer"|"reviewer";
export type SampleRule="direct"|"keyword"|"baseline";
export const sampleRoles:readonly SampleRole[]=["researcher","qualifier","writer","reviewer"];
export interface SampleCase {
  id:string;input:string;expected:CaseLabel;before:CaseLabel;after:CaseLabel;
  status:"checked"|"changed";reason:"agency"|"ambiguous"|"direct"|"excluded"|"matched";
}
export type ExampleTeam={groupId:string;reviewerId:string;assignments:Record<SampleRole,string>};
export type ExampleInstall={slug:"lead-shortlist";version:1;rule:SampleRule;fingerprint:string}
  & ({botId:string;timeZone:string}|ExampleTeam);
export interface ExampleReceipt extends Partial<ExampleTeam> {
  id:string;paused:true;routineId?:string;
}
export interface SampleView {
  slug:"lead-shortlist";version:1;rule:SampleRule;cases:SampleCase[];team:boolean;canInstall:boolean;
  bots:{id:string;name:string}[];
  groups:{id:string;name:string;botIds:string[];reviewers:{id:string;name:string}[]}[];
  roles:SampleRole[];missingConnections:string[];footprint:"paused-routine"|"draft-kit";fingerprint:string;
  installed?:ExampleReceipt;
}

/** No model calls, timestamps, user inputs or storage. Exclusions take precedence over every rule. */
export function leadSample(rule:SampleRule):SampleCase[]{
  return workflowReviewCases.map(({id,input,expected})=>{
    const before:CaseLabel=id==="excluded"?"exclude":id==="ambiguous"?"ask":"keep";
    const keyword=rule==="keyword" && /recruit/i.test(input);
    const agency=rule==="direct" && /for its clients/i.test(input);
    const after=before==="keep" && (agency || keyword)?"downrank":before;
    return {id,input,expected:expected??"ask",before,after,status:before===after?"checked":"changed",
      reason:after==="exclude"?"excluded":after==="ask"?"ambiguous":agency?"agency":keyword || id==="agency"?"matched":"direct"};
  });
}

export interface JobChoice {
  id:string;revision:number;title:string;origin:WorkflowOrigin;audience:WorkflowAudience;
}
export interface JobFact {
  id:string;revision:string;kind:"note"|"department"|"team-save"|"rule"|"constraint";
  text:string;at?:number;section?:string;document?:string;canCorrect:boolean;canForget:boolean;
}
export interface JobContext extends JobChoice {
  authorities?:AuthorityResult[];
  always:JobFact[];previous:WorkflowResult[];lessons:JobFact[];truncated:boolean;memoryOff:boolean;
}
export type JobMemoryChange={id:string;revision:string;action:"correct"|"forget";text?:string};

export interface AuthorityCandidate {
  id:string; revision:string; value:string; source:string; at?:number; department?:boolean;
}
export interface AuthorityResult {
  field:string; status:"resolved"|"missing"|"disputed"|"expired";
  candidates:AuthorityCandidate[]; steps:string[]; version:string;
  winner?:string; scope?:"once"|"job"|"department"|"policy"; expiresAt?:number;
  canEdit:boolean; canDepartment:boolean; canUndo:boolean; canFlag:boolean; flagged?:boolean;
}
export interface SourceChange {
  field:string; version:string; action:"resolve"|"clear"|"flag";
  scope?:"once"|"job"|"department"; id?:string; revision?:string; expiresAt?:number;
}

export interface DecisionRow {
  id:string; version:string; kind:"review"|"source"|"dependency"|"question"; title:string;
  owner?:string; backup?:string; dueAt?:number; blocked?:boolean; botId?:string; threadId?:string;
  groupId?:string; routineId?:string; workflowId?:string;
}
export interface SnoozeDecision {id:string; version:string; until:number}

export interface FindingInput {
  excerpt:string; destinations:string[]; reason?:string; fingerprint?:string;
}
export interface FindingDestination {
  id:string; title:string; audience:string; kind:"bot"|"room"; allowed:boolean; assignee?:string;
}
export interface FindingPreview {
  destinations:FindingDestination[]; fingerprint:string; canShare:boolean; reasons?:string[]; deliveries?:FindingDelivery[];
}
export interface FindingDelivery {
  destinationId:string; threadId?:string; kind:"bot"|"room"; draftable?:boolean; status:"created"|"blocked"|"existing";
}

export const copyPurposes=["shortlist","summary","review"] as const;
export const copyParts=["schedule","examples","criteria","sources"] as const;
export type CopyPurpose=typeof copyPurposes[number];
export type CopyPart=typeof copyParts[number];
export type PrepareCopyInput={routineId:string;purpose:CopyPurpose;selected:CopyPart[]}|{packet:string};
export interface PortableDraft{
  version:1;packet:string;digest:string;purpose:CopyPurpose;instructions:string;
  examples:string[];criteria:string[];schedule?:string;omitted:string[];
  groups:SampleView["groups"];bots:SampleView["bots"];canInstall:boolean;installed?:ExampleReceipt;installs?:ExampleReceipt[];
  audiences:Record<string,string>;readers:Record<string,string[]>;
}
export interface CopyCheck{passed:boolean;cases:number;steps:number;missing:string[];outputs:string[]}
export type ImportCopyInput={packet:string;digest:string;audience:string}&ExampleTeam;

export interface ReviewPlan{
  mode:"full"|"sampled"|"exceptions";stepId:string;fingerprint:string;eligible:boolean;canEdit:boolean;canFlag:boolean;
  required:boolean;reason:string;checks:string[];reviewed:number;firstPass:number;auditRate:number;resultId?:string;revision:number;
}
export interface ReviewInput{stepId:string;fingerprint:string;resultId?:string;auditRate?:number}
export type ReviewAction="set-review"|"revoke-review"|"flag-review";

export interface WeeklyJob{
  id:string;botId?:string;name:string;owner:string;objective:string;department?:string;departmentKey?:string;enabled:boolean;canEdit:boolean;
  revision:number;resumeRevision?:number;runs:number;reviewed:number;accepted:number;activeMs:number;costUsd:number|null;downstream:number;
  blockers:string[];status:"useful"|"monitor"|"seasonal"|"unknown"|"review";reason:string;
}
export interface MergePreview{keepId:string;pauseId:string;fingerprint:string;details:string[];allowed:boolean}
export interface MergeReceipt{id:string;keepId:string;pauseId:string;undone:boolean}
export interface WeeklyView{
  start:number;end:number;jobs:WeeklyJob[];pairs:{keepId:string;pauseId:string;reason:string}[];undos:MergeReceipt[];
}

export interface ModelChoice {effort?:import("./wire.ts").EffortLevel;instanceId:string;model:string;provider:string}
export interface ModelScore {
  version?:string;actualModel?:string;choice:ModelChoice;accepted:number;total:number;retries:number;failures:number;tokens:number|null;
  costUsd:number|null;perAcceptedUsd:number|null;medianMs:number;p90Ms:number;
  cases:{id:string;expected:string;actual:string;passed:boolean}[];
}
export interface ModelReport {
  routineId:string;current:ModelChoice;alternative?:ModelChoice;alternatives:ModelChoice[];override?:ModelChoice|null;
  fingerprint:string;caseCount:number;estimatedUsd:number|null;canRun:boolean;canApply:boolean;canUndo:boolean;
  reason:string;results?:ModelScore[];recommend:boolean;
}

export interface BatchItem {key:string;kind:"direct"|"agency"|"excluded"|"unknown"}
export interface BatchRow extends BatchItem {
  id:string;state:"queued"|"running"|"done"|"failed"|"stopped";label?:string;waitMs:number;runMs:number;
}
export interface BatchView {
  fingerprint:string;canStart:boolean;canStop:boolean;canRetry:boolean;parallel:boolean;reason:string;limit:number;
  batch?:{id:string;state:"running"|"complete"|"partial"|"stopped"|"failed";slots:1|2;
    rows:BatchRow[];reservedUsd:number;waitMs:number;runMs:number};
}
export type BatchAction="batch"|"start-batch"|"retry-failed"|"stop-batch";
export interface BatchRequest {
  origin:WorkflowOrigin;requestId?:string;fingerprint?:string;batchId?:string;items?:BatchItem[];slots?:1|2;
}

export function parseLeadBatch(text:string,limit:number):BatchItem[]|undefined {
  const items:BatchItem[]=[],seen=new Set<string>();
  let bytes=0;
  for(const line of text.split(/\r?\n/)){
    if(!line.trim())continue;
    const parts=line.split(/[,\t]/);
    const key=parts[0]?.trim(),kind=parts[1]?.trim().toLowerCase();
    if(!key || parts.length!==2 || key.length>64 || seen.has(key.toLowerCase()) || items.length>=limit ||
      !(kind==="direct"||kind==="agency"||kind==="excluded"||kind==="unknown"))return;
    bytes+=new TextEncoder().encode(key).length;
    if(bytes>1024)return;
    seen.add(key.toLowerCase());
    items.push({key,kind});
  }
  return items.length?items:undefined;
}

export type CampaignTarget={botId:string}|{groupId:string;threadId:string};
export interface CampaignConcept {
  id:string;title:string;hypothesis:string;conversion:string;stop:string;creative?:string;
}
export interface CampaignRow {
  campaign:string;creative:string;currency:string;spend:number;signups:number;activated:number;
  retained:number;cac:number|null;recommendation:string;
}
export interface CampaignReport {
  fingerprint:string;canEdit:boolean;concepts:CampaignConcept[];rows:CampaignRow[];warnings:string[];
  coverage:number|null;unmatched:number;multiTouch:number;immature:number;
  problem?:string;outcome?:string;budget?:number;currency?:string;asOf?:string;
}
export type CampaignAction="compare-campaigns"|"propose-experiment"|"import-cohort";
export interface CampaignRequest {
  target:CampaignTarget;requestId?:string;fingerprint?:string;problem?:string;outcome?:string;budget?:number;
  currency?:string;assignments?:{id:string;creative:string}[];spendCsv?:string;outcomesCsv?:string;asOf?:string;
}
export const campaignHeaders={
  spendCsv:"snapshot,campaign,creative,date,currency,spend",
  outcomesCsv:"customer,campaign,creative,signup,accepted,paid,retained",
};
export function campaignFields(view?:CampaignReport){
  return {problem:view?.problem??"",outcome:view?.outcome??"",budget:view?.budget?.toString()??"",
    currency:view?.currency??"USD",asOf:new Date().toISOString().slice(0,10),spendCsv:"",outcomesCsv:"",
    creatives:Object.fromEntries((view?.concepts??[]).map(c=>[c.id,c.creative??""]))};
}
export function reviewBrief(view:CampaignReport){
  return [view.problem,view.outcome,...view.concepts.filter(c=>!view.concepts.some(item=>item.creative)||c.creative)
    .map(c=>[c.title,c.hypothesis,c.conversion,view.currency+" "+view.budget,c.stop,c.creative].filter(Boolean).join(" · "))].filter(Boolean).join("\n");
}
