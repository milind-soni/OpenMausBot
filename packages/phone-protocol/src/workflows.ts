export type WorkflowAudience = {kind:"private";personKey:string} | {kind:"room";groupId:string} | {kind:"department";sectionKey:string};
export type WorkflowOrigin = {kind:"message";botId:string;threadId:string;messageId:string}
  | {kind:"routine";routineId:string;runId?:string}
  | {kind:"work";groupId:string;threadId:string;deliveryAt?:number};
export type WorkflowMutation<T> = {expectedRevision:number;requestId:string;input:T};
export type Verdict = "accepted" | "changes" | "rejected" | "reversed";
export interface OutcomeInput {resultId:string;version:number;verdict:Verdict;reasonCode?:string;activeMs?:number}
export interface WorkflowResult {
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
