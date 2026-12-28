import { scrubText } from "../../shared/publish-scrub.ts";
import { holdsHeldCredential, redactSecretsInText } from "../../shared/redact.ts";
import { campaignHeaders, type CampaignRow } from "../../shared/workflows.ts";
import { WorkflowError } from "./store.ts";

function invalid(message:string):never { throw new WorkflowError(422,message); }

export function checkLabel(value:string) {
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N} _.,:()/-]{0,127}$/u.test(value))
    invalid("Use short campaign and creative IDs without contact details.");
  if (scrubText(value).counts.secrets || holdsHeldCredential(value) || redactSecretsInText(value)!==value)
    invalid("Remove credentials from campaign and creative IDs.");
}

function* csv(text:string, header:string) {
  const columns=header.split(",");
  let order:number[]|undefined;
  const cell=/(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/y;
  for (const line of text.replace(/^\uFEFF/,"").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const values:string[]=[];
    cell.lastIndex=0;
    while (true) {
      const match=cell.exec(line);
      if (!match || values.length>=columns.length) invalid("Check the CSV columns and quoting.");
      values.push((match[1]?.replaceAll('""','"') ?? match[2]).trim());
      if (!match[3]) break;
    }
    if (values.length!==columns.length) invalid("Include every CSV column, leaving unknown dates blank.");
    if (!order) {
      order=columns.map(name=>values.indexOf(name));
      if (order.includes(-1)) invalid("Use the CSV headers shown.");
    } else yield order.map(i=>values[i]);
  }
  if (!order) invalid("Include a CSV header.");
}

function day(value:string, asOf:string) {
  const time=Date.parse(value);
  if (!Number.isFinite(time) || value>asOf || new Date(time).toISOString().slice(0,10)!==value)
    invalid("Use valid YYYY-MM-DD dates through the reporting date.");
  return time/86_400_000;
}

function spendGroups(text:string, asOf:string) {
  const groups=new Map<string,{row:CampaignRow;days:Map<number,number>}>();
  const joins=new Map<string,CampaignRow|null>();
  const currencies=new Set<string>();
  for (const [snapshot,campaign,creative,date,currency,amount] of csv(text,campaignHeaders.spendCsv)) {
    if (!snapshot || snapshot.length>256) invalid("Include a source snapshot ID on each spend row.");
    if (!/^[A-Z]{3}$/.test(currency) || !/^\d{1,10}(?:\.\d{1,4})?$/.test(amount))
      invalid("Use a three-letter currency and nonnegative spend with up to four decimal places.");
    const when=day(date,asOf);
    const key=JSON.stringify([campaign,creative,currency]);
    let group=groups.get(key);
    if (!group) {
      checkLabel(campaign);
      checkLabel(creative);
      if (groups.size>=500) invalid("Compare up to 500 campaign and creative combinations at a time.");
      group={row:{campaign,creative,currency,spend:0,signups:0,activated:0,retained:0,cac:null,recommendation:""},days:new Map()};
      groups.set(key,group);
    }
    const {days,row}=group;
    const units=Math.round(Number(amount)*10000);
    // A daily total repeated in overlapping source snapshots must never count as additional spend.
    if (days.has(when)) {
      if (days.get(when)!==units) invalid("Supply one consistent daily spend total per campaign, creative and currency.");
      continue;
    }
    days.set(when,units);
    row.spend+=units;
    if (!Number.isSafeInteger(row.spend)) invalid("Reduce the spend range.");
    currencies.add(currency);
    const join=JSON.stringify([campaign,creative,when]);
    joins.set(join,joins.has(join)?null:row);
  }
  if (!groups.size) invalid("Include at least one spend row.");
  for (const {row} of groups.values()) row.spend/=10000;
  return {groups:[...groups.values()],joins,mixed:currencies.size>1};
}

function acquisitions(text:string, asOf:string) {
  const people=new Map<string,{join:string;activated:boolean;retained:boolean;signup:number}|null>();
  const unknown=new Set<string>();
  for (const fields of csv(text,campaignHeaders.outcomesCsv)) {
    const [customer,campaign,creative,date,accepted,paid,retained]=fields;
    if (!customer) {
      unknown.add(JSON.stringify(fields));
      continue;
    }
    if (!/^[\w.:/-]{1,256}$/.test(customer)) invalid("Use pseudonymous customer IDs without contact details.");
    const signup=date ? day(date,asOf) : NaN;
    const [job,payment,activity]=[accepted,paid,retained].map(value=>value ? day(value,asOf) : NaN);
    if ([job,payment,activity].some(event=>event<signup)) invalid("Customer event dates must follow signup.");
    const join=JSON.stringify([campaign,creative,signup]);
    const prior=people.get(customer);
    if (prior===null || (prior && prior.join!==join)) {
      people.set(customer,null);
      continue;
    }
    const result={join,signup,activated:job<=signup+7,retained:payment<=signup+30 && activity===signup+30};
    if (prior && (prior.activated!==result.activated || prior.retained!==result.retained))
      invalid("Resolve conflicting customer outcomes before importing.");
    people.set(customer,result);
  }
  return {people,missing:unknown.size};
}

export function cohortReport(spendCsv:string, outcomesCsv:string, asOf:string, now:number) {
  const through=day(asOf,new Date(now).toISOString().slice(0,10));
  const {groups,joins,mixed}=spendGroups(spendCsv,asOf);
  const {people,missing}=acquisitions(outcomesCsv,asOf);
  let unmatched=missing, multiTouch=0, immature=0, matched=0;
  for (const person of people.values()) {
    if (!person) { multiTouch++; continue; }
    const row=joins.get(person.join);
    if (!row) { unmatched++; continue; }
    matched++;
    row.signups++;
    if (person.activated) row.activated++;
    if (person.signup+30>through) immature++;
    else if (person.retained) row.retained++;
  }
  const total=people.size+missing;
  const coverage=total?matched/total:null;
  const warnings:string[]=[];
  if (coverage!==1) warnings.push("Coverage is incomplete. Check customer IDs, campaign, creative and signup dates.");
  if (multiTouch) warnings.push("Customers with multiple attributions are excluded.");
  if (mixed) warnings.push("Compare each currency separately. No currency conversion was applied.");
  const young=groups.some(({days})=>[...days.keys()].some(date=>date+30>through));
  if (young) warnings.push("Some cohorts have not reached day 30. Retention is incomplete.");
  const windows=new Set(groups.map(({days})=>[...days.keys()].sort().join(",")));
  if (windows.size>1) warnings.push("Use the same spend dates for each creative to compare costs.");
  const rows=groups.map(({row})=>row);
  const comparable=warnings.length===0;
  for (const row of rows) {
    if (comparable && row.spend>0 && row.retained) row.cac=row.spend/row.retained;
  }
  const lowest=Math.min(...rows.map(row=>row.cac??Infinity));
  for (const row of rows) {
    row.recommendation=!comparable ? "Resolve the cohort warnings before deciding." :
      !row.spend ? "Check spend tracking before comparing costs." :
      !row.retained ? "Pause and check the path from signup to paid retention." :
      row.cac===lowest ? "Test again at a fixed budget. Verify the day-30 result in a new cohort." :
      "Hold this creative. Test the lower retained cost first.";
  }
  return {rows,warnings,coverage,unmatched,multiTouch,immature,asOf};
}
