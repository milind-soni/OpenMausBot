import { execFileSync } from "node:child_process";
import { ProviderRegistry } from "./harness/registry.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { describe, expect, it, vi } from "vitest";
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";
import { discoveryPilotAdmission, PILOT_ENV, pilotChildEnvironment, withDiscoveryPilot } from "./discovery-pilot.ts";
const now = 1_000_000;
const turn = { botId: "traveler", threadId: "fresh" };
const env = () => ({ OMB_ANTIGRAVITY_TOOL_DISCOVERY: "1", OMB_DISCOVERY_BOUNDARY: "1", OMB_DISCOVERY_ARGUMENTS_JSON: "1",
  [PILOT_ENV]: JSON.stringify({ ...turn, expiresAt: now + 1000 }) });
describe("bounded discovery pilot admission", () => {
  it("preserves inactive instances and other drivers", () => {
    expect(() => discoveryPilotAdmission("antigravityAgent", {}, turn, now)).not.toThrow();
    expect(() => discoveryPilotAdmission("codex", env(), turn, now)).not.toThrow();
  });
  it("allows exactly the intended bot and thread", () => {
    expect(() => discoveryPilotAdmission("antigravityAgent", env(), turn, now)).not.toThrow();
    for (const wrong of [{...turn, botId:"other"}, {...turn, threadId:"old"}, {threadId:"fresh"}])
      expect(() => discoveryPilotAdmission("antigravityAgent", env(), wrong, now)).toThrow();
  });
  it("fails closed on absent, partial, corrupt, expired and oversized policies", () => {
    const cases = [{...env(), [PILOT_ENV]:undefined}, {...env(), OMB_DISCOVERY_BOUNDARY:"0"}, {...env(), OMB_DISCOVERY_ARGUMENTS_JSON:"0"},
      {...env(), OMB_ANTIGRAVITY_TOOL_DISCOVERY:"0"}, {...env(), [PILOT_ENV]:"{"},
      {...env(), [PILOT_ENV]:JSON.stringify({...turn,expiresAt:now})},
      {...env(), [PILOT_ENV]:JSON.stringify({...turn,expiresAt:now+3_600_001})},
      {...env(), [PILOT_ENV]:JSON.stringify({...turn,expiresAt:now+1000,extra:true})}];
    for (const e of cases) expect(() => discoveryPilotAdmission("antigravityAgent",e,turn,now)).toThrow();
  });
  it("keeps the marker out of child environments without mutating policy", () => {
    const e=env(), c=pilotChildEnvironment(e); expect(c[PILOT_ENV]).toBeUndefined(); expect(e[PILOT_ENV]).toBeDefined();
    expect(c.OMB_DISCOVERY_ARGUMENTS_JSON).toBe("1");
  });
  it("blocks concurrent turns and prestarts before any backend dispatch, never retries", async () => {
    const send=vi.fn(async()=>({turnId:"one"})), start=vi.fn(async()=>true);
    const e={...env(), [PILOT_ENV]:JSON.stringify({...turn,expiresAt:Date.now()+10_000})};
    const instance={driverKind:"antigravityAgent",adapter:{sendTurn:send,prestart:{start}}} as unknown as ProviderInstance;
    withDiscoveryPilot(instance,e); e[PILOT_ENV]="{}";
    const bad={...turn,botId:"other"} as SendTurnInput;
    const results=await Promise.allSettled([instance.adapter.sendTurn(bad),instance.adapter.sendTurn(bad),instance.adapter.prestart!.start(bad)]);
    expect(results.every(r=>r.status==="rejected")).toBe(true);expect(send).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();
    await instance.adapter.sendTurn(turn as SendTurnInput);expect(send).toHaveBeenCalledTimes(1);
    await instance.adapter.prestart!.start(turn as SendTurnInput);expect(start).toHaveBeenCalledTimes(1);
  });
});

it("enforces pilot policy through the registry and excludes its marker from a real child process", async () => {
  const fake=makeFakeDriver({kind:"antigravityAgent"}), create=fake.driver.create;
  let childSawMarker="";
  fake.driver.create=async input=>{
    childSawMarker=execFileSync(process.execPath,["-e",`process.stdout.write(String(Object.hasOwn(process.env,"${PILOT_ENV}")))`],{env:input.environment,encoding:"utf8"});
    return create(input);
  };
  const registry=new ProviderRegistry([fake.driver]);
  await registry.load({original:{driver:"antigravityAgent",environment:{...env(),[PILOT_ENV]:JSON.stringify({...turn,expiresAt:Date.now()+30_000})}}});
  expect(childSawMarker).toBe("false");
  const live=registry.get("original")!;
  await expect(live.adapter.sendTurn({...turn,botId:"other"} as SendTurnInput)).rejects.toThrow("pilot admission refused");
  await expect(live.adapter.sendTurn({...turn,text:"fixture"} as SendTurnInput)).resolves.toMatchObject({turnId:"fake-turn"});
});
