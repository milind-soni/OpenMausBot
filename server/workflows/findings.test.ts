import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createBoard } from "../board/host.ts";
import { createDepartmentWall } from "../department-wall.ts";
import { createRoomAccess } from "../host/room-access.ts";
import { workflowState } from "../host/workflows.ts";
import { setDepartmentWall } from "../peer-roster.ts";
import { callRoute } from "../routes/call-route.ts";
import { Store } from "../store.ts";
import type { FindingDelivery, FindingDestination } from "../../shared/workflows.ts";

const cleanup: (()=>void)[] = [];
afterEach(() => { setDepartmentWall(null); while (cleanup.length) cleanup.pop()!(); });
const excerpt = "Add an onboarding checklist for new accounts.";

async function fixture(team=true) {
  const dir = mkdtempSync(join(tmpdir(),"workflow-findings-"));
  const host = workflowState(dir,team);
  cleanup.push(()=>{host.close(); rmSync(dir,{recursive:true,force:true});});
  const store = new Store(()=>({instanceId:"claude", model:"fake"}));
  function room(name:string) {
    const bot = store.createBot({name:name+" bot",section:name});
    return {bot,group:store.createGroup(name,[bot.id],false,name,{completed:true})};
  }
  const support=room("Support"), product=room("Product"), marketing=room("Marketing");
  const board=createBoard({dataDir:dir,alive:(id,t)=>!!store.groupTaskByThread(id,t),roomBots:id=>store.group(id)?.memberIds ?? null});
  const {threadId, id:groupId}=support.group;
  const createdBy={kind:"person",id:"ada",name:"Ada"} as const;
  board.create({groupId,threadId,createdBy,title:"Private original",forBotId:support.bot.id});
  store.appendMessage(threadId,{role:"user",kind:"text",text:"Unrelated private transcript."});
  const line=store.appendMessage(support.bot.threadId,{role:"bot",kind:"text",text:"Original private chat."});
  const state={actor:team?"ada":"local",people:["ada","ben"],viewOnly:"",hidden:"",tool:false};
  const owners=new Map([[support.bot.threadId,"ada"]]);
  const visible=()=>({
    member:true,bot:()=>true,level:(id:string)=>id===state.viewOnly?"view":"chat",
    group:(id:string)=>id!==state.hidden,thread:(t:string)=>!team||!owners.has(t)||owners.get(t)===state.actor,
  });
  const routes=host.routes({
    actor:()=>state.actor, visible, store, board, reviewers:()=>state.people.map(id=>({id,name:id.toUpperCase(),visible:visible()})),
    home:()=>null, shared:()=>false, confined:()=>false, privateTo:(t:string)=>team?owners.get(t)??null:null,
    routineRoutes:{moveFrozen:()=>false},lessonSkills:()=>[],parked:()=>[],askedPerson:()=>null,
    finding:{person:()=>({person:state.actor,name:"Ada"}),sender:()=>({name:"Ada"}),roomRefusal:()=>null,
      opened:(_:unknown,t:string)=>{if(team&&!store.groupByThread(t))owners.set(t,state.actor);},
      roomSetupPending:createRoomAccess({store}).roomSetupPending,newThreadStart:()=>({}),botBusy:()=>false},
  } as unknown as Parameters<typeof host.routes>[0]);
  const post=(path:string,body:unknown)=>callRoute(routes,{path:"/api/workflows"+path,method:"POST",body,
    auth:{kind:"loopback",desktopViewer:true,scopes:["client"],...(state.tool?{trust:"service"}:{})}});
  const bind=async(origin:unknown)=>{
    const result=await post("",{origin});
    expect(result.status).toBe(200);
    return String(result.body.id);
  };
  const chat=await bind({kind:"message",botId:support.bot.id,threadId:support.bot.threadId,messageId:line.id});
  const work=team?await bind({kind:"work",groupId,threadId}):chat;
  const command=(destinations=[product.group.id],text=excerpt)=>({requestId:"choice",expectedRevision:1,input:{excerpt:text,destinations}});
  const preview=(body:unknown=command(),id=work)=>post("/"+id+"/prepare-finding",body);
  const share=(fingerprint:unknown,body=command(),id=work)=>post("/"+id+"/share-finding",{...body,input:{...body.input,fingerprint}});
  return {store,board,support,marketing,product,preview,share,bind,chat,command,state,host,owners,post,line};
}

it("shows current readers and delivers only the human excerpt to a separate Work thread",async()=>{
  const f=await fixture();
  const prepared=await f.preview();
  expect(prepared.status).toBe(200);
  expect(prepared.body.canShare).toBe(true);
  const product=(prepared.body.destinations as FindingDestination[]).find(d=>d.id===f.product.group.id)!;
  expect(product.audience).toContain("BEN");
  expect(product.audience).toContain(f.product.bot.name);
  const sent=await f.share(prepared.body.fingerprint);
  expect(sent.status).toBe(200);
  const [result]=sent.body.deliveries as FindingDelivery[];
  const thread=result.threadId!;
  const child=f.board.get(thread);
  expect(child).toMatchObject({groupId:f.product.group.id,title:excerpt});
  const messages=f.store.messagesFor(thread);
  expect(messages.map(m=>m.text)).toEqual([excerpt]);
  for(const privateText of ["Private original","Unrelated private transcript.",f.support.group.threadId,f.support.group.id])
    expect(JSON.stringify([messages,child])).not.toContain(privateText);
  expect((await f.preview()).body.deliveries).toMatchObject([{threadId:thread}]);
  f.state.hidden=f.product.group.id;
  const hidden=await f.preview();
  expect(hidden.body.deliveries).toEqual([]);
  expect(JSON.stringify(hidden.body)).not.toContain(f.product.group.id);
  expect((await f.share(prepared.body.fingerprint)).status).toBe(409);
  f.state.hidden="";
  const childId=await f.bind({kind:"work",threadId:thread,groupId:f.product.group.id});
  expect((await f.preview(f.command([f.marketing.group.id]),childId)).status).toBe(403);
  f.state.hidden=f.support.group.id;
  expect((await f.preview()).status).toBe(404);
  expect((await f.share(prepared.body.fingerprint)).status).toBe(404);
});

it("rechecks membership, permissions and department rules against the approved preview",async()=>{
  const f=await fixture();
  const {body}=await f.preview();
  expect(body.canShare).toBe(true);
  f.product.group.memberIds.push(f.marketing.bot.id);
  expect((await f.share(body.fingerprint)).status).toBe(409);
  f.product.group.memberIds.pop();
  f.state.people.push("new");
  expect((await f.share(body.fingerprint)).status).toBe(409);
  f.state.people.pop();
  f.state.viewOnly=f.product.bot.id;
  expect((await f.preview()).body.canShare).toBe(false);
  expect((await f.share(body.fingerprint)).status).toBeGreaterThanOrEqual(400);
  f.state.viewOnly="";
  setDepartmentWall(createDepartmentWall({bots:()=>f.store.bots,coordination:()=>({reach:"closed",enabled:false,mode:"all"})}));
  expect((await f.preview()).body.canShare).toBe(false);
  expect((await f.share(body.fingerprint)).status).toBeGreaterThanOrEqual(400);
  f.state.actor="ben";
  expect((await f.preview()).status).toBe(403);
  expect(f.board.list()).toHaveLength(1);
});

it("recovers an interrupted receipt without repeating either delivery or opening extra threads",async()=>{
  const f=await fixture();
  const command=f.command([f.product.group.id,f.marketing.group.id]);
  const {body}=await f.preview(command);
  expect(body.canShare).toBe(true);
  const create=f.board.create;
  const crash=vi.spyOn(f.board,"create").mockImplementationOnce((...args)=>{create(...args);throw Error("receipt interrupted");});
  expect((await f.share(body.fingerprint,command)).status).toBe(503);
  crash.mockRestore();
  f.host.close();
  const {body:receipt}=await f.share(body.fingerprint,command);
  expect(receipt.deliveries).toHaveLength(2);
  for(const requestId of ["choice","again"]) {
    const retry=await f.share(body.fingerprint,{...command,requestId});
    expect(retry.status).toBe(200);
    if (requestId==="choice") expect(retry.body).toEqual(receipt);
    expect((retry.body.deliveries as FindingDelivery[]).map(d=>d.threadId))
      .toEqual((receipt.deliveries as FindingDelivery[]).map(d=>d.threadId));
  }
  expect(f.board.list()).toHaveLength(3);
  for (const room of [f.product,f.marketing]) expect(f.store.groupTasks(room.group.id)).toHaveLength(2);
  expect((await f.share(body.fingerprint,f.command())).status).toBe(409);
});

it("refuses bot tools and group writes from private origins, including explicit recipient IDs",async()=>{
  const f=await fixture();
  const target=f.command([f.product.bot.id]);
  expect((await f.preview(f.command(),f.chat)).body.canShare).toBe(false);
  const {body}=await f.preview(target,f.chat);
  expect(body.canShare).toBe(true);
  f.state.tool=true;
  expect((await f.share(body.fingerprint,target,f.chat)).status).toBe(403);
  expect((await f.share(body.fingerprint,f.command(),f.chat)).status).toBe(403);
  expect(f.board.list()).toHaveLength(1);
  f.state.tool=false;
  const sent=await f.share(body.fingerprint,target,f.chat);
  const [result]=sent.body.deliveries as FindingDelivery[];
  expect(f.owners.get(result.threadId!)).toBe("ada");
  f.state.actor="ben";
  expect((await f.preview(target,f.chat)).status).toBe(404);
});

it("opens a personal follow-up without sending a message or changing the current thread",async()=>{
  const f=await fixture(false);
  const target=f.command([f.product.bot.id]);
  const {body}=await f.preview(target);
  expect(body.canShare).toBe(true);
  const {body:receipt}=await f.share(body.fingerprint,target);
  const [result]=receipt.deliveries as FindingDelivery[];
  expect(result.threadId).not.toBe(f.product.bot.threadId);
  expect(f.store.taskByThread(f.product.bot.id,result.threadId!)?.title).toBe(excerpt);
  expect(f.store.messagesFor(result.threadId!)).toEqual([]);
});

it("binds approval to the exact excerpt and rejects raw references and injected fields",async()=>{
  const f=await fixture();
  const {body}=await f.preview();
  expect(body.canShare).toBe(true);
  expect((await f.share(body.fingerprint,f.command(undefined,"Different text"))).status).toBe(409);
  const input=f.command().input;
  expect((await f.preview({...f.command(),input:{...input,extra:"raw"}})).status).toBe(422);
  expect((await f.preview(f.command([f.product.group.id,f.product.group.id]))).status).toBe(422);
  expect((await f.preview({...f.command(),expectedRevision:2})).status).toBe(409);
  for(const text of ["", "https://example.org/private",f.support.group.threadId,"salary.csv","ada@example.org",
    "Sharing Private original with everyone.","Ada recommended this.", "Unrelated private transcript."])
    expect((await f.preview(f.command(undefined,text))).body.canShare).toBe(false);
  expect(f.board.list()).toHaveLength(1);
});

it("suggests only current reason codes for this observation and keeps them out of the destination",async()=>{
  const f=await fixture(false);
  const origin={kind:"message",botId:f.support.bot.id,threadId:f.support.bot.threadId,messageId:f.line.id};
  const {body}=await f.post("",{origin});
  const [result]=body.results as {id:string;version:number}[];
  const assess=(verdict:string,reasonCode:string)=>f.post("/"+f.chat+"/outcomes",{
    requestId:verdict,expectedRevision:1,input:{resultId:result.id,version:result.version,verdict,reasonCode},
  });
  expect((await assess("changes","too_long")).status).toBe(200);
  const {body:initial}=await f.preview(f.command([],""));
  expect(initial).toMatchObject({reasons:["too_long"],canShare:false});
  const manual=f.command([f.product.bot.id]);
  const target={...manual,input:{...manual.input,reason:"too_long"}};
  const approved=await f.preview(target);
  const sent=await f.share(approved.body.fingerprint,target);
  expect(sent.status).toBe(200);
  expect(JSON.stringify(f.store.tasks(f.product.bot.id))).not.toContain("too_long");
  expect((await assess("reversed","wrong_outcome")).status).toBe(200);
  expect((await f.preview()).body.reasons).toEqual([]);
});

it("rejects Work-only delivery authors, reviewers and feedback even when absent from chat",async()=>{
  const f=await fixture();
  const groupId=f.support.group.id;
  const {threadId}=f.store.createGroupTask(groupId,"Review",false)!;
  const by="Board Author",reviewer="Board Reviewer",feedback="Correct the billing record.";
  f.board.create({groupId,threadId,title:"Case",createdBy:{kind:"person",id:"ada",name:"Ada"},
    handoff:{review:true,phase:"returned",target:{kind:"person",key:"ben",name:by},
      deliveries:[{at:Date.now(),by,reviewer,feedback,text:"Waiting for next steps."}]}});
  const workflow=await f.bind({kind:"work",groupId,threadId});
  expect((await f.preview(f.command(),workflow)).body.canShare).toBe(true);
  for(const text of [by,reviewer,feedback]) {
    const input=f.command(undefined,"Follow up with "+text);
    const {body}=await f.preview(input,workflow);
    expect(body.canShare).toBe(false);
    expect((await f.share(body.fingerprint,input,workflow)).status).toBe(403);
  }
  expect(f.board.list({groupId:f.product.group.id})).toEqual([]);
});

it("binds the assignee to the approved audience even when the same members are reordered",async()=>{
  const f=await fixture();
  f.product.group.memberIds.push(f.marketing.bot.id);
  const first=await f.preview();
  const destination=(body:Record<string,unknown>)=>
    (body.destinations as FindingDestination[]).find(d=>d.id===f.product.group.id);
  expect(destination(first.body)).toMatchObject({assignee:f.product.bot.name});
  f.product.group.memberIds.reverse();
  expect((await f.share(first.body.fingerprint)).status).toBe(409);
  const second=await f.preview();
  expect(destination(second.body)).toMatchObject({assignee:f.marketing.bot.name});
  const sent=await f.share(second.body.fingerprint);
  expect(sent.status).toBe(200);
  const [result]=sent.body.deliveries as FindingDelivery[];
  expect(result).not.toHaveProperty("draftable");
  expect(f.board.get(result.threadId!)?.forBotId).toBe(f.marketing.bot.id);
});

it("offers draft recovery only for a still-empty private thread on an authorized share",async()=>{
  const f=await fixture();
  const target=f.command([f.product.bot.id]);
  const {body}=await f.preview(target,f.chat);
  const replay=(requestId:string)=>f.share(body.fingerprint,{...target,requestId},f.chat);
  const created=await replay("original");
  const [row]=created.body.deliveries as FindingDelivery[];
  expect(row).toMatchObject({draftable:true,status:"created"});
  f.host.close();
  const threadId=row.threadId!;
  expect((await replay("retry")).body.deliveries).toMatchObject([{threadId,draftable:true,status:"existing"}]);
  expect(((await f.preview(target,f.chat)).body.deliveries as FindingDelivery[])[0]).not.toHaveProperty("draftable");
  f.owners.set(threadId,"ben");
  expect((await replay("original")).body.deliveries).toEqual([{kind:"bot",destinationId:f.product.bot.id,status:"blocked"}]);
  f.owners.set(threadId,"ada");
  f.store.appendMessage(threadId,{role:"user",kind:"text",text:excerpt});
  for(const request of ["original","retry"]) {
    const [used]=(await replay(request)).body.deliveries as FindingDelivery[];
    expect(used.threadId).toBe(threadId);
    expect(used).not.toHaveProperty("draftable");
  }
  expect(f.store.tasks(f.product.bot.id)).toHaveLength(2);
});

it("groups Work reasons by visible review state and will not publish client-invented reasons",async()=>{
  const f=await fixture();
  expect((await f.preview()).body.reasons).toEqual(["follow_up"]);
  const groupId=f.support.group.id;
  const {threadId}=f.store.createGroupTask(groupId,"Review",false)!;
  const now=Date.now();
  f.board.create({groupId,threadId,title:"Review",createdBy:{kind:"person",id:"ada",name:"Ada"},
    handoff:{review:true,phase:"review",target:{kind:"bot",id:f.support.bot.id},
      deliveries:[
        {at:now-2,by:"Author",reviewer:"Reviewer",feedback:"Revise",text:"Attempt one"},
        {at:now-1,by:"Author",reviewer:"Reviewer",feedback:"Revise again",text:"Attempt two"},
        {at:now,by:"Author",text:"Attempt three"},
      ]}});
  const workflow=await f.bind({kind:"work",groupId,threadId});
  const base=f.command();
  const choose=(reason:string)=>({...base,input:{...base.input,reason}});
  const ready=await f.preview(choose("returned"),workflow);
  expect(ready.body).toMatchObject({canShare:true,reasons:["returned","submitted"]});
  const invented=await f.preview(choose("unapproved"),workflow);
  expect(invented.body.canShare).toBe(false);
  expect((await f.share(invented.body.fingerprint,choose("unapproved"),workflow)).status).toBe(403);
  const actor={person:"ada",name:"Ada",admin:false};
  f.board.patch(threadId,{work:{action:"approve",actor,expectedAt:f.board.get(threadId)!.updatedAt}},
    {kind:"person",person:"ada"});
  expect((await f.preview(choose("accepted"),workflow)).body.reasons).toEqual(["returned","accepted"]);
  expect((await f.share(ready.body.fingerprint,choose("returned"),workflow)).status).toBe(409);
});
