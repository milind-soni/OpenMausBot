import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acpDiscoveryProblem, AcpDiscoveryRpcError, AcpDiscoveryTimeoutError, DISCOVERY_CLIENT_NAME, discoverAcpModels, discoveryCutShort,
  providerModelTuple, resolveCustomAcpModels,
} from "./custom-model-catalog.ts";
import { classifyDevinError } from "./devin.ts";

const FAKE_ACP_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");

/** Lets a test see a process that reports it would not stop; the real stop still runs. */
const stop = vi.hoisted(() => ({ refuses: false }));
vi.mock("../../procs.ts", async (original) => {
  const procs = await original<typeof import("../../procs.ts")>();
  return { ...procs, killCliTree: async (...args: Parameters<typeof procs.killCliTree>) => (await procs.killCliTree(...args)) && !stop.refuses };
});

const scratch: string[] = [];
afterEach(async () => { vi.useRealTimers(); stop.refuses = false; await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function fake(mode = "normal") {
  const cwd = await mkdtemp(join(tmpdir(), "omb-catalog-test-"));
  scratch.push(cwd);
  const cli = join(cwd, "fake.mjs");
  const dump = join(cwd, "requests.jsonl");
  await writeFile(cli, `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
let current='deep';
const mode=process.env.CATALOG_MODE;
const modelOptions=[{value:'deep',name:'Deep'},{value:'flash',name:'Flash'},{value:'silent',name:'Silent'},{value:'rejected',name:'Rejected'}];
function result(){if(mode==='hostile'||mode==='hostile-default'||mode==='hostile-labels'||mode==='hostile-all'){const options=mode==='hostile-labels'
 ?[{value:'plain-model',name:'Plain'+String.fromCharCode(0x202e)+'Reversed'},{value:'good-model',name:'Good Model'}]
 :mode==='hostile-all'
 ?[{value:'../../.openmausbot',name:'Traversal'},{value:'bad'+String.fromCharCode(0)+'id',name:'Control'},{value:'x'.repeat(500),name:'Long'}]
 :[{value:'../../.openmausbot',name:'Traversal'},{value:'bad'+String.fromCharCode(0)+'id',name:'Control'},{value:'x'.repeat(500),name:'Long'},{value:'ok-model',name:'Fine'+String.fromCharCode(7)+'Name'},{value:'good-model',name:'Good Model'}];
 return {sessionId:'fake-session',configOptions:[{id:'model',type:'select',category:'model',currentValue:mode==='hostile-default'?String.fromCharCode(46,46,92)+String.fromCharCode(46,46,92)+'private':mode==='hostile-all'?'../../.openmausbot':'good-model',options}]};}
 return {sessionId:'fake-session',configOptions:[{id:'model',type:'select',category:'model',currentValue:current,options:modelOptions},...(current==='silent'?[]:[{id:current==='flash'?'thought_level':'reasoning_effort',type:'select',category:'thought_level',currentValue:current==='flash'?'low':'deep~1',options:[{value:current==='flash'?'low':'deep~1',name:current==='flash'?'Low':'Max'}]}])]};}
function emit(value){process.stdout.write(JSON.stringify(value)+'\\n');}
function legacyResult(){const r=result();return {...r,models:{currentModelId:current,availableModels:modelOptions.map(x=>({modelId:x.value,name:x.name}))},configOptions:r.configOptions.filter(x=>x.id!=='model')}}
appendFileSync(process.env.CATALOG_DUMP,JSON.stringify({cwd:process.cwd(),pid:process.pid})+'\\n');
for await(const line of createInterface({input:process.stdin})){
 const msg=JSON.parse(line); appendFileSync(process.env.CATALOG_DUMP,JSON.stringify({cwd:process.cwd(),...msg})+'\\n');
 if(!msg.method)continue;
 if(msg.method==='initialize'){emit({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:1,...(mode==='deletes'?{agentCapabilities:{sessionCapabilities:{delete:{}}}}:{})}});continue;}
 if(msg.method==='session/delete'){emit({jsonrpc:'2.0',id:msg.id,result:{}});continue;}
 if(msg.method==='session/new'){
  if(mode==='exit'){process.exit(3);}
  if(mode==='legacy'){emit({jsonrpc:'2.0',id:msg.id,result:legacyResult()});continue;}
  if(mode==='no-models'){emit({jsonrpc:'2.0',id:msg.id,result:{sessionId:'fake-session'}});continue;}
  if(mode==='flood'){process.stdout.write('x'.repeat(2*1024*1024));continue;}
  emit({jsonrpc:'2.0',id:900,method:'fs/read_text_file',params:{sessionId:'fake-session',path:'/secret'}});
  emit({jsonrpc:'2.0',id:901,method:'session/request_permission',params:{sessionId:'fake-session'}});
  emit({jsonrpc:'2.0',id:msg.id,result:result()});continue;
 }
 if(msg.method==='session/set_model'){current=msg.params.modelId;emit({jsonrpc:'2.0',id:msg.id,result:legacyResult()});continue;}
 if(msg.method==='session/set_config_option'){
  if(msg.params.value==='rejected'){emit({jsonrpc:'2.0',id:msg.id,error:{code:-32602,message:'secret-provider-details'}});continue;}
  if(mode==='stale'&&msg.params.value==='flash'){emit({jsonrpc:'2.0',id:msg.id,result:result()});continue;}
  current=msg.params.value;
  if(mode==='notification'){emit({jsonrpc:'2.0',method:'session/update',params:{sessionId:'fake-session',update:{sessionUpdate:'config_option_update',configOptions:result().configOptions}}});emit({jsonrpc:'2.0',id:msg.id,result:{}});continue;}
  emit({jsonrpc:'2.0',id:msg.id,result:result()});continue;
 }
 emit({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'unexpected method'}});
}
appendFileSync(process.env.CATALOG_DUMP,JSON.stringify({eof:true})+'\\n');
if(mode==='ignore-eof')setInterval(()=>{},1000);`);
  return {
    config: { cli: `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)}` },
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd, CATALOG_MODE: mode, CATALOG_DUMP: dump },
    requests: async () => (await readFile(dump, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>)
      .filter((entry) => entry.pid === undefined && !entry.eof),
    log: async () => (await readFile(dump, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>),
  };
}

describe("custom ACP catalog discovery (isolated fake CLI)", () => {
  it("discovers model-specific variants without prompts, tools, MCP or shared config edits", async () => {
    const fixture = await fake();
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog).toEqual({ default: "agent-default", options: [
      { id: "agent-default", label: "Agent default", custom: true },
      { id: "deep", label: "Deep", custom: true, variants: [{ id: "deep~1", label: "Max" }] },
      { id: "flash", label: "Flash", custom: true, variants: [{ id: "low", label: "Low" }] },
      { id: "silent", label: "Silent", custom: true, variants: [] }, { id: "rejected", label: "Rejected", custom: true },
    ] });
    const requests = await fixture.requests();
    expect(requests.filter((r) => r.method).map((r) => r.method)).toEqual([
      "initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/set_config_option",
    ]);
    expect(requests[0].params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(requests.find((r) => r.method === "session/new")?.params.mcpServers).toEqual([]);
    expect(requests.find((r) => r.id === 900)?.error.code).toBe(-32601);
    expect(requests.find((r) => r.id === 901)?.result.outcome.outcome).toBe("cancelled");
    await expect(readFile(requests[0].cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never attaches the previous model's effort when a switch was not confirmed", async () => {
    const fixture = await fake("stale");
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog.options.find((m) => m.id === "flash")).toEqual({ id: "flash", label: "Flash", custom: true });
  });

  it("accepts a matching fresh config update when the native setter returns an empty result", async () => {
    const fixture = await fake("notification");
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog.options.find((m) => m.id === "flash")?.variants).toEqual([{ id: "low", label: "Low" }]);
  });

  it("discovers legacy catalogs through session/set_model without assuming a config ID", async () => {
    const fixture = await fake("legacy");
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog.options.find((m) => m.id === "flash")?.variants).toEqual([{ id: "low", label: "Low" }]);
    const requests = await fixture.requests();
    expect(requests.filter((r) => r.method === "session/set_model")).toHaveLength(3);
    expect(requests.some((r) => r.method === "session/set_config_option")).toBe(false);
  });

  it("returns a safe failure and cleans up when the native process exits", async () => {
    const fixture = await fake("exit");
    await expect(resolveCustomAcpModels(fixture.env, fixture.config)).rejects.toThrow("closed during model discovery");
    const requests = await fixture.requests();
    await expect(readFile(requests[0].cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails instead of replacing a previous catalog with an empty response", async () => {
    const fixture = await fake("no-models");
    await expect(resolveCustomAcpModels(fixture.env, fixture.config)).rejects.toThrow("did not advertise any models");
  });

  it("hands the agent's session to forgetSession once the process has stopped, and never before", async () => {
    const fixture = await fake();
    const forgetSession = vi.fn(async () => {});
    await discoverAcpModels(fixture.env, fixture.config.cli, [], { forgetSession });
    expect(forgetSession).toHaveBeenCalledOnce();
    const [session] = forgetSession.mock.calls[0] as unknown as [{ sessionId: string; cwd: string; env: unknown }];
    expect(session.sessionId).toBe("fake-session");
    expect(basename(session.cwd)).toMatch(/^omb-acp-models-/);
    // macOS reports the agent's cwd through /private; the folder name is the same either way.
    expect(basename(session.cwd)).toBe(basename((await fixture.requests())[0].cwd));
    expect(session.env).toBe(fixture.env);
    expect((await fixture.requests())[0].params.clientInfo.name).toBe(DISCOVERY_CLIENT_NAME);

    stop.refuses = true;
    const stuck = vi.fn(async () => {});
    await expect(discoverAcpModels(fixture.env, fixture.config.cli, [], { forgetSession: stuck })).rejects.toThrow("could not be stopped");
    expect(stuck).not.toHaveBeenCalled();
  });

  it("deletes its session over ACP when the agent offers session/delete, and then skips forgetSession", async () => {
    const fixture = await fake("deletes");
    const forgetSession = vi.fn(async () => {});
    await discoverAcpModels(fixture.env, fixture.config.cli, [], { forgetSession });
    const deletes = (await fixture.requests()).filter((request) => request.method === "session/delete");
    expect(deletes.map((request) => request.params.sessionId)).toEqual(["fake-session"]);
    expect(forgetSession).not.toHaveBeenCalled();

    const plain = await fake();
    await discoverAcpModels(plain.env, plain.config.cli, []);
    expect((await plain.requests()).some((request) => request.method === "session/delete")).toBe(false);
  });

  it("stops a custom agent at once, and lets an agent asked to exit gracefully read EOF first", async () => {
    const custom = await fake();
    await resolveCustomAcpModels(custom.env, custom.config);
    expect((await custom.log()).some((entry) => entry.eof)).toBe(false);
    const graceful = await fake();
    await discoverAcpModels(graceful.env, graceful.config.cli, [], { exitGraceMs: 10_000 });
    expect((await graceful.log()).some((entry) => entry.eof)).toBe(true);
  });

  it("still stops an agent that ignores EOF, once the grace period is over", async () => {
    const fixture = await fake("ignore-eof");
    await discoverAcpModels(fixture.env, fixture.config.cli, [], { exitGraceMs: 50 });
    const log = await fixture.log();
    expect(log.some((entry) => entry.eof)).toBe(true);
    const pid = log.find((entry) => entry.pid !== undefined)?.pid as number;
    expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);

  it("bounds malformed output and still removes its isolated workspace", async () => {
    const fixture = await fake("flood");
    await expect(resolveCustomAcpModels(fixture.env, fixture.config)).rejects.toThrow("line limit");
    const requests = await fixture.requests();
    await expect(readFile(requests[0].cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("skips discovered entries whose id or label is not a usable slug, and never sends them back to the agent", async () => {
    const fixture = await fake("hostile");
    const catalog = await discoverAcpModels(fixture.env, fixture.config.cli, []);
    expect(catalog.options).toEqual([
      { id: "ok-model", label: "ok-model" },
      { id: "good-model", label: "Good Model", variants: [] },
    ]);
    expect(catalog.default).toBe("good-model");
    const sent = JSON.stringify(await fixture.requests());
    expect(sent).not.toContain("../.openmausbot");
    expect(sent).not.toContain("bad\u0000id");
    expect(sent).not.toContain("x".repeat(500));
  });

  it("never lets an unusable session model become the catalog default", async () => {
    const fixture = await fake("hostile-default");
    const catalog = await discoverAcpModels(fixture.env, fixture.config.cli, []);
    expect(catalog.default).toBe("ok-model");
    expect(catalog.options.map((option) => option.id)).toEqual(["ok-model", "good-model"]);
  });

  it("rejects a custom catalog whose every discovered id was unusable instead of leaving only the default", async () => {
    const fixture = await fake("hostile-all");
    await expect(resolveCustomAcpModels(fixture.env, fixture.config)).rejects.toThrow("did not advertise any usable models");
  });

  it("rejects bidirectional controls and control characters in labels, and falls back to the id", async () => {
    const fixture = await fake("hostile-labels");
    const catalog = await discoverAcpModels(fixture.env, fixture.config.cli, []);
    expect(catalog.options).toEqual([
      { id: "plain-model", label: "plain-model" },
      { id: "good-model", label: "Good Model", variants: [] },
    ]);
  });

  it("reads inline per-model variants via optionVariants without switching models and sanitizes hostile values", async () => {
    const fixture = await fake();
    const catalog = await discoverAcpModels(fixture.env, fixture.config.cli, [], {
      variants: false,
      optionVariants: (option) => option.value === "flash"
        ? [{ id: "low", label: "Low" }, { id: "xhigh", label: "Extra\u202ehigh" }, { id: "bad\u0000id", label: "Bad" }]
        : option.value === "silent"
          ? []
          : undefined,
    });
    expect(catalog.options.find((option) => option.id === "flash")?.variants).toEqual([
      { id: "low", label: "Low" },
      { id: "xhigh", label: "xhigh" },
    ]);
    expect(catalog.options.find((option) => option.id === "silent")?.variants).toEqual([]);
    const requests = await fixture.requests();
    expect(requests.some((request) => request.method === "session/set_config_option")).toBe(false);
  });

  it("normalizes sanitized variants via normalizeVariants after stripping invalid ids", async () => {
    const fixture = await fake();
    const catalog = await discoverAcpModels(fixture.env, fixture.config.cli, [], {
      variants: false,
      optionVariants: (option) => option.value === "flash"
        ? [{ id: "none", label: "None" }, { id: "bad\nvalue", label: "Bad" }]
        : undefined,
      normalizeVariants: (variants) => (variants.length === 1 && variants[0].id === "none" ? [] : variants),
    });
    expect(catalog.options.find((option) => option.id === "flash")?.variants).toEqual([]);
  });

  it("parses canonical provider-tuple model ids including Prime @cf/ and ~ forms while rejecting unsafe or non-canonical encodings", () => {
    expect(providerModelTuple('["prime-inference","PrimeIntellect/INTELLECT-4"]')).toEqual({
      provider: "prime-inference", model: "PrimeIntellect/INTELLECT-4",
    });
    expect(providerModelTuple('["cloudflare-workers-ai","@cf/deepseek-ai/deepseek-v4-flash-0731"]')).toEqual({
      provider: "cloudflare-workers-ai", model: "@cf/deepseek-ai/deepseek-v4-flash-0731",
    });
    expect(providerModelTuple('["openrouter","~anthropic/claude-fable-latest"]')).toEqual({
      provider: "openrouter", model: "~anthropic/claude-fable-latest",
    });
    for (const invalid of [
      "plain-model",
      '["a","b","c"]',
      '[ "prime-inference", "PrimeIntellect/INTELLECT-4" ]',
      '["\\u0061","b"]',
      '["prime-inference","bad\\u0000id"]',
      '["prime-inference","../../.openmausbot"]',
      '["prime-inference","@cf/../escape"]',
      '["prime-inference","@cf/"]',
      '["prime-inference","@other/model"]',
      '["prime-inference","~"]',
      '["prime-inference","~/etc/passwd"]',
      '["prime-inference","~../escape"]',
      '["prime-inference","bad$(rm -rf /)"]',
      '["prime-inference","bad;cmd"]',
      '["prime-inference","-model"]',
      '["-provider","model"]',
    ]) {
      expect(providerModelTuple(invalid), invalid).toBeUndefined();
    }
  });
});

describe("a model list whose per-model effort reads are cut short (shared fake ACP CLI)", () => {
  const MODELS = Array.from({ length: 6 }, (_, index) => `fixture-model-${index}`);
  const EFFORTS = [{ value: "low", name: "Low" }, { value: "high", name: "High" }];
  const env = (extra: Record<string, string>) => ({
    ...process.env, FAKE_ACP_MODELS: MODELS.join(","),
    FAKE_ACP_VARIANTS: JSON.stringify(Object.fromEntries(MODELS.map((model) => [model, { currentValue: "low", options: EFFORTS }]))),
    ...extra,
  });
  // As Devin's driver reads it: its own default first, then each model with the efforts it offers.
  const DEVIN_LIKE = { passthrough: { id: "agent-default", label: "Default" }, variantLimit: 128, maxModels: 4096 };
  const withEfforts = (catalog: { options: Array<{ id: string; variants?: unknown[] }> }) =>
    catalog.options.filter((option) => option.variants?.length).map((option) => option.id);
  /** Reads the list from an agent that never answers the switch to MODELS[held], and once it has that request moves the
   * clock on five seconds. The session opens on MODELS[0], so that is its switch number `held`. */
  const readHeldAt = async (held: number, limit: { timeoutMs: number } | { requestTimeoutMs: number }) => {
    const dir = await mkdtemp(join(tmpdir(), "omb-catalog-held-"));
    scratch.push(dir);
    const requests = join(dir, "requests.jsonl");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const read = discoverAcpModels(env({ FAKE_ACP_HANG_ON_MODEL: MODELS[held], FAKE_ACP_RPC_APPEND_FILE: requests }), FAKE_ACP_CLI, [], { ...DEVIN_LIKE, ...limit });
    void read.catch(() => {});
    await vi.waitFor(async () => expect((await readFile(requests, "utf8")).match(/"session\/set_config_option"/g)).toHaveLength(held), 15_000);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    return read;
  };

  it("keeps every listed model when the whole read runs out of time, with efforts only for the models it reached", async () => {
    const catalog = await readHeldAt(3, { timeoutMs: 5_000 });
    expect(catalog.default).toBe("agent-default");
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", ...MODELS]);
    expect(withEfforts(catalog)).toEqual(MODELS.slice(0, 3));
    expect(catalog.options.find((option) => option.id === MODELS[1])?.variants).toEqual([{ id: "low", label: "Low" }, { id: "high", label: "High" }]);
    expect(discoveryCutShort(catalog)).toBe(true);
  }, 20_000);

  it("keeps every listed model, and reads the rest, when one switch takes longer than a request may", async () => {
    const catalog = await readHeldAt(2, { requestTimeoutMs: 5_000 });
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", ...MODELS]);
    expect(withEfforts(catalog)).toEqual(MODELS.filter((model) => model !== MODELS[2]));
    expect(discoveryCutShort(catalog)).toBe(true);
  }, 20_000);

  it("keeps every listed model when the agent exits partway through the switches", async () => {
    const catalog = await discoverAcpModels(env({ FAKE_ACP_EXIT_ON_MODEL: MODELS[3] }), FAKE_ACP_CLI, [], DEVIN_LIKE);
    expect(catalog.options.map((option) => option.id)).toEqual(["agent-default", ...MODELS]);
    expect(withEfforts(catalog)).toEqual(MODELS.slice(0, 3));
    expect(discoveryCutShort(catalog)).toBe(true);
  });

  it("marks nothing when every switch answered, or when a model was refused", async () => {
    const catalog = await discoverAcpModels(env({}), FAKE_ACP_CLI, [], DEVIN_LIKE);
    expect(withEfforts(catalog)).toEqual(MODELS);
    expect(discoveryCutShort(catalog)).toBe(false);
    const fixture = await fake();
    const refused = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(discoveryCutShort(refused)).toBe(false);
  });

  it("still fails when time runs out before the agent has listed its models, and names it a timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omb-catalog-silent-"));
    scratch.push(dir);
    const cli = join(dir, "silent.mjs");
    await writeFile(cli, "process.stdin.resume();\n");
    const error = await discoverAcpModels(process.env, `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)}`, [], { requestTimeoutMs: 500 })
      .then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(AcpDiscoveryTimeoutError);
    expect(acpDiscoveryProblem(error)).toBe("timedOut");
  }, 20_000);

  it("names a refused sign-in only when the engine's own classifier reads it as one", () => {
    const loggedOut = new AcpDiscoveryRpcError(-32000, "Please log in to use Devin. Use `/login` to authenticate again.");
    expect(acpDiscoveryProblem(loggedOut, classifyDevinError)).toBe("signedOut");
    expect(acpDiscoveryProblem(loggedOut)).toBe("failed");
    expect(acpDiscoveryProblem(new AcpDiscoveryRpcError(-32603, "Internal error"), classifyDevinError)).toBe("failed");
    expect(acpDiscoveryProblem(new Error("ACP agent closed during model discovery."), classifyDevinError)).toBe("failed");
  });
});
