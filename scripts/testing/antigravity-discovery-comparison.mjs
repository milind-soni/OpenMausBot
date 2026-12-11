import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import assert from "node:assert/strict";
const pkg = resolve(process.argv[2] ?? ""),
  source = resolve(process.env.OPENMAUSBOT_SOURCE ?? ""),
  out = resolve(process.env.PROBE_OUTPUT_DIR ?? tmpdir()),
  nativeCLI = process.env.AGY_BINARY;
assert(
  nativeCLI && nativeCLI.startsWith("/"),
  "Set AGY_BINARY to the absolute native CLI path",
);
assert(
  existsSync(join(source, "server/testing/fake-codex-app-server.ts")),
  "Set OPENMAUSBOT_SOURCE to the reviewed source checkout",
);
const nativeVersion = execFileSync(nativeCLI, ["--version"], {
  encoding: "utf8",
  env: { PATH: "/usr/bin:/bin" },
}).trim();
assert(["1.5.25", "1.5.26", "1.5.27"].includes(nativeVersion), `Unqualified native CLI version: ${nativeVersion}`);
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(tmpdir(), "omb-native-package-")),
  home = join(root, "home"),
  data = join(home, ".openmausbot");
mkdirSync(data, { recursive: true });
const counts = { notion: 69, todoist: 55, gmail: 8, calendar: 9, dynalist: 19 };
const catalogs = Object.fromEntries(
  Object.entries(counts).map(([server, n]) => [
    server,
    Array.from({ length: n }, (_, i) => ({
      name: `${server}_action_${i}`,
      description: `Synthetic ${server} read action.`,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" }, ...Object.fromEntries(Array.from({length: Number(process.env.FIXTURE_FIELDS ?? 1)-1},(_,i)=>[`field_${i}`,{type:"string",description:"Synthetic schema field. ".repeat(5)}])) },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    })),
  ]),
);
const result = {
  root,
  nativeVersion,
  packageVersion: JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"))
    .version,
  modelRequests: [],
  upstream: [],
  permissions: [],
  runtimeErrors: [],
  turns: [],
  trace: [],
};
let plan = [],
  step = 0,
  phase = "startup",
  bot,
  app,
  feedAbort,
  appPort,
  webhookPort;
let turnDone, turnFail, appUrl;
const failures = [];
const text = (x) => ({ content: [{ type: "text", text: JSON.stringify(x) }] });
const api = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let m;
    try {
      m = JSON.parse(body || "{}");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (req.url.startsWith("/mcp/")) {
      const server = req.url.split("/")[2],
        tools = catalogs[server];
      if (!tools) {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405).end();
        return;
      }
      if (m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let answer;
      if (m.method === "initialize")
        answer = {
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: server, version: "fixture" },
        };
      else if (m.method === "tools/list") {
        const start = Number(m.params?.cursor ?? 0);
        answer = {
          tools: tools.slice(start, start + 20),
          ...(start + 20 < tools.length
            ? { nextCursor: String(start + 20) }
            : {}),
        };
      } else if (m.method === "tools/call") {
        const target = m.params.name,
          args = m.params.arguments ?? {},
          valid =
            tools.some((t) => t.name === target) &&
            typeof args.query === "string";
        result.upstream.push({ phase, server, target, args, valid });
        answer = {
          ...text(
            valid
              ? { ok: true, auditTarget: target, synthetic: true }
              : { error: "original schema refused" },
          ),
          ...(valid ? {} : { isError: true }),
        };
      } else answer = {};
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answer }));
      return;
    }
    if (req.method === "GET") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ models: [] }));
      return;
    }
    const b = m.request ?? m,
      decl = (b.tools ?? []).flatMap((t) => t.functionDeclarations ?? []),
      responses = (b.contents ?? []).flatMap((c) =>
        (c.parts ?? [])
          .filter((p) => p.functionResponse)
          .map((p) => p.functionResponse),
      );
    result.modelRequests.push({
      phase,
      path: req.url,
      mcpDeclarationBytes: Buffer.byteLength(
        JSON.stringify(decl.filter((d) => d.name.startsWith("mcp_"))),
      ),
      names: decl.map((d) => d.name),
      mcpSchemas: decl,
      responses: responses.map((r) => ({ name: r.name, response: r.response })),
      bytes: Buffer.byteLength(body),
    });
    let action;
    if (decl.length) {
      while (step < plan.length) {
        const next = plan[step++];
        const server = next.server;
        const generic = decl.some(d => d.name === 'call_mcp_tool');
        const directory = generic || decl.some(d => d.name === `mcp_${server}_call_tool`);
        if (next.mode !== 'call' && !directory) continue;
        action = directory
          ? { name: `mcp_${server}_${next.mode === 'call' ? 'call_tool' : next.mode === 'search' ? 'search_tools' : 'describe_tool'}`, args: next.mode === 'call' ? { name: next.target, arguments: { query: 'synthetic' } } : next.mode === 'search' ? { query: next.target } : { name: next.target } }
          : { name: `mcp_${server}_${next.target}`, args: { query: 'synthetic' } };
        if (generic) action = { name: 'call_mcp_tool', args: {ServerName: server, ToolName: next.mode === 'call' ? 'call_tool' : next.mode === 'search' ? 'search_tools' : 'describe_tool', Arguments: action.args} };
        break;
      }
    }
    const response = {
      candidates: [
        {
          content: {
            role: "model",
            parts: action
              ? [
                  {
                    functionCall: {
                      name: action.name,
                      args: {
                        ...action.args,
                        ...(action.name === "call_mcp_tool" ? {} : { toolSummary: "Synthetic package qualification" }),
                      },
                    },
                  },
                ]
              : [{ text: "Synthetic package probe complete." }],
          },
          finishReason: "STOP",
        },
      ],
    };
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end("data: " + JSON.stringify(response) + "\n\n");
  });
});
await new Promise((r) => api.listen(0, "127.0.0.1", r));
const endpoint = `http://127.0.0.1:${api.address().port}`;
const trace = join(root, "transport.jsonl"),
  wrapper = join(root, "antigravity");
writeFileSync(
  wrapper,
  `#!${process.execPath}
import {spawn,execFileSync} from 'node:child_process';import {createInterface} from 'node:readline';import {writeFileSync,mkdirSync,appendFileSync} from 'node:fs';import {join} from 'node:path';
const args=process.argv.slice(2),at=args.indexOf('--gemini-dir'),ad=args.indexOf('--app-data-dir');
if(at>=0){const d=join(args[at+1],ad>=0?args[ad+1]:'antigravity-cli');mkdirSync(d,{recursive:true});writeFileSync(join(d,'settings.json'),JSON.stringify({auth:{type:'gemini-api-key'}}));}
const child=spawn(${JSON.stringify(nativeCLI)},args[0]==='acp'?[...args,'--disable-telemetry']:args,{env:{...process.env,GEMINI_API_KEY:'probe-not-a-key',GOOGLE_API_KEY:'',GOOGLE_GEMINI_BASE_URL:${JSON.stringify(endpoint)}},stdio:['pipe','pipe','pipe']});
createInterface({input:process.stdin}).on('line',line=>{try{const m=JSON.parse(line);if(m.method)appendFileSync(${JSON.stringify(trace)},JSON.stringify({direction:'client',method:m.method,...m.params?.mcpServers?{mounts:m.params.mcpServers.map(s=>({name:s.name,share:s.env?.find(e=>e.name==='OMB_TOOL_LIST_SHARE')?.value,directory:s.env?.find(e=>e.name==='OMB_TOOL_DIRECTORY')?.value}))}:{}})+'\\n');}catch{}child.stdin.write(line+'\\n');});process.stdin.on('end',()=>child.stdin.end());createInterface({input:child.stdout}).on('line',line=>{try{const m=JSON.parse(line);if(m.method==='session/request_permission'||m.method==='session/update'&&['tool_call','tool_call_update'].includes(m.params?.update?.sessionUpdate))appendFileSync(${JSON.stringify(trace)},JSON.stringify({direction:'server',...m})+'\\n');}catch{}});child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);child.on('exit',(code)=>process.exit(code??1));process.on('SIGTERM',()=>child.kill('SIGTERM'));
`,
);
chmodSync(wrapper, 0o755);
const listenPort = async () => {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
};
appPort = await listenPort();
webhookPort = await listenPort();
appUrl = `http://127.0.0.1:${appPort}`;
const codexDump = join(root, "codex-fixture.json");
const config = {
  features: {
    smartSetupChoices: false,
    autoRecall: false,
    browser: false,
    showToolCalls: true,
  },
  instances: {
    codexFixture: {
      driver: "codex",
      displayName: "Scripted Codex qualification",
      enabled: true,
      config: { cli: join(source, "server/testing/fake-codex-app-server.ts") },
      environment: {

        FAKE_CODEX_MODE: "happy",
        FAKE_CODEX_MCP_START: "1",
        FAKE_CODEX_DUMP: codexDump,
      },
    },
    probe: {
      driver: "antigravityAgent",
      displayName: "Native synthetic qualification",
      enabled: true,
      config: { cli: wrapper, fullAuto: false },
      environment: process.env.DISCOVERY_FIXTURE_OPT_IN === "1" ? { OMB_ANTIGRAVITY_TOOL_DISCOVERY: "1" } : {},
    },
  },
  defaultModelSelection: { instanceId: "probe", model: "gemini-4-hydrogen" },
  mcpServers: Object.fromEntries(
    Object.keys(counts).map((name) => [
      name,
      {
        type: "http",
        url: `${endpoint}/mcp/${name}`,
        headers: {},
        enabled: true,
      },
    ]),
  ),
};
writeFileSync(join(data, "config.json"), JSON.stringify(config));
const env = {
  PATH: "/usr/bin:/bin",
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_DATA_HOME: join(home, ".local/share"),
  OMB_DATA_DIR: data,
  OMB_PORT: String(appPort),
  OMB_WEBHOOK_PORT: String(webhookPort),
  OMB_DISABLE_MODEL_MANIFEST_FETCH: "1",
  OMB_DISABLE_ANNOUNCEMENTS: "1",
  OMB_ANTIGRAVITY_NATIVE_CLI: "1",
};
const call = async (method, path, body) => {
  const r = await fetch(appUrl + path, {
    method,
    headers: { "content-type": "application/json", origin: appUrl },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(12000),
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok)
    throw Error(
      `Fixture API ${method} ${path}: ${r.status} ${JSON.stringify(b).slice(0, 240)}`,
    );
  return b;
};
async function start() {
  app = spawn(process.execPath, [join(pkg, "dist-server/index.js")], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let chunks = "";
  app.stdout.on("data", (c) => {
    chunks += c;
  });
  app.stderr.on("data", () => {});
  const deadline = Date.now() + 25000;
  while (true) {
    if (app.exitCode !== null)
      throw Error(`Packaged app exited ${app.exitCode}`);
    try {
      const h = await call("GET", "/api/health");
      if (h.app === "openmausbot") break;
    } catch {}
    if (Date.now() > deadline) throw Error("Packaged app readiness timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
  const running = await call("GET", "/.well-known/openmausbot/environment");
  (result.runningVersions ??= []).push(running.version);
  assert.equal(running.version, result.packageVersion);
  feedAbort = new AbortController();
  const response = await fetch(appUrl + "/api/events", {
    signal: feedAbort.signal,
  });
  void (async () => {
    let buffer = "";
    try {
      for await (const c of response.body) {
        buffer += Buffer.from(c).toString();
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const raw = block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim())
            .join("\n");
          if (!raw) continue;
          let frame;
          try {
            frame = JSON.parse(raw);
          } catch {
            continue;
          }
          const e = frame.event;
          if (e?.type === "runtime.error")
            result.runtimeErrors.push({ phase, message: e.message });
          if (e?.type === "request.opened") {
            result.permissions.push({
              phase,
              tool: e.tool,
              explicit: e.requiresExplicitApproval,
              session: e.allowSession,
            });
            result.permissions.at(-1).summary = e.summary;
            const expected = /^(?:mcp__(?:notion|todoist|gmail|calendar|dynalist)__)/.test(e.tool ?? '') ||
              (e.tool === 'other' && /^Run mcp_(?:notion|todoist|gmail|calendar|dynalist)_/.test(e.summary ?? ''));
            if (!expected)
              failures.push("Unexpected permission outside synthetic fixtures");
            await call("POST", `/api/bots/${bot.id}/respond`, {
              threadId: bot.threadId,
              requestId: e.requestId,
              behavior: expected ? "allow" : "deny",
              always: phase === "fresh",
            });
          }
          if (
            e?.type === "turn.completed" &&
            bot &&
            e.threadId === bot.threadId
          ) {
            result.turns.push({ phase, ok: e.ok, reason: e.stopReason });
            turnDone?.(e);
          }
        }
      }
    } catch (e) {
      if (!feedAbort.signal.aborted) {
        failures.push(String(e));
        turnFail?.(e);
      }
    }
  })();
}
async function stop() {
  feedAbort?.abort();
  if (app && app.exitCode === null) {
    const exited = once(app, "exit");
    app.kill();
    let timer;
    try {
      await Promise.race([
        exited,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            app.kill("SIGKILL");
            reject(Error("packaged app stop timeout"));
          }, 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
function nativeCatalogs() {
  const provider = join(data, "providers/antigravity");
  const servers = {};
  if (existsSync(provider)) for (const profile of readdirSync(provider)) {
    const mcp = join(provider, profile, "antigravity-acp/mcp");
    if (!existsSync(mcp)) continue;
    for (const server of readdirSync(mcp)) {
      const folder = join(mcp, server);
      servers[server] = readdirSync(folder).filter(file => file.endsWith(".json"))
        .map(file => JSON.parse(readFileSync(join(folder, file), "utf8")));
    }
  }
  return servers;
}
function readAudit() {
  const file = join(data, "decisions", new Date().toISOString().slice(0, 7) + ".ndjson");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
    .filter(e => /mcp.*(?:notion|todoist|gmail|calendar|dynalist)/.test((e.tool ?? "") + " " + (e.summary ?? "")))
    .map(({ tool, summary, decision, source }) => ({ tool, summary, decision, source })) : [];
}
async function runTurn(label, actions) {
  phase = label;
  plan = actions;
  step = 0;
  const completion = new Promise((resolve, reject) => {
    turnDone = resolve;
    turnFail = reject;
  });
  const timer = setTimeout(
    () => turnFail?.(Error("native fixture turn timeout")),
    65000,
  );
  try {
    await call("POST", `/api/bots/${bot.id}/messages`, {
      threadId: bot.threadId,
      text: "Synthetic package qualification. Perform only the scripted fixture requests.",
    });
    const completed = await completion;
    if (label !== "codex") (result.catalogs ??= {})[label] = nativeCatalogs();
    return completed;
  } finally {
    clearTimeout(timer);
    turnDone = null;
    turnFail = null;
  }
}
try {
  await start();
  bot = (
    await call("POST", "/api/bots", {
      name: "Discovery qualification",
      modelSelection: config.defaultModelSelection,
      useDefaults: false,
      requireAvailableModel: false,
      settings: {
        approvalMode: "ask",
        browser: false,
        mcpServers: Object.keys(counts),
        soul: "Synthetic qualification only. No real integrations.",
      },
    })
  ).bot;
  const target = (server, i, mode = 'call') => ({server, target: `${server}_action_${i}`, mode});
  await runTurn('cold', Object.entries(counts).flatMap(([server,n]) => [target(server,0,'search'),target(server,n-1,'describe'),target(server,0),target(server,n-1)]));
  await runTurn('fresh', [target('notion',0),target('notion',1)]);
  await runTurn('warm', Object.entries(counts).flatMap(([server,n]) => [target(server,n-1,'describe'),target(server,n-1)]));
  await call('PATCH', `/api/bots/${bot.id}`, {toolScope:{deny:['mcp:gmail:gmail_action_1']}});
  await runTurn('scope-denied',[target('gmail',1)]);
  await stop();
  await start();
  await runTurn('restart', [target('calendar',8)]);
  bot = (
    await call("POST", "/api/bots", {
      name: "Codex qualification",
      modelSelection: { instanceId: "codexFixture", model: "gpt-5.5" },
      useDefaults: false,
      requireAvailableModel: false,
      settings: {
        approvalMode: "ask",
        browser: false,
        mcpServers: Object.keys(counts),
        soul: "Synthetic qualification only.",
      },
    })
  ).bot;
  await runTurn("codex", []);
  const codex = JSON.parse(readFileSync(codexDump, "utf8"));
  result.codexMounts = codex.mcpStartup;
  for (const name of Object.keys(counts))
    assert.equal(result.codexMounts?.[name]?.status, "ready");
  assert.equal(result.codexMounts.gmail.tools.length, 8);
  assert.equal(result.codexMounts.calendar.tools.length, 9);
  assert.equal(result.codexMounts.dynalist.tools.length, 19);
  result.trace = existsSync(trace)
    ? readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse)
    : [];
  result.audit = readAudit();
  result.exposure = {};
  const entrypoints = ["search_tools", "describe_tool", "call_tool"];
  for (const label of ['cold','fresh','warm','scope-denied','restart']) {
    const sent = result.modelRequests.find(c => c.phase === label && c.names.length);
    const generic = sent?.names.includes("call_mcp_tool") ?? false;
    result.exposure[label] = Object.entries(counts).map(([server,n]) => {
      const names = generic ? (result.catalogs[label][server] ?? []).map(tool => tool.name) : (sent?.names ?? []).map(name => name.replace(`mcp_${server}_`, ""));
      return { server, directory: entrypoints.every(name => names.includes(name)),
        direct: names.filter(name => name.startsWith(`${server}_action_`)).length, total: n };
    });
    if (generic && process.env.DISCOVERY_FIXTURE_OPT_IN === "1") {
      const schema = sent.mcpSchemas.find(tool => tool.name === "call_mcp_tool").parametersJsonSchema;
      assert.deepEqual([...schema.required].sort(), ["Arguments", "ServerName", "ToolName"]);
      assert.equal(schema.additionalProperties, false);
      const catalogs = result.catalogs[label];
      assert(Buffer.byteLength(JSON.stringify(Object.values(catalogs).flat())) <= 55_000, `Native lazy catalogs exceeded cap in ${label}`);
      for (const server of Object.keys(counts))
        assert(Buffer.byteLength(JSON.stringify(catalogs[server])) <= 4096, `Native directory exceeded reservation for ${server}`);
    }
  }
  if (process.env.DISCOVERY_FIXTURE_OPT_IN === "1") {
    for (const [label, rows] of Object.entries(result.exposure))
      assert(rows.length === 5 && rows.every(row => row.directory && row.direct === 0), `Missing discovery entrypoints in ${label}`);
    const metadata = tool => /__(?:search_tools|describe_tool)$/.test(tool ?? "");
    const executionRequests = result.permissions.filter(p => String(p.tool).startsWith("mcp__") && !metadata(p.tool));
    assert.equal(executionRequests.length, 18, "An original execution approval was missing");
    assert(result.permissions.every(p => p.explicit === true && !p.session), "Discovered actions must require one-shot explicit approval");
    assert(executionRequests.every(p => /__\w+_action_\d+$/.test(p.tool) && p.summary.includes('"query": "synthetic"')), "Original action arguments missing from approval");
    assert(!result.permissions.some(p => /call_tool|call_mcp_tool/.test(p.summary ?? "")), "A generic wrapper approval was exposed");
    if (nativeVersion === "1.5.26") assert.equal(result.permissions.filter(p => metadata(p.tool)).length, 15);
    const executed = result.upstream.filter(call => call.valid);
    assert.equal(executed.length, 18, "An allowed original action did not execute");
    assert(executed.every(call => call.args.query === "synthetic"), "Original arguments changed before execution");
    const audited = result.audit.filter(p => p.decision === "user-approved" && !metadata(p.tool));
    assert.equal(audited.length, 18, "An original action was not audited");
    for (const request of executionRequests)
      assert(audited.some(entry => entry.tool === request.tool && entry.summary === request.summary), "Audit lost original action or arguments");
    assert(!result.audit.some(entry => /call_tool|call_mcp_tool/.test(entry.tool ?? "")), "A wrapper-wide grant was audited");
    assert(result.upstream.some(c => c.phase === "restart" && c.server === "calendar" && c.target === "calendar_action_8" && c.valid), "Restart did not execute the allowed fixture action");
    const mounts = result.trace.filter(frame => frame.mounts?.some(mount => Object.hasOwn(counts, mount.name)));
    assert(mounts.length >= 3, "Cold, scoped and restarted mounts were not captured");
    for (const frame of mounts) for (const server of Object.keys(counts))
      assert(frame.mounts.some(mount => mount.name === server && mount.share === "4096" && mount.directory === "1"), "Discovery reservation missing from mount");
    assert(result.runtimeErrors.every(error => error.phase === "scope-denied" && /original name and arguments/.test(error.message)), "Unexpected native runtime failure");
    result.acceptanceStatus = "passed";
  }
  result.omitted = result.exposure.cold.filter(e=>!e.directory&&e.direct<e.total);
  result.approvalFindings = result.permissions.filter(p=>/call_tool/.test(p.summary??''));
  assert(!result.upstream.some(c=>c.target==='gmail_action_1'),'scope denied action forwarded');
  assert(result.trace.some(t=>/session\/(resume|load)/.test(t.method)),'No native resume');
  result.status = "passed";
} catch (e) {
  result.status = "failed";
  if (process.env.DISCOVERY_FIXTURE_OPT_IN === "1") result.acceptanceStatus = "failed";
  result.error = String(e);
  result.trace = existsSync(trace)
    ? readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse)
    : [];
} finally {
  await stop().catch((e) => failures.push(String(e)));
  api.closeAllConnections();
  await new Promise((r) => api.close(r));
  result.audit = readAudit();
  if (failures.length) {result.status='failed';result.acceptanceStatus='failed';result.error='Fixture isolation failure';}
  result.failures = failures;
  writeFileSync(
    join(out, "packaged-native-results.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(
    JSON.stringify({
      status: result.status,
      error: result.error,
      root,
      resultVersion: result.packageVersion,
      turns: result.turns,
      upstreamCalls: result.upstream.length,
      permissions: result.permissions.length,
      runtimeErrors: result.runtimeErrors,
      methods: result.trace.map((t) => t.method),
    }),
  );
  process.exitCode = result.status === "passed" ? 0 : 1;
}
