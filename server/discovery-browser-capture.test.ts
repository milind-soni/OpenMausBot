import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { BrowserRuntime } from "./browser-runtime.ts";
import { RuntimeRouter, type ChromeEngine } from "./browser/engines.ts";
import { acpMcpServers, type AcpMcpServer } from "./drivers/turn-mcp.ts";
import { BROWSER_CATALOG } from "./drivers/own-mcp-session-budget.ts";
import { CAPTURE_RECORD_ENV, captureRecordList, completeCapture, markCaptureTurn } from "./discovery-capture.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import type { SendTurnInput } from "./contracts.ts";

it("captures the ordinary agent-browser runtime listing through its harness proxy and gate, never its budget estimate", async () => {
  const packaged = process.env.AGY_CAPTURE_TEST_PACKAGE;
  const dir = mkdtempSync(join(tmpdir(), "browser-capture-"));
  const backend = join(dir, "browser.cjs");
  writeFileSync(backend, `require('node:readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(!('id'in m))return;if(m.method==='tools/call')throw Error('EXECUTION FORBIDDEN');const result=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}}}:{tools:[{name:'agent_browser_open',description:'Legacy engine declaration',inputSchema:{type:'object',properties:{url:{type:'string'}},required:['url']}}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')})`);
  const old = new BrowserRuntime({ requestTimeoutMs: 3000 });
  const router = new RuntimeRouter(old, {} as ChromeEngine);
  let calls = 0;
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); if (body.method === "tools/call") calls++;
      const result = await router.agentRpc("synthetic-browser", { command: process.execPath, args: [backend], env: {} }, body.method, body.params);
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ result }));
    } catch { res.statusCode = 500; res.end(JSON.stringify({ error: "Fixture failed" })); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw Error("Missing fixture address");
  const turn: SendTurnInput = { botId: "browser-fixture", threadId: "fresh", text: "PRIVATE TURN", integrations: { browser: {
    command: process.execPath, args: [packaged ? join(packaged, "dist-server/harness-mcp-proxy.js") : SPAWNED_PROXIES.harnessMcp, "browser"],
    env: { OMB_HARNESS_URL: `http://127.0.0.1:${address.port}`, OMB_MCP_TOKEN_BROWSER: "PRIVATE TOKEN" },
  } } };
  markCaptureTurn(turn, Date.now() + 60_000);
  const mount = acpMcpServers(turn, { engine: "antigravityAgent" })[0] as Extract<AcpMcpServer, { command: string }>;
  if (packaged) mount.args = [join(packaged, "dist-server/mcp-gate.js")];
  const env = Object.fromEntries(mount.env.map(e => [e.name, e.value]));
  const path = env[CAPTURE_RECORD_ENV]!;
  const child = spawn(mount.command, mount.args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume(); let id = 0;
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout }).on("line", line => { const m = JSON.parse(line); pending.get(m.id)?.(m); });
  const rpc = (method: string, params = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const n = ++id, timer = setTimeout(() => reject(Error("Fixture RPC timeout")), 8000);
    pending.set(n, m => { clearTimeout(timer); pending.delete(n); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
  });
  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
    expect((await rpc("tools/list")).error).toBeUndefined();
    const record = JSON.parse(readFileSync(path, "utf8"));
    expect(record.constructorSchemaHash).toBeUndefined();
    expect(record.tools).not.toEqual(BROWSER_CATALOG);
    expect(record.tools.some((t: { name: string }) => t.name === "agent_browser_script")).toBe(true);
    expect(completeCapture(turn).originalTools).toBe(record.tools.length);
    expect(() => captureRecordList(path, BROWSER_CATALOG)).toThrow("drift");
    expect((await rpc("tools/call", { name: "agent_browser_open", arguments: { url: "https://never.invalid" } })).error).toBeDefined();
    expect(calls).toBe(0);
    expect(JSON.stringify(record)).not.toMatch(/PRIVATE TOKEN|PRIVATE TURN|127\.0\.0\.1/);
  } finally {
    child.kill("SIGTERM"); await old.closeAll(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20_000);
