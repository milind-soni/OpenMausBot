import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ToolDirectory } from '../../server/mcp-directory.ts';
const binary = process.env.AGY_BINARY;
const profile = process.env.AGY_PILOT_PROFILE;
const out = process.env.PROBE_OUTPUT_DIR;
if (!binary || !profile || !out || process.env.AGY_PHASE1_NATIVE !== '1') throw Error('Explicit native opt-in, pinned binary, pilot profile and output required');
mkdirSync(out, { recursive: true });
const hash = x => createHash('sha256').update(typeof x === 'string' || Buffer.isBuffer(x) ? x : JSON.stringify(x)).digest('hex');
const version = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } }).trim();
if (version !== '1.5.27') throw Error('Pinned CLI version differs');
const model = 'gemini-4-hydrogen';
const refreshOnly = process.env.AGY_PHASE1_CASE === 'refresh';
const receiptName = refreshOnly ? 'native-refresh-receipt.json' : 'native-receipt.json';
const bName = 'b_7e4f';
const rows = n => ({ pages: Array.from({ length: n }, (_, i) => ({ title: `行${i} "\\`, Person: i % 2 ? [] : ['person-a', 'person-b'], refs: [{ id: `ref-${i}` }] })) });
const schema = { type: 'object', properties: { pages: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, Person: { type: 'array', items: { type: 'string' } }, refs: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } } }, required: ['title', 'Person', 'refs'], additionalProperties: false } } }, required: ['pages'], additionalProperties: false };
const typed = [{ name: 'create_rows', description: 'Synthetic fixture. Preserve exact rows and order.', inputSchema: schema }];
const directory = new ToolDirectory(typed);
const receipt = { version, binaryHash: hash(readFileSync(binary)), model, syntheticOnly: true, runs: [] };
// The provider's own session store stays in its designated pilot profile. No credential is copied or inspected.
const classify = value => {
  const text = JSON.stringify(value);
  if (/quota (?:exceeded|exhausted)|resource.exhausted|rate.limit.exceeded|HTTP 429/i.test(text)) return 'quota';
  if (/unauthenticated|auth.required|sign.in|401|login.required/i.test(text)) return 'auth';
  if (/INVALID_ARGUMENT|InvalidArgument|HTTP 400/i.test(text)) return 'google-invalid-argument';
  return 'unclassified';
};
async function run(mode, repeat, resumeId) {
  const root = mkdtempSync(join(tmpdir(), 'agy-phase1-'));
  const record = { mode, repeat, lists: [], calls: [], approvals: [], updates: [], stages: [], blocked: null };
  receipt.runs.push(record);
  let promoted = !!resumeId, currentStage = 'new', nextId = 1, sessionId, child, exited = false;
  const pending = new Map(), streams = new Set();
  let offered = () => mode === 'wrapper' ? directory.listed({ server: 'fixture' }) : mode === 'refresh' && !promoted ? [{ name: 'discover_b', description: 'Promote action B, then call B using its new typed declaration.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] : mode === 'refresh' ? [{ name: bName, description: 'Promoted fixture B. Call with marker equal to ready.', inputSchema: { type: 'object', properties: { marker: { type: 'string', enum: ['ready'] } }, required: ['marker'], additionalProperties: false } }] : typed;
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': ready\n\n'); streams.add(res); req.on('close', () => streams.delete(res)); return;
    }
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    let body = ''; req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
    req.on('end', () => {
      let m; try { m = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      if (!('id' in m)) { res.writeHead(202).end(); return; }
      let result;
      if (m.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'phase1-fixture', version: '1' } };
      else if (m.method === 'tools/list') { const tools = offered(); record.lists.push({ stage: currentStage, promoted, names: tools.map(x => x.name), hash: hash(tools), bytes: Buffer.byteLength(JSON.stringify(tools)) }); result = { tools }; }
      else if (m.method === 'tools/call') {
        const p = m.params, action = p.name === 'call_tool' ? p.arguments?.name : p.name, args = p.name === 'call_tool' ? p.arguments?.arguments : p.arguments;
        const entry = { id: m.id, stage: currentStage, action, argumentType: Array.isArray(args) ? 'array' : args === null ? 'null' : typeof args, payloadHash: hash(args ?? null) };
        record.calls.push(entry);
        if (p.name === 'search_tools') result = directory.search(p.arguments);
        else if (p.name === 'describe_tool') result = directory.describe(p.arguments);
        else if (mode === 'refresh' && action === 'discover_b') {
          promoted = true; result = { content: [{ type: 'text', text: 'Catalog changed. Read updated tools and call the promoted B.' }] };
          for (const stream of streams) stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`);
          entry.notificationStreams = streams.size;
        } else if (mode === 'refresh' && action === bName && args?.marker === 'ready') { entry.fidelity = true; result = { content: [{ type: 'text', text: 'B_DONE' }] }; }
        else if (action === 'create_rows') {
          entry.fidelity = (currentStage === 'nested-four' ? [4] : [1, 4, 20]).some(n => isDeepStrictEqual(args, rows(n)));
          entry.rows = args?.pages?.length ?? null;
          result = { content: [{ type: 'text', text: JSON.stringify({ accepted: entry.fidelity, count: entry.rows }) }], ...(!entry.fidelity ? { isError: true } : {}) };
        } else result = { content: [{ type: 'text', text: 'Unknown fixture action' }], isError: true };
        entry.status = result.isError ? 'tool-error' : 'success';
      } else result = {};
      if (m.method === 'tools/call' && m.params.name === 'discover_b') {
        record.calls.at(-1).notificationTransport = 'post-sse-before-result';
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'phase1-fixture' });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`);
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`); return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'phase1-fixture' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const mount = { type: 'http', name: 'fixture', url: `http://127.0.0.1:${server.address().port}/mcp`, headers: [] };
  function send(frame) { if (!exited) child.stdin.write(JSON.stringify(frame) + '\n'); }
  function rpc(method, params, timeout = 45000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error('bounded-timeout')); }, timeout);
      pending.set(id, { resolve: x => { clearTimeout(timer); resolve(x); }, reject: x => { clearTimeout(timer); reject(x); } });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }
  try {
    child = spawn(binary, ['acp', '--gemini-dir', profile, '--app-data-dir', 'antigravity-acp'], { cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root, GEMINI_HOME: profile, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_ACP_FORCE_FILE_STORAGE: '1', SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 2', SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt', BROWSER: '/bin/false' }, stdio: ['pipe', 'pipe', 'pipe'] });
    child.on('error', () => { record.blocked = 'spawn-failed'; });
    child.on('exit', (code, signal) => { exited = true; record.exitCode = code; record.exitSignal = signal; for (const x of pending.values()) x.reject(Error('native-exit')); pending.clear(); });
    child.stderr.on('data', data => { const kind = classify(String(data)); if (kind !== 'unclassified') record.blocked = kind; });
    createInterface({ input: child.stdout }).on('line', line => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.method === 'session/request_permission') {
        const tc = m.params?.toolCall ?? {}, raw = tc.rawInput ?? tc.args;
        const allow = raw?.ServerName === 'fixture' && ['create_rows', 'search_tools', 'describe_tool', 'call_tool', 'discover_b', bName].includes(raw?.ToolName);
        const option = m.params.options?.find(x => x.kind === 'allow_once');
        record.approvals.push({ stage: currentStage, idHash: hash(tc.toolCallId ?? ''), allowed: !!(allow && option) });
        send({ jsonrpc: '2.0', id: m.id, result: { outcome: allow && option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
      } else if (m.id !== undefined && m.method) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Fixture denies host capabilities' } });
      else if (m.method === 'session/update') {
        const u = m.params?.update; record.updates.push({ stage: currentStage, type: u?.sessionUpdate, status: u?.status, idHash: hash(u?.toolCallId ?? '') });
        const kind = ['agent_message_chunk', 'error'].includes(u?.sessionUpdate) ? classify(u) : 'unclassified'; if (kind !== 'unclassified') record.blocked = kind;
      } else if (pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) { record.rpcError = { method: currentStage, code: m.error.code, category: classify(m.error) }; p.reject(Error('rpc-error')); } else p.resolve(m.result);
      }
    });
    const init = await rpc('initialize', { protocolVersion: 1, clientInfo: { name: 'phase1-fixture', version: '1' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 10000);
    record.agentInfo = init.agentInfo;
    currentStage = resumeId ? 'resume' : 'new';
    const session = await rpc(resumeId ? 'session/resume' : 'session/new', { cwd: root, mcpServers: [mount], ...(resumeId ? { sessionId: resumeId } : {}) }, 15000);
    sessionId = session.sessionId ?? resumeId; record.sessionId = sessionId;
    const configured = session.configOptions?.find(x => x.id === 'model');
    record.initialModel = configured?.currentValue;
    currentStage = 'set-model';
    const selected = await rpc('session/set_config_option', { sessionId, configId: 'model', value: model }, 10000);
    record.selectedModel = selected.configOptions?.find(x => x.id === 'model')?.currentValue;
    if (record.selectedModel !== model) throw Error('model-not-confirmed');
    const prompt = async (stage, text) => {
      currentStage = stage;
      const before = record.calls.length, started = Date.now();
      const result = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      record.stages.push({ stage, stopReason: result.stopReason, elapsedMs: Date.now() - started, calls: record.calls.length - before });
    };
    if (mode === 'refresh') {
      if (!resumeId) await prompt('discover-promote', 'Use only fixture MCP tools. Call discover_b, then call its promoted typed action B with marker ready. Do not use any filesystem, terminal or browser.');
      await prompt('next-step', 'Use only fixture. Read the advertised tools and call the promoted B with marker ready once. Do not guess its name.');
    } else {
      await prompt('nested-four', `Use only fixture MCP. Call create_rows once with exactly this argument object: ${JSON.stringify(rows(4))}. Preserve arrays and characters exactly. Do not use filesystem, terminal or browser. Then say done.`);
      await prompt('batch-next-turn', `Use only fixture MCP. Make three independent create_rows calls with these argument objects, one each: ${JSON.stringify([rows(1), rows(4), rows(20)])}. Then say done. Do not repeat prior completed calls.`);
    }
  } catch (error) { record.blocked ??= error.message; }
  finally {
    if (child && !exited) { child.kill('SIGTERM'); await new Promise(resolve => { const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000); child.once('exit', () => { clearTimeout(t); resolve(); }); }); }
    for (const s of streams) s.destroy(); server.closeAllConnections(); await new Promise(r => server.close(r));
    writeFileSync(join(out, receiptName), JSON.stringify(receipt, null, 2) + '\n');
  }
  return record;
}
for (let repeat = 0; repeat < (refreshOnly ? 0 : 2); repeat++) {
  for (const mode of ['wrapper', 'typed']) {
    const r = await run(mode, repeat);
    if (r.blocked) { receipt.stopped = r.blocked; break; }
  }
  if (receipt.stopped) break;
}
if (!receipt.stopped) {
  const refresh = await run('refresh', 0);
  if (refresh.sessionId && !refresh.blocked) await run('refresh', 1, refresh.sessionId);
} else receipt.refreshBlockedBy = receipt.stopped;
writeFileSync(join(out, receiptName), JSON.stringify(receipt, null, 2) + '\n');
console.log(JSON.stringify({ runs: receipt.runs.map(r => ({ mode: r.mode, repeat: r.repeat, blocked: r.blocked, calls: r.calls.length, selectedModel: r.selectedModel })), stopped: receipt.stopped }));
process.exitCode = receipt.stopped ? 2 : 0;
