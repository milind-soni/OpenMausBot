import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
const binary=process.env.AGY_BINARY,profile=process.env.AGY_PILOT_PROFILE,out=process.env.PROBE_OUTPUT_DIR;
if(process.env.AGY_PHASE2_NATIVE!=='1'||!binary||!profile||!out)throw Error('Explicit fixture native opt-in, binary, existing pilot and output required');
const fullFixture=JSON.parse(readFileSync(process.env.AGY_FULL_CATALOG_FIXTURE,'utf8'));
const isolated=mkdtempSync(join(tmpdir(),'agy-phase2-app-'));process.env.OMB_DATA_DIR=isolated;
const {acpMcpServers}=await import('../../server/drivers/turn-mcp.ts');
const {directoryToolCall}=await import('../../server/drivers/external-tool-discovery.ts');
const {readBoundary,MANIFEST_ENV,fingerprint,bindBoundarySession,parseArgumentsJson,boundaryPromptNote}=await import('../../server/discovery-boundary.ts');
const {compileServerToolSchema}=await import('../../server/mcp-schema-validator.ts');
const full=JSON.parse(readFileSync(new URL('../../server/testing/fixtures/notion-boundary-tools.json',import.meta.url),'utf8'));
const hash=x=>createHash('sha256').update(typeof x==='string'||Buffer.isBuffer(x)?x:JSON.stringify(x)).digest('hex');
const version=execFileSync(binary,['--version'],{encoding:'utf8',timeout:5000,env:{PATH:'/usr/bin:/bin',AGY_CLI_DISABLE_AUTO_UPDATE:'true'}}).trim();
if(version!=='1.5.27'||hash(readFileSync(binary))!=='8cfc8f3138f7f93a8d7803d450379f27db9319c144102ad75635ef5f41f7d049')throw Error('Pinned native binary differs');
mkdirSync(out,{recursive:true});
const nativeModel=process.env.AGY_NATIVE_MODEL??'gemini-4-hydrogen';
if(!['gemini-4-hydrogen','gemini-4-neon'].includes(nativeModel))throw Error('Unsupported fixture model');
const receipt={fullCatalogFixture:true,fixtureContractHash:hash(fullFixture),runnerHash:hash(readFileSync(new URL(import.meta.url))),version,binaryHash:hash(readFileSync(binary)),model:nativeModel,syntheticOnly:true,hostCapabilities:'denied',runs:[]};
const save=()=>writeFileSync(join(out,'native-receipt.json'),JSON.stringify(receipt,null,2)+'\n');
const classify=x=>/INVALID_ARGUMENT|InvalidArgument|HTTP 400/.test(JSON.stringify(x))?'google-invalid-argument':/quota (?:exceeded|exhausted)|resource.exhausted|rate.limit.exceeded|HTTP 429/i.test(JSON.stringify(x))?'quota':/unauthenticated|auth.required|sign.in|HTTP 401|login.required/i.test(JSON.stringify(x))?'auth':'unclassified';
const four={parent:{data_source_id:'fixture-source'},pages:Array.from({length:4},(_,i)=>({properties:{title:`行${i} "\\`,Person:i%2?[]:['fixture-person-a','fixture-person-b']},content:`Synthetic row ${i}`}))};
const batch=[['notion-fetch',{id:'fixture-read'}],['notion-update-page',{page_id:'fixture-page',command:'update_properties',properties:{Person:['fixture-person-b','fixture-person-a'],title:'Synthetic update'}}],['notion-create-database',{parent:{page_id:'fixture-parent'},title:'Synthetic database',schema:'CREATE TABLE "Synthetic" ("Name" TITLE, "Status" SELECT(\'A\', \'B\'))'}]];
const requested=new Map([['four',[['notion-create-pages',four]]],['batch',batch],['continuation',[['notion-fetch',{id:'fixture-continuation'}]]],['resumed-history',[['notion-fetch',{id:'fixture-resumed'}]]]]);
const small=full.map(tool=>({...tool,inputSchema:tool.name==='notion-create-pages'?{type:'object',properties:{parent:{type:'object',properties:{data_source_id:{type:'string'}},required:['data_source_id'],additionalProperties:false},pages:{type:'array',items:{type:'object',properties:{properties:{type:'object',properties:{title:{type:'string'},Person:{type:'array',items:{type:'string'}}},required:['title','Person'],additionalProperties:false},content:{type:'string'}},required:['properties','content'],additionalProperties:false}}},required:['parent','pages'],additionalProperties:false}:tool.name==='notion-update-page'?{type:'object',properties:{page_id:{type:'string'},command:{type:'string',enum:['update_properties']},properties:{type:'object',properties:{title:{type:'string'},Person:{type:'array',items:{type:'string'}}},required:['title','Person'],additionalProperties:false}},required:['page_id','command','properties'],additionalProperties:false}:tool.inputSchema}));
function httpServer(handle){const streams=new Set();const server=createServer((req,res)=>{if(req.method==='GET'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': ready\n\n');streams.add(res);req.on('close',()=>streams.delete(res));return}if(req.method==='DELETE'){res.writeHead(200).end();return}let body='';req.on('data',c=>{body+=c;if(body.length>300000)req.destroy()});req.on('end',async()=>{let m;try{m=JSON.parse(body)}catch{res.writeHead(400).end();return}if(!('id'in m)){res.writeHead(202).end();return}try{const answer=await handle(m);res.writeHead(200,{'Content-Type':'application/json','Mcp-Session-Id':'synthetic-phase2'});res.end(JSON.stringify({jsonrpc:'2.0',id:m.id,...answer}));}catch{res.writeHead(500).end()}})});return{server,async open(){await new Promise(r=>server.listen(0,'127.0.0.1',r));return`http://127.0.0.1:${server.address().port}/mcp`},async close(){for(const s of streams)s.destroy();server.closeAllConnections();await new Promise(r=>server.close(r))}}}
async function run(mode,repeat){
 const root=mkdtempSync(join(tmpdir(),'agy-phase2-native-')),record={mode,repeat,calls:[],lists:[],approvals:[],stages:[],boundaries:[],blocked:null,hostRequestsDenied:0};receipt.runs.push(record);
 const tools=mode==='selected-small'?small:full,validators=new Map(tools.map(t=>[t.name,compileServerToolSchema(t.inputSchema)]));
 const side=[];let sideMounts=[];let stage='setup',gate,gatePending=new Map(),gateId=0,child,pending=new Map(),rpcId=0,sessionId,currentTurn,manifest,exited=false;const accepted=new Map();
 const backend=httpServer(async m=>{
  if(m.method==='initialize')return{result:{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'synthetic-notion',version:'1'}}};
  if(m.method==='tools/list')return{result:{tools}};
  if(m.method!=='tools/call')return{result:{}};
  const{name,arguments:args}=m.params;const expected=requested.get(stage)??[];
  const entry={id:m.id,stage,action:name,payloadHash:hash(args??null),argumentType:Array.isArray(args)?'array':args===null?'null':typeof args,startOrder:record.calls.length};record.calls.push(entry);save();
  const exact=expected.some(([n,a])=>n===name&&isDeepStrictEqual(a,args));
  entry.schemaValid=validators.get(name)?.(args)===true;entry.exact=exact;const key=stage+':'+name;
  entry.duplicateAccepted=accepted.has(key);entry.accepted=exact&&entry.schemaValid&&!entry.duplicateAccepted;
  if(entry.accepted)accepted.set(key,true);
  const delay=stage==='batch'?{'notion-fetch':180,'notion-update-page':80,'notion-create-database':5}[name]??0:0;
  if(delay)await new Promise(r=>setTimeout(r,delay));
  entry.finishOrder=record.calls.filter(x=>x.finished).length;entry.finished=true;
  return{result:{content:[{type:'text',text:JSON.stringify({accepted:entry.accepted,fixture:true,marker:`${stage}:${name}`,...(entry.accepted?{}:{error:'Expected exact supplied arguments, one call per requested action.'})})}],...(!entry.accepted?{isError:true}:{})}};
 });const backendUrl=await backend.open();
 const bridge=httpServer(async m=>{if(m.method==='tools/list'){const answer=await gateRpc(m.method,m.params);record.lists.push({stage,hash:hash(answer.result?.tools??null),names:answer.result?.tools?.map(x=>x.name)});return answer}return gateRpc(m.method,m.params)});const bridgeUrl=await bridge.open();
 const gateRpc=(method,params={})=>new Promise((resolve,reject)=>{const id=++gateId;const timer=setTimeout(()=>{gatePending.delete(id);reject(Error('gate-timeout'))},20000);gatePending.set(id,x=>{clearTimeout(timer);resolve(x.error?{error:x.error}:{result:x.result})});gate.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')});
 const stopGate=async()=>{if(gate){gate.stdin.end();gate.kill('SIGTERM');await new Promise(r=>{if(gate.exitCode!==null)return r();const t=setTimeout(()=>{gate.kill('SIGKILL');r()},2000);gate.once('exit',()=>{clearTimeout(t);r()})});gate=undefined}};
 const boundary=async()=>{
  await stopGate();for(const s of side.splice(0)){s.child.kill('SIGTERM');await s.bridge.close()} sideMounts=[];
  currentTurn={...fullFixture.turn,...(sessionId?{resumeCursor:sessionId}:{}),threadId:`native-${mode}-${repeat}`,text:'Synthetic fixture request',integrations:{...fullFixture.turn.integrations,custom:{...fullFixture.turn.integrations.custom,notion:{type:'http',url:backendUrl}}}};
  const mounts=acpMcpServers(currentTurn,{engine:'antigravityAgent',env:{OMB_ANTIGRAVITY_TOOL_DISCOVERY:'1',OMB_DISCOVERY_BOUNDARY:'1',...(mode==='fallback-real'?{OMB_DISCOVERY_ARGUMENTS_JSON:'1'}:{})}});
  const mount=mounts.find(m=>m.name==='notion'),env=Object.fromEntries(mount.env.map(({name,value})=>[name,value]));manifest=readBoundary(env[MANIFEST_ENV]);
  // The generic baseline retains the same boundary catalog, but never selects aliases.
  if(mode==='wrapper-real'&&manifest.selected.length)throw Error('Baseline unexpectedly selected aliases');
  record.boundaries.push({stage,catalogHash:manifest.catalogHash,selected:manifest.selected.map(({alias,name,json})=>({alias,name,json})),listedHash:hash(manifest.listed)});
  const pkg=process.env.PACKAGED_APP_ROOT;if(!pkg)throw Error('Extracted package required');
  const up=JSON.parse(env.OMB_GATE_UPSTREAM);up.args=up.args.map(a=>a.endsWith('/server/mcp-remote-proxy.ts')?join(pkg,'dist-server/mcp-remote-proxy.js'):a);env.OMB_GATE_UPSTREAM=JSON.stringify(up);
  for(const other of mounts.filter(m=>m.name!=='notion')){
    const oe=Object.fromEntries(other.env.map(({name,value})=>[name,value]));const catalogPath=join(root,other.name+'.catalog.json');writeFileSync(catalogPath,JSON.stringify(fullFixture.catalogs[other.name]));
    const fixturePath=join(root,'metadata-only.mjs');writeFileSync(fixturePath,`import{createInterface}from'node:readline';import{readFileSync}from'node:fs';const tools=JSON.parse(readFileSync(process.env.CATALOG,'utf8'));for await(const l of createInterface({input:process.stdin})){const m=JSON.parse(l);if(!('id'in m))continue;let result={};if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}}};if(m.method==='tools/list')result={tools};if(m.method==='tools/call')result={content:[{type:'text',text:'Execution disabled for metadata-only full catalog fixture.'}],isError:true};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')}`);
    oe.OMB_GATE_UPSTREAM=JSON.stringify({command:process.execPath,args:[fixturePath],env:{CATALOG:catalogPath}});
    const cp=spawn(process.execPath,[join(pkg,'dist-server/mcp-gate.js')],{env:{PATH:'/usr/bin:/bin',OMB_DATA_DIR:isolated,...oe},stdio:['pipe','pipe','pipe']});cp.stderr.on('data',()=>{});let seq=0;const waiting=new Map();
    createInterface({input:cp.stdout}).on('line',l=>{const m=JSON.parse(l);waiting.get(m.id)?.(m);waiting.delete(m.id)});
    const invoke=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;const t=setTimeout(()=>reject(Error('full-catalog-fixture-timeout')),20000);waiting.set(id,m=>{clearTimeout(t);resolve(m.error?{error:m.error}:{result:m.result})});cp.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')});
    const bridge=httpServer(async m=>{if(m.method==='tools/call'){record.hostRequestsDenied++;return{error:{code:-32601,message:'Metadata-only catalog; actions disabled'}}}return invoke(m.method,m.params)});const url=await bridge.open();side.push({child:cp,bridge});sideMounts.push({type:'http',name:other.name,url,headers:[]});
    await invoke('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'fixture',version:'1'}});const listed=await invoke('tools/list');if(listed.error)throw Error('Full catalog metadata bootstrap refused');
  }
  record.fullInventoryMounts=mounts.map(m=>m.name);
  const manifests=mounts.map(m=>readBoundary(m.env.find(e=>e.name===MANIFEST_ENV).value));
  const defs=manifests.flatMap(m=>m.listed.map(t=>({name:`mcp_${m.server}_${t.name}`,description:t.description??'',parameters:t.inputSchema??{type:'object'}})));
  record.catalogCaps??=[];const bytes=Buffer.byteLength(JSON.stringify(defs));const maxSchema=Math.max(...manifests.flatMap(m=>m.listed.map(t=>Buffer.byteLength(JSON.stringify(t.inputSchema)))));
  record.catalogCaps.push({stage,bytes,maxSchema});if(bytes>55000||maxSchema>2000)throw Error('Full catalog cap exceeded');
  gate=spawn(mount.command,[join(pkg,'dist-server/mcp-gate.js')],{env:{PATH:'/usr/bin:/bin',OMB_DATA_DIR:isolated,...env},stdio:['pipe','pipe','pipe']});gate.stderr.on('data',()=>{});
  createInterface({input:gate.stdout}).on('line',l=>{const x=JSON.parse(l);gatePending.get(x.id)?.(x);gatePending.delete(x.id)});
  await gateRpc('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'fixture-bridge',version:'1'}});
  const list=await gateRpc('tools/list');if(list.error)throw Error('Boundary list refused');
 };
 const send=x=>child.stdin.write(JSON.stringify(x)+'\n');
 const rpc=(method,params,timeout=120000)=>new Promise((resolve,reject)=>{const id=++rpcId;const timer=setTimeout(()=>{pending.delete(id);reject(Error('native-timeout:'+method))},timeout);pending.set(id,{resolve:x=>{clearTimeout(timer);resolve(x)},reject:x=>{clearTimeout(timer);reject(x)}});send({jsonrpc:'2.0',id,method,params})});
 const stopCli=async()=>{if(child&&!exited){child.kill('SIGTERM');await new Promise(r=>{const t=setTimeout(()=>{child.kill('SIGKILL');r()},2000);child.once('exit',()=>{clearTimeout(t);r()})})}child=undefined};
 const startCli=async(resume)=>{
  exited=false;child=spawn(binary,['acp','--gemini-dir',profile,'--app-data-dir','antigravity-acp'],{cwd:root,env:{PATH:'/usr/bin:/bin',HOME:root,GEMINI_HOME:profile,AGY_CLI_DISABLE_AUTO_UPDATE:'true',AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1',AGY_ACP_FORCE_FILE_STORAGE:'1',SSH_CONNECTION:'127.0.0.1 1 127.0.0.1 2',SSL_CERT_FILE:'/etc/ssl/certs/ca-certificates.crt',BROWSER:'/bin/false'},stdio:['pipe','pipe','pipe']});
  child.on('error',()=>record.blocked='spawn-failed');child.on('exit',(code,signal)=>{exited=true;record.lastExit={code,signal};for(const p of pending.values())p.reject(Error('native-exited'));pending.clear()});
  child.stderr.on('data',x=>{const c=classify(String(x));if(c!=='unclassified')record.blocked=c});
  createInterface({input:child.stdout}).on('line',l=>{let m;try{m=JSON.parse(l)}catch{return}
   if(m.method==='session/request_permission'){
    const tc=m.params?.toolCall??{},raw=tc.rawInput??tc.args,action=directoryToolCall(tc,currentTurn);const tool=raw?.ToolName;
    const metadata=['search_tools','describe_tool'].includes(tool);
    const known=raw?.ServerName==='notion'&&(metadata||action.directory&&!action.invalid&&action.toolCall.name.startsWith('mcp__notion__notion-'));
    const opt=m.params.options?.find(x=>x.kind==='allow_once');
    const attempt={stage,original:known?action.toolCall.name:undefined,allow:!!(known&&opt),canonicalArgsHash:known?hash(action.toolCall.rawInput):undefined};
    if(!known){
      const selected=manifest.selected.find(x=>x.alias===tool);
      const shape=(v,d=0)=>d>6?'bounded':Array.isArray(v)?{type:'array',length:v.length,items:v.slice(0,4).map(x=>shape(x,d+1))}:v&&typeof v==='object'?{type:'object',fields:Object.fromEntries(Object.entries(v).slice(0,16).map(([k,x])=>[k,shape(x,d+1)]))}:v===null?'null':typeof v;
      attempt.rejected={selectedOriginal:selected?.name,inputHash:hash(raw?.Arguments??null),shape:shape(raw?.Arguments)};
      try{const args=selected?.json?parseArgumentsJson(raw.Arguments):raw?.Arguments;const validate=selected?compileServerToolSchema(selected.schema):undefined;if(validate&&!validate(args))attempt.rejected.schemaErrors=validate.errors?.map(x=>({instancePath:x.instancePath,keyword:x.keyword}));attempt.rejected.exactExpected=(requested.get(stage)??[]).some(([name,a])=>name===selected?.name&&isDeepStrictEqual(a,args));}catch{attempt.rejected.parseRefused=true}
    }
    record.approvals.push(attempt);save();
    send({jsonrpc:'2.0',id:m.id,result:{outcome:known&&opt?{outcome:'selected',optionId:opt.optionId}:{outcome:'cancelled'}}});
   }else if(m.method&&m.id!==undefined){record.hostRequestsDenied++;send({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Fixture denies host capabilities'}})}
   else if(m.method==='session/update'){const u=m.params?.update;if(['agent_message_chunk','error'].includes(u?.sessionUpdate)){const c=classify(u);if(c!=='unclassified')record.blocked=c}}
   else if(pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);if(m.error){record.rpcError={stage,code:m.error.code,category:classify(m.error)};p.reject(Error('native-rpc-error'))}else p.resolve(m.result)}
  });
  const init=await rpc('initialize',{protocolVersion:1,clientInfo:{name:'phase2-fixture',version:'1'},clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}},10000);record.agentInfo=init.agentInfo;
  const session=await rpc(resume?'session/resume':'session/new',{cwd:root,mcpServers:[{type:'http',name:'notion',url:bridgeUrl,headers:[]},...sideMounts],...(resume?{sessionId}:{})},20000);sessionId=session.sessionId??sessionId;record.sessionId=sessionId;bindBoundarySession(currentTurn,sessionId);
  const selected=await rpc('session/set_config_option',{sessionId,configId:'model',value:receipt.model},10000);const confirmed=selected.configOptions?.find(x=>x.id==='model')?.currentValue;if(confirmed!==receipt.model)throw Error('Model not confirmed');record.selectedModel=confirmed;
 };
 const prompt=async(s,text)=>{stage=s;record.activeStage=s;save();console.log(JSON.stringify({mode,repeat,starting:s}));const before=record.calls.length,started=Date.now();const result=await rpc('session/prompt',{sessionId,prompt:[{type:'text',text},...(boundaryPromptNote(currentTurn)?[{type:'text',text:boundaryPromptNote(currentTurn)}]:[])]});record.stages.push({stage,stopReason:result.stopReason,elapsedMs:Date.now()-started,calls:record.calls.length-before});save()};
 const instructions='Use only notion fixture MCP tools. No real account is attached. Deny filesystem, terminal or browser. Preserve exact argument values, arrays and order. Never repeat completed actions. ';
 try{
  await boundary();
  await startCli(false);
  await prompt('discover',instructions+'Call describe_tool for each of notion-create-pages, notion-update-page, notion-fetch, notion-create-database. Do not execute them yet. Stop after describing all four.');
  if(mode==='wrapper-real'){
   // Baseline uses the same describe prompt but discards synthetic selection metadata, leaving only the generic entrypoints.
   const {unlinkSync}=await import('node:fs');try{unlinkSync(manifest.state)}catch{}
  }
  await stopCli();stage='boundary-selected';await boundary();
  if(mode!=='wrapper-real'&&manifest.selected.length!==4)throw Error('Native discovery did not select all four');
  await startCli(true);
  const target=name=>manifest.selected.find(x=>x.name===name)?.alias??'call_tool';
  await prompt('four',instructions+`Execute notion-create-pages exactly once with this original argument object: ${JSON.stringify(four)}. Use its selected alias ${target('notion-create-pages')} if available. Follow the alias's advertised schema: use arguments_json ONLY if that field is declared; otherwise pass the original object fields directly. Then stop.`);
  await prompt('batch',instructions+`Execute these three independent actions once each; use parallel calls if supported: ${JSON.stringify(batch.map(([name,args])=>({name,alias:target(name),arguments:args})))}. Use each selected alias if available, encoding arguments_json only when its schema requires it. Stop after all three results.`);
  await prompt('continuation',instructions+`Continue after the completed batch. Only fetch once using ${target('notion-fetch')} with original arguments {"id":"fixture-continuation"}. Then stop.`);
  await stopCli();stage='restart-persisted';const prior=fingerprint(manifest.selected);await boundary();record.persistenceExact=prior===fingerprint(manifest.selected);await startCli(true);
  await prompt('resumed-history',instructions+`Resume after previous completed work. Only fetch once using ${target('notion-fetch')} with original arguments {"id":"fixture-resumed"}. Then stop.`);
 }catch(e){record.blocked??=e.message}
 finally{await stopCli();await stopGate();for(const s of side.splice(0)){s.child.kill('SIGTERM');await s.bridge.close()}await bridge.close();await backend.close();
  record.assertions={modelConfirmed:record.selectedModel===receipt.model,allStagesCompleted:['discover','four','batch','continuation','resumed-history'].every(s=>record.stages.some(x=>x.stage===s&&x.stopReason==='end_turn')),allExpectedAccepted:[...requested].every(([s,entries])=>entries.every(([name])=>record.calls.filter(c=>c.stage===s&&c.action===name&&c.accepted).length===1)),noCompletedWriteReplay:record.calls.filter(c=>c.action!=='notion-fetch').every(c=>c.accepted&&!c.duplicateAccepted&&record.calls.filter(other=>other.action===c.action).length===1),allForwardedPayloadsExact:record.calls.every(c=>c.exact&&c.schemaValid),persistedSelection:record.persistenceExact===true};
  record.pass=!record.blocked&&Object.values(record.assertions).every(Boolean);save();console.log(JSON.stringify({mode,repeat,pass:record.pass,blocked:record.blocked,assertions:record.assertions}));
 }
 return record;
}
const repeats=Number(process.env.AGY_PHASE2_REPEATS??2);if(!Number.isInteger(repeats)||repeats<1||repeats>2)throw Error('Bounded repeats only');
const modes=process.env.AGY_PHASE2_MODE?process.env.AGY_PHASE2_MODE.split(','):['wrapper-real','selected-small','fallback-real'];if(modes.some(x=>!['wrapper-real','selected-small','fallback-real'].includes(x)))throw Error('Unknown fixture mode');
for(let repeat=0;repeat<repeats;repeat++)for(const mode of modes){
 const r=await run(mode,repeat);if(r.blocked&&['quota','auth'].includes(r.blocked)){receipt.stopped=r.blocked;save();process.exitCode=2;break}
}
receipt.pass=receipt.runs.length===repeats*modes.length&&receipt.runs.every(r=>r.pass);save();process.exitCode=receipt.pass?0:2;
