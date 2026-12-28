import { z } from "zod";
import { EFFORT_LEVELS } from "../../shared/wire.ts";
import { campaignReport, type CampaignAccess } from "../workflows/campaigns.ts";
import { batch, type BatchAccess } from "../workflows/batches.ts";
import { evaluateModels, useModel, type ModelAccess } from "../workflows/models.ts";
import type { CampaignTarget, WorkflowOrigin, WorkflowView } from "../../shared/workflows.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { RoutineSchedule } from "../routines.ts";
import type { UsageRow } from "../usage-ledger.ts";
import type { WorkflowAccess } from "../workflows/access.ts";
import { decisionsFor, snoozeDecision, type DecisionAccess } from "../workflows/decisions.ts";
import { changeSource } from "../workflows/authority.ts";
import { buildContext, changeMemory, choice } from "../workflows/context.ts";
import type { MemoryAccess } from "../workflows/context-facts.ts";
import { applyLesson, compareRules, ruleVersion, undoLesson, type ComparisonModel } from "../workflows/compare.ts";
import { previewExample, installExample, type ExampleAccess } from "../workflows/examples.ts";
import { copyChoices, importCopy, prepareCopy, testCopy } from "../workflows/transfer.ts";
import { prepareFinding, shareFinding, type FindingAccess } from "../workflows/findings.ts";
import { explainResult } from "../workflows/evidence.ts";
import { discardLesson, listLessons, proposeLesson, type Teaching } from "../workflows/lessons.ts";
import { readOutcomes, reconcile, recordOutcome, type OutcomeSource } from "../workflows/outcomes.ts";
import { keepWeekly, merge, previewMerge, WEEK, weeklyReview, type PortfolioAccess } from "../workflows/portfolio.ts";
import { attachReview, changeReview, reviewFor, type ReviewSource } from "../workflows/review-policy.ts";
import { setupCommand, type SetupTarget } from "../workflows/setup.ts";
import { WorkflowError, type WorkflowStore, type WorkflowBinding, type WorkflowScope } from "../workflows/store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const key = z.string().min(1).max(256);
const snooze = z.strictObject({requestId:key,input:z.strictObject({id:key,version:key,until:z.number().int().positive().max(8.64e15)})});
const origin = z.discriminatedUnion("kind", [
  z.strictObject({kind:z.literal("routine"), routineId:key, runId:key.optional()}),
  z.strictObject({kind:z.literal("work"), groupId:key, threadId:key, deliveryAt:z.number().int().optional()}),
  z.strictObject({kind:z.literal("message"), botId:key, threadId:key, messageId:key}),
]);
const bind = z.strictObject({origin, requestId:key.optional()});
export const mutation = <T extends z.ZodType>(input:T) => z.strictObject({
  requestId:key, expectedRevision:z.number().int().positive(), input,
});
const example = z.strictObject({
  slug:z.literal("lead-shortlist"), version:z.literal(1), rule:z.enum(["direct","keyword","baseline"]),
});
const packageRef = example.extend({fingerprint:z.string().regex(/^[a-f0-9]{64}$/)});
const teamTarget = z.strictObject({groupId:key, reviewerId:key, assignments:z.strictObject({
  researcher:key, qualifier:key, writer:key, reviewer:key,
})});
const install = mutation(z.union([
  packageRef.extend({botId:key, timeZone:z.string().trim().min(1).max(128)}),
  packageRef.extend(teamTarget.shape),
]));
const packet = z.string().min(1).max(32768);
const previewCopy = z.union([copyChoices.extend({routineId:key}), z.strictObject({packet})]);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const campaignRead=z.strictObject({target:z.union([z.strictObject({botId:key}),z.strictObject({groupId:key,threadId:key})])});
const campaignCommand=campaignRead.extend({requestId:key,fingerprint});
const briefText=z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u);
const proposeExperiment=z.union([
  campaignCommand.extend({problem:briefText,outcome:briefText,budget:z.number().positive().max(1e9),currency:z.string().regex(/^[A-Z]{3}$/)}),
  campaignCommand.extend({assignments:z.array(z.strictObject({id:key,creative:z.string().trim().min(1).max(128)})).min(1).max(3)}),
]);
const csv=z.string().min(1).max(400000);
const importCohort=campaignCommand.extend({spendCsv:csv,outcomesCsv:csv,asOf:z.iso.date()});
const batchOrigin=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("routine"),routineId:key}),
  z.strictObject({kind:z.literal("work"),groupId:key,threadId:key}),
]);
const batchRead=z.strictObject({origin:batchOrigin});
const batchCommand=batchRead.extend({requestId:key,fingerprint});
const batchControl=batchCommand.extend({batchId:key});
const batchStart=batchCommand.extend({slots:z.union([z.literal(1),z.literal(2)]).optional(),
  items:z.array(z.strictObject({key:z.string().trim().min(1).max(64),kind:z.enum(["direct","agency","unknown","excluded"])})).min(1).max(20)});
const modelChoice=z.strictObject({instanceId:key,model:z.string().min(1).max(500),provider:key,effort:z.enum(EFFORT_LEVELS).optional()});
const previewModels=z.strictObject({routineId:key,alternative:modelChoice.optional()});
const compareModels=z.union([previewModels,previewModels.extend({alternative:modelChoice,fingerprint,requestId:key})]);
const changeModel=z.strictObject({routineId:key,fingerprint,requestId:key,undo:z.boolean()});
const pair=z.strictObject({keepId:key,pauseId:key});
const consolidate=z.union([pair.extend({requestId:key,fingerprint}),z.strictObject({requestId:key,undoId:key})]);
const keep=z.strictObject({id:key,expectedRevision:z.number().int().positive(),requestId:key});
const reviewFields = {stepId:key,fingerprint,resultId:key.optional()};
const setReview = mutation(z.strictObject({...reviewFields,auditRate:z.union([z.literal(0.2),z.literal(0.5)]).optional()}));
const revokeReview = mutation(z.strictObject(reviewFields));
const flagReview = mutation(z.strictObject({...reviewFields,resultId:key}));
const saveCopy = mutation(teamTarget.extend({packet,digest:fingerprint,audience:fingerprint}));
const checkCopy = z.strictObject({packet,id:key});
const findingInput = z.strictObject({
  excerpt:z.string().trim().max(1000),
  destinations:z.array(key).max(10).refine(ids=>new Set(ids).size===ids.length),
  reason:z.string().regex(/^[a-z0-9_-]{1,48}$/).optional(),
});
const previewFinding = mutation(findingInput);
const approvedFinding = mutation(findingInput.extend({
  fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  excerpt:findingInput.shape.excerpt.min(1),
  destinations:findingInput.shape.destinations.min(1),
}));
const outcome = mutation(z.strictObject({
  resultId:key, version:z.number().int().positive(), verdict:z.enum(["accepted","changes","rejected","reversed"]),
  reasonCode:z.string().regex(/^[a-z0-9_-]{1,48}$/).optional(), activeMs:z.number().int().min(0).max(86_400_000).optional(),
}));
const field = z.string().trim().min(1).max(2000);
const lesson = mutation(z.strictObject({
  draft: z.strictObject({ when: field, doThis: field, except: z.string().trim().max(2000).optional(), reason: field }),
  previewToken: key.optional(),
  mode: z.enum(["preview", "save", "once"]), shared: z.boolean().optional(), deliveryAt: z.number().int().positive().optional(),
}));
const change = mutation(z.discriminatedUnion("action",[
  z.strictObject({id:key,revision:key,action:z.literal("forget")}),
  z.strictObject({id:key,revision:key,action:z.literal("correct"),text:field.regex(/^[^\r\n]+$/)}),
]));
const fieldVersion={field:key,version:key};
const resolveSource=mutation(z.discriminatedUnion("action",[
  z.strictObject({...fieldVersion,action:z.literal("flag")}),
  z.strictObject({...fieldVersion,action:z.literal("resolve"),scope:z.enum(["once","job","department"]),
    id:key,revision:key,expiresAt:z.number().int().positive().max(8.64e15).optional()}),
]));
const clearSource=mutation(z.strictObject({...fieldVersion,action:z.literal("clear")}));
const discard = mutation(z.strictObject({ lessonId: key }));
const compare = mutation(z.strictObject({
  lessonId: key, cases: z.array(z.strictObject({
    id: key, input: field, expected: z.enum(["keep", "downrank", "ask", "exclude"]).optional(),
  })).min(1).max(20),
}));
const apply = mutation(z.strictObject({ lessonId: key, comparisonId: key }));
const setupText = z.string().trim().max(2000);
const setup = mutation(z.strictObject({
  version:z.number().int().positive().optional(),deliveryAt:z.number().int().positive().optional(),
  draft:z.strictObject({
    purpose:setupText, example:setupText, boundaries:setupText, reuseRoutineId:key.optional(),
    time:z.string().trim().max(5), timeZone:z.string().trim().max(128),
    weekdays:z.array(z.number().int().min(0).max(6)).max(7),
  }).optional(),
}));
type Resolved = WorkflowAccess & {review?:(binding:WorkflowBinding)=>ReviewSource;copySchedule?:()=>RoutineSchedule["type"];memory?:MemoryAccess;setup?:SetupTarget;source:OutcomeSource; evidenceAllowed?:boolean; teaching?:Teaching; botId?:string; seesUsage?:(row:UsageRow)=>boolean};
export interface WorkflowDeps {
  resolve(auth:RequestAuth, origin:WorkflowOrigin):Resolved|undefined;
  store(): WorkflowStore;
  finding?(auth:RequestAuth,access:WorkflowAccess,binding:WorkflowBinding): FindingAccess | undefined;
  portfolio?(auth:RequestAuth,usage:readonly UsageRow[]):PortfolioAccess|undefined;
  decisions?(auth:RequestAuth,now:number): DecisionAccess | undefined;
  examples?(auth:RequestAuth): ExampleAccess | undefined;
  existing?(): WorkflowStore | undefined;
  campaigns?(auth:RequestAuth,target:CampaignTarget):CampaignAccess|undefined;
  batches?(auth:RequestAuth,origin:WorkflowOrigin):BatchAccess|undefined;
  models?(auth:RequestAuth,id:string):ModelAccess|undefined;
  compareModel?(botId:string): ComparisonModel | undefined;
  recover?(auth:RequestAuth,scope:WorkflowScope,binding:WorkflowBinding,current?:ReadonlySet<string>):void;
  tenant:string;
  usage():Promise<readonly UsageRow[]>;
}
function missing():never { throw new WorkflowError(404, "Workflow unavailable"); }

export function createWorkflowRoutes(deps:WorkflowDeps):RouteHandler {
  return async ({req,res,path,url,method,auth,readBody,json}) => {
    const match = /^\/api\/workflows(?:\/([\w-]+)(?:\/(review-policy|set-review|revoke-review|flag-review|prepare-finding|share-finding|context|change-memory|resolve-source|clear-source|results|outcomes|lessons|discard-lesson|compare|apply-lesson|undo-lesson|draft-setup|try-setup|activate))?)?$/.exec(path);
    if (!match) return PASS;
    const [,id,action] = match;
    const post = method === "POST";
    const campaignAction=!action && (id==="compare-campaigns" || id==="import-cohort" || id==="propose-experiment");
    const batchAction=!action && (id==="batch" || id==="start-batch" || id==="retry-failed" || id==="stop-batch");
    const modelAction=!action && (id==="compare-models" || id==="use-model");
    if((campaignAction || modelAction || batchAction) && !post) return PASS;
    const portfolio=!action && (id==="weekly" || id==="keep-weekly" || id==="preview-merge" || id==="merge");
    if (portfolio && (id==="weekly" ? method!=="GET" : !post)) return PASS;
    const decision=!action && (id==="decisions" || id==="snooze-decision");
    if (decision && (id==="decisions" ? method!=="GET" : !post)) return PASS;
    const copying = !action && (id === "prepare-copy" || id === "import-copy" || id === "test-copy");
    const sample = !action && (id === "try-example" || id === "install-example");
    const teaching = action === "lessons" || action === "discard-lesson" ||
      action === "compare" || action === "apply-lesson" || action === "undo-lesson";
    const settingUp = action === "draft-setup" || action === "try-setup" || action === "activate";
    const finding = action === "prepare-finding" || action === "share-finding";
    const choosing = action === "resolve-source" || action === "clear-source";
    const reviewAction = action==="set-review" || action==="revoke-review" || action==="flag-review";
    const reviewing = reviewAction || action==="review-policy";
    if (post ? (id && !campaignAction && !batchAction && !modelAction && !portfolio && !reviewAction && !finding && !choosing && action !== "change-memory" && action !== "outcomes" && !teaching && !settingUp && !sample && !copying && !decision) : copying || sample || method !== "GET" || (action && action !== "review-policy" && action !== "results" && action !== "context")) return PASS;
    // The host checks conversation visibility while reading the body and owns that rejection.
    const raw = post ? await readBody(req) : undefined;
    try {
      if(campaignAction) {
        if(url.search) throw new WorkflowError(422,"Invalid campaign request");
        const input=(id==="compare-campaigns"?campaignRead:id==="import-cohort"?importCohort:proposeExperiment).parse(raw);
        const access=deps.campaigns?.(auth,input.target) ?? missing();
        return json(res,200,campaignReport(deps.store(),access,input));
      }
      if(batchAction) {
        if(url.search) throw new WorkflowError(422,"Invalid batch request");
        const {origin,...input}=(id==="batch"?batchRead:id==="start-batch"?batchStart:batchControl).parse(raw);
        return json(res,200,batch(deps.store(),()=>deps.batches?.(auth,origin),id,input));
      }
      if(modelAction) {
        if(url.search) throw new WorkflowError(422,"Invalid model request");
        const input=id==="use-model"?changeModel.parse(raw):compareModels.parse(raw);
        const resolve=()=>deps.models?.(auth,input.routineId)??missing();
        const result="undo" in input ? useModel(deps.store(),resolve,input) : await evaluateModels(deps.store(),resolve,input);
        return json(res,200,result);
      }
      if (portfolio) {
        if (url.search) throw new WorkflowError(422,"Invalid weekly filter");
        const spend=auth.scopes.includes("admin") && !(auth.kind==="loopback" && auth.companionDevice);
        const rows=spend && id!=="keep-weekly" && deps.existing?.() ? await deps.usage() : [];
        const access=deps.portfolio?.(auth,rows) ?? missing();
        if (id==="weekly") return json(res,200,weeklyReview(access,access.store.now()-WEEK));
        if (id==="keep-weekly") return json(res,200,keepWeekly(access,keep.parse(raw)));
        if (id==="preview-merge") return json(res,200,previewMerge(access,pair.parse(raw)));
        return json(res,200,merge(access,consolidate.parse(raw)));
      }
      if (decision) {
        const now=Date.now();
        const command=post ? snooze.parse(raw) : undefined;
        const thread=key.optional().parse(url.searchParams.get("threadId") ?? undefined);
        if ([...url.searchParams.keys()].some(name=>post || name!=="threadId") || url.searchParams.getAll("threadId").length>1)
          throw new WorkflowError(422,"Invalid decision filter");
        const access=deps.decisions?.(auth,now) ?? missing();
        if (!command) return json(res,200,{decisions:decisionsFor(access,now,thread)});
        return json(res,200,snoozeDecision(deps.store(),access,command.requestId,command.input));
      }
      if (copying) {
        if (auth.kind === "session" && (auth.session.installation || auth.installation)) missing();
        const access = deps.examples?.(auth) ?? missing();
        if (id === "test-copy") return json(res,200,testCopy(deps.existing?.(),access,checkCopy.parse(raw)));
        if (id === "import-copy") return json(res,200,importCopy(deps.store(),access,saveCopy.parse(raw)));
        const input = previewCopy.parse(raw);
        let scheduleType: RoutineSchedule["type"] | undefined;
        if ("routineId" in input) {
          const source = deps.resolve(auth,{kind:"routine",routineId:input.routineId}) ?? missing();
          if (!source.canEdit || !source.copySchedule) throw new WorkflowError(403,"Copy unavailable");
          scheduleType = source.copySchedule();
        }
        return json(res,200,prepareCopy(access,input,deps.existing?.(),scheduleType));
      }
      if (sample) {
        const access = deps.examples?.(auth) ?? missing();
        if (id === "try-example") {
          const {slug,version,rule} = example.parse(raw);
          return json(res,200,previewExample(access,slug,version,rule,deps.existing?.()));
        }
        return json(res,200,installExample(deps.store(),access,install.parse(raw)));
      }
      const request = !id && post ? bind.parse(raw) : undefined;
      const offset = z.coerce.number().int().nonnegative().max(100000).parse(url.searchParams.get("offset") ?? 0);
      const limit = z.coerce.number().int().min(1).max(50).parse(url.searchParams.get("limit") ?? 50);
      const message = key.optional().parse(url.searchParams.get("messageId") ?? undefined);
      if (!id && !post) {
        const routine = url.searchParams.get("routineId"), thread = url.searchParams.get("threadId");
        const bot = key.optional().parse(url.searchParams.get("botId") ?? undefined);
        const section = z.string().trim().max(60).optional().parse(url.searchParams.get("section") ?? undefined);
        const group = key.optional().parse(url.searchParams.get("groupId") ?? undefined);
        if (bot || section !== undefined || group) {
          if ([bot,section,group].filter(value=>value !== undefined).length !== 1 || routine || thread || message) {
            throw new WorkflowError(422,"Choose one source");
          }
          const store = deps.store();
          const refs = store.db.prepare(`SELECT id FROM workflows WHERE tenant=? AND
            ((? IS NOT NULL AND (botId=? OR json_extract(origin,'$.kind')='work')) OR
            (? IS NULL AND json_extract(audience,'$.kind')='room' AND (? IS NULL OR json_extract(audience,'$.groupId')=?)))
            ORDER BY createdAt DESC,id`).iterate(deps.tenant,bot ?? null,bot ?? null,bot ?? null,group ?? null,group ?? null);
          const workflows = [];
          let skipped = 0;
          for (const row of refs) {
            const ref = String(row.id);
            const source = store.lookupOrigin(deps.tenant,ref);
            const access = source && deps.resolve(auth,source);
            const binding = access && store.get(access.scope,ref);
            const memory = binding && access?.memory;
            if (!memory || !access || !binding || (binding.botId && binding.botId !== memory.botId) ||
                (bot && bot !== memory.botId) || (section !== undefined && memory.section !== section)) continue;
            if (skipped++ >= offset) workflows.push(choice({...access,memory},binding));
            if (workflows.length === limit) break;
          }
          return json(res,200,{workflows});
        }
        if (!!routine === !!thread || (message && !thread)) throw new WorkflowError(422,"Choose one source");
        const field = routine ? "routineId" : "threadId";
        const store = deps.store();
        const refs = store.db.prepare("SELECT id FROM workflows WHERE tenant=? AND json_extract(origin,?)=? ORDER BY createdAt DESC")
          .iterate(deps.tenant, "$."+field, key.parse(routine || thread));
        const workflows = [];
        let skipped = 0;
        for (const row of refs) {
          const ref = String(row.id);
          const source = store.lookupOrigin(deps.tenant,ref);
          const access = source && deps.resolve(auth,source);
          if (!access) continue;
          const found = store.get(access.scope,ref);
          if (message) {
            if (!found || access.evidenceAllowed === false || access.source.kind !== "message") continue;
            const reply = access.source.replies?.find(line => line.messageId === message);
            if (!reply || !store.db.prepare(`SELECT 1 FROM workflow_uses u JOIN workflow_rules r USING(workflowId,revision,lessonId)
              LEFT JOIN workflow_results result ON result.id=u.resultId AND result.workflowId=u.workflowId
              WHERE u.workflowId=? AND u.attempt=? AND u.threadId=? AND (u.resultId IS NULL OR result.messageId=?)`)
              .get(ref, reply.requestMessageId, thread, message)) continue;
          }
          if (found && skipped++ >= offset) workflows.push({id:ref,revision:found.revision,origin:source,canEdit:access.canEdit});
          if (workflows.length === limit) break;
        }
        return json(res,200,{workflows});
      }
      const source = request?.origin ?? deps.store().lookupOrigin(deps.tenant,id!) ?? missing();
      const runId = request?.origin.kind === "routine" ? request.origin.runId :
        action === "results" ? key.optional().parse(url.searchParams.get("runId") ?? undefined) : undefined;
      const resultId = action === "results" || action === "review-policy" ? key.optional().parse(url.searchParams.get("resultId") ?? undefined) : undefined;
      if (action === "context" || action === "change-memory" || choosing) {
        const store = deps.store();
        const resolve = () => {
          const access = deps.resolve(auth,source) ?? missing();
          const binding = store.get(access.scope,id!) ?? missing();
          const memory = access.memory ?? missing();
          if (binding.botId && binding.botId !== memory.botId) missing();
          return {access:{...access,memory},binding};
        };
        if (choosing) return json(res,200,await changeSource(store,resolve,
          action==="clear-source" ? clearSource.parse(raw) : resolveSource.parse(raw)));
        if (post) return json(res,200,await changeMemory(store,resolve,change.parse(raw)));
        return json(res,200,buildContext(store,resolve(),z.string().trim().max(256).parse(url.searchParams.get("query") ?? "")));
      }
      if (finding) {
        const command = action === "prepare-finding" ? previewFinding.parse(raw) : approvedFinding.parse(raw);
        const access = deps.resolve(auth,source) ?? missing();
        const store = deps.store();
        const binding = store.get(access.scope,id!) ?? missing();
        const current = deps.finding?.(auth,access,binding);
        if (!current) throw new WorkflowError(403,"Finding unavailable");
        const results = reconcile(store,access.scope,binding,access.source);
        return json(res,200,action === "prepare-finding"
          ? prepareFinding(store,current,binding,command,results)
          : shareFinding(store,current,binding,command,results));
      }
      if (settingUp) {
        const resolve = () => {
          const access = deps.resolve(auth,source) ?? missing();
          if (!access.canEdit || !access.setup) throw new WorkflowError(403,"Setup unavailable");
          return access.setup;
        };
        return json(res,200,await setupCommand(deps.store(),id!,resolve,action,setup.parse(raw)));
      }
      if (!deps.resolve(auth,source)) missing();
      const spend = auth.scopes.includes("admin") && !(auth.kind === "loopback" && auth.companionDevice);
      const rows = !reviewing && !teaching && spend && source.kind !== "work" ? await deps.usage() : [];
      // Membership and source visibility can change while the ledger is being read.
      const access = deps.resolve(auth,source) ?? missing();
      const {scope,canEdit} = access;
      const store = deps.store();
      const binding = id ? store.get(scope,id) ?? missing() : store.bind(scope,source,{
        owner:scope.actor,botId:access.botId,requestId:request?.requestId,
      });
      const teacher = access.teaching && {scope,canEdit,teaching:access.teaching};
      if (teaching) {
        if (!teacher) throw new WorkflowError(403, "Teaching unavailable");
        const ctx = { store, id: binding.id, access: teacher, model: deps.compareModel, refresh() {
          const next = deps.resolve(auth,source) ?? missing();
          if (!next.teaching) throw new WorkflowError(403, "Teaching unavailable");
          return { scope: next.scope, canEdit: next.canEdit, teaching: next.teaching };
        } };
        if (action === "compare") {
          const result = await compareRules(ctx,compare.parse(raw));
          return json(res,200,spend ? result : { ...result, costUsd: null });
        }
        if (action === "apply-lesson") return json(res,200,applyLesson(ctx,apply.parse(raw)));
        if (action === "undo-lesson") return json(res,200,undoLesson(ctx,discard.parse(raw)));
        const result = action === "lessons"
          ? proposeLesson(store,teacher,binding,lesson.parse(raw))
          : discardLesson(store,teacher,binding,discard.parse(raw));
        return json(res,200,result);
      }
      const visible = reconcile(store,scope,binding,access.source);
      const policy = () => ({scope,canEdit,store,binding,visible,source:access.review?.(binding) ?? missing()});
      if (reviewing) {
        if ([...url.searchParams.keys()].some(name=>post || name!=="resultId") || url.searchParams.getAll("resultId").length>1)
          throw new WorkflowError(422,"Invalid review filter");
        if (!reviewAction) return json(res,200,reviewFor(policy(),resultId));
        const schema = action==="set-review" ? setReview : action==="flag-review" ? flagReview : revokeReview;
        return json(res,200,changeReview(policy(),action,schema.parse(raw)));
      }
      deps.recover?.(auth,scope,binding);
      const usage = access.seesUsage ? rows.filter(access.seesUsage) : [];
      if (action === "outcomes") {
        if (!canEdit || source.kind === "work") throw new WorkflowError(403,"Review this result in Work");
        const review = outcome.parse(raw);
        if (!visible.has(review.input.resultId)) missing();
        recordOutcome(store,scope,binding,review,[],!!access.review);
      }
      const view:WorkflowView = {id:binding.id,origin:binding.origin,revision:binding.revision,canEdit,
        ...(access.setup && !action && {canRepeat:true}),
        ...(teacher && !action && {
          teaching: source.kind === "work" && !teacher.teaching.returned ? "history" : canEdit ? "edit" : "suggest",
          lessons: listLessons(store,teacher,binding.id),
          ...(canEdit && { rule: ruleVersion(store,teacher,binding.id) }),
        }),
        ...readOutcomes(store,scope,binding,usage,offset,limit,{messageId:message,runId,resultId},visible)};
      if (request?.origin.kind==="routine" && runId) view.total=visible.size;
      if (source.kind==="routine" && access.review && store.db.prepare("SELECT 1 FROM workflow_review_policy WHERE workflowId=?").get(binding.id))
        attachReview(policy(),view.results);
      if (access.evidenceAllowed !== false) for (const result of view.results) {
        const evidence = explainResult(store, access, binding.id, result.id, teacher?.teaching.botId,
          origin => origin.kind !== "work" || (access.source.kind === "work" &&
            access.source.item.handoff?.deliveries.some(entry => entry.at === origin.deliveryAt) === true));
        if (evidence) result.evidence = evidence;
      }
      return json(res,200,view);
    } catch (error) {
      if ((modelAction || action==="compare") && error instanceof Error && "code" in error && error.code==="spend_cap")
        return json(res,409,{code:error.code,error:"Comparison budget unavailable",
          ...("resetsAt" in error && typeof error.resetsAt==="number" && {resetsAt:error.resetsAt})});
      if (error instanceof z.ZodError) return json(res,422,{error:"Invalid workflow request"});
      if (error instanceof WorkflowError) return json(res,error.status,{error:error.message});
      return json(res,503,{error:"Workflows unavailable"});
    }
  };
}
