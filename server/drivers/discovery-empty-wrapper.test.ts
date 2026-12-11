import { describe, expect, it, vi } from "vitest";
import { directoryToolCall, DIRECTORY_SHARE_BYTES } from "./external-tool-discovery.ts";
import { ToolDirectory } from "../mcp-directory.ts";
import { lenientToolValidator } from "../mcp-schema-validator.ts";
import { definitionListBytes, type ListedTool } from "../tool-list-budget.ts";
import { schemaBytes } from "../tool-schema-profile.ts";
import type { SendTurnInput } from "../contracts.ts";
const turn = {threadId:"fixture",text:"fixture",integrations:{custom:{"gmail-imap":{command:"fixture-only"}}}} as unknown as SendTurnInput;
const envelope = (Arguments: unknown = {}) => {
 const raw={Arguments,ServerName:"gmail-imap",ToolName:"call_tool"};
 return {name:"call_mcp_tool",title:"MCP Tool call_tool",rawInput:raw,args:structuredClone(raw)};
};
const zero={name:"fixture_zero",inputSchema:{type:"object",properties:{},additionalProperties:false}};
const typed={name:"fixture_typed",inputSchema:{type:"object",properties:{n:{type:"integer"}},required:["n"],additionalProperties:false}};
const directory = () => new ToolDirectory([zero,typed],{check:(tool,args)=>lenientToolValidator(tool.inputSchema)!(args)?undefined:["invalid"]});
describe("recognized native empty directory wrapper",()=>{
 it("keeps the exact incident rejected without inferring an action",()=>{
  const call=envelope();const x=directoryToolCall(call,turn);
  expect(x).toMatchObject({directory:true,invalid:true});expect(x.diagnostic).toContain("gmail-imap tool call omitted the action name");
  expect(x.diagnostic).toContain('{"name":"exact_action","arguments":{}}');expect(x.toolCall).toBe(call);
 });
 it("accepts explicitly named zero-input action while preserving original identity",()=>{
  const x=directoryToolCall(envelope({name:"fixture_zero",arguments:{}}),turn);
  expect(x.invalid).toBeUndefined();expect(x.diagnostic).toBeUndefined();expect(x.toolCall.name).toBe("mcp__gmail-imap__fixture_zero");
  expect(directory().call({name:"fixture_zero",arguments:x.toolCall.rawInput})).toEqual({name:"fixture_zero",arguments:{}});
 });
 it.each([null,[],"{}",{name:null},{name:12},{name:"bad name"},{name:"call_tool"},{name:"fixture_zero",arguments:[]}])("retains malformed denial %j",args=>{
  expect(directoryToolCall(envelope(args),turn).invalid).toBe(true);
 });
 it.each(["title","name","mismatch","denied","unknown-server"])("never applies missing-name guidance to ambiguous/denied %s",kind=>{
  const call=envelope();let input=turn;
  if(kind==="title")call.title="MCP Tool other";
  if(kind==="name")call.name="spoofed";
  if(kind==="mismatch")call.args={...call.args,Arguments:{name:"fixture_zero"}};
  if(kind==="denied")input={...turn,toolScope:{deny:["mcp:gmail-imap:*"]}};
  if(kind==="unknown-server"){call.rawInput.ServerName="unknown";call.args=structuredClone(call.rawInput);}
  const result=directoryToolCall(call,input);expect(result.diagnostic).toBeUndefined();
  if(kind==="unknown-server")expect(result.directory).toBe(false);else expect(result.invalid).toBe(true);
 });
 it("retains original-action scope and schema validation with no dispatch",()=>{
  expect(directoryToolCall(envelope({name:"fixture_zero",arguments:{}}),{...turn,toolScope:{deny:["mcp:gmail-imap:fixture_zero"]}}).invalid).toBe(true);
  const dispatch=vi.fn();
  for(const args of [{name:"unknown_action",arguments:{}},{name:"fixture_typed",arguments:{n:"wrong"}},{name:"fixture_zero",arguments:{unexpected:true}}]){
   const resolved=directoryToolCall(envelope(args),turn);
   const result=directory().call({name:args.name,arguments:resolved.toolCall.rawInput});
   if(!("answer" in result))dispatch(result);
   expect(result).toHaveProperty("answer");
  }
  expect(dispatch).not.toHaveBeenCalled();
 });
 it("keeps concrete guidance within directory and per-schema caps",()=>{
  const listed=directory().listed({server:"gmail-imap"});
  if(!listed.every((t):t is ListedTool=>typeof t.name==="string"))throw Error("Directory definition lacks name");
  const call=listed.find(t=>t.name==="call_tool")!;
  expect(call.description).toContain('{"name":"exact_action","arguments":{}}');expect(call.description).toContain("zero-input");
  expect(call.inputSchema).toMatchObject({required:["name"]});
  expect(definitionListBytes(listed)).toBeLessThanOrEqual(DIRECTORY_SHARE_BYTES);
  for(const t of listed)expect(schemaBytes(t.inputSchema)).toBeLessThanOrEqual(2000);
 });
});


describe("legacy string arguments remain invalid", () => {
 it.each(['{"n":1}', '[]', 'null', '{broken', '"double encoded"'])("rejects JSON text %s without parsing or dispatch", argumentsText => {
  const input = { name: "fixture_typed", arguments: argumentsText };
  const call = envelope(input), before = structuredClone(call);
  expect(directoryToolCall(call, turn)).toMatchObject({ invalid: true, diagnostic: expect.stringContaining("arguments must be an object, not JSON text") });
  expect(call).toEqual(before);
  expect(directory().call(input)).toHaveProperty("answer");
 });
 it.each(["title", "mismatch", "server-scope"])("checks identity and server before guidance (%s)", kind => {
  const call = envelope({ name: "fixture_typed", arguments: '{"n":1}' });
  const scoped = { ...turn };
  if (kind === "title") call.title = "MCP Tool describe_tool";
  if (kind === "mismatch") call.args.Arguments = {};
  if (kind === "server-scope") scoped.toolScope = { deny: ["mcp:gmail-imap:*"] };
  const result = directoryToolCall(call, scoped);
  expect(result.invalid).toBe(true); expect(result.diagnostic).toBeUndefined();
 });
 it("preserves objects and original schema and action scope", () => {
  const args = { n: 7 };
  const result = directoryToolCall(envelope({ name: "fixture_typed", arguments: args }), turn);
  expect(result.toolCall).toMatchObject({ name: "mcp__gmail-imap__fixture_typed", rawInput: args });
  expect(directory().call({ name: "fixture_typed", arguments: result.toolCall.rawInput })).toEqual({ name: "fixture_typed", arguments: args });
  expect(directoryToolCall(envelope({ name: "fixture_typed", arguments: args }), { ...turn, toolScope: { deny: ["mcp:gmail-imap:fixture_typed"] } }).invalid).toBe(true);
  expect(directory().call({ name: "fixture_typed", arguments: { n: "7" } })).toHaveProperty("answer");
 });
});
