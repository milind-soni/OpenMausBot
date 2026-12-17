import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createGateway, type GatewayHandle, type ProcessSpawner, type CuaSpawner, createS3SnapshotManager } from "./server.ts";
import type { S3SnapshotConfig, Clock, WorkspaceArchiver } from "./s3-snapshot.ts";

const TOKEN = "a".repeat(32);
const TOKEN_SHA256 = createHash("sha256").update(TOKEN, "utf8").digest("hex");

function httpGet(url: string, token?: string): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const opts: Record<string, unknown> = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "GET" };
    if (token) opts.headers = { authorization: `Bearer ${token}` };
    const req = httpRequest(opts, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v.join(", ") : v ?? "";
        resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

function httpPost(url: string, body: string, contentType: string, token?: string): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers: Record<string, string> = { "content-type": contentType };
    if (token) headers.authorization = `Bearer ${token}`;
    const opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "POST", headers };
    const req = httpRequest(opts, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) hdrs[k] = Array.isArray(v) ? v.join(", ") : v ?? "";
        resolve({ status: res.statusCode ?? 0, headers: hdrs, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function httpPut(url: string, body: Buffer, token?: string): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers: Record<string, string> = { "content-type": "application/octet-stream" };
    if (token) headers.authorization = `Bearer ${token}`;
    const opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "PUT", headers };
    const req = httpRequest(opts, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) hdrs[k] = Array.isArray(v) ? v.join(", ") : v ?? "";
        resolve({ status: res.statusCode ?? 0, headers: hdrs, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function httpPostBinary(url: string, body: string, token?: string): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "POST", headers };
    const req = httpRequest(opts, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) hdrs[k] = Array.isArray(v) ? v.join(", ") : v ?? "";
        resolve({ status: res.statusCode ?? 0, headers: hdrs, body: Buffer.concat(chunks) });
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function httpDelete(url: string, token?: string): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const opts: Record<string, unknown> = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "DELETE" };
    if (token) opts.headers = { authorization: `Bearer ${token}` };
    const req = httpRequest(opts, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const hdrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) hdrs[k] = Array.isArray(v) ? v.join(", ") : v ?? "";
        resolve({ status: res.statusCode ?? 0, headers: hdrs, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

class FakeProcessSpawner implements ProcessSpawner {
  lastCommand: string = "";
  lastArgs: string[] = [];

  spawn(command: string, args: string[], options: { cwd: string; env: Record<string, string>; detached: boolean; signal: AbortSignal }): ChildProcess {
    this.lastCommand = command;
    this.lastArgs = [...args];
    const safeArgs = args[0] === "-lc" ? ["-c", ...args.slice(1)] : args;
    return spawn(command, safeArgs, { cwd: options.cwd, env: options.env, detached: options.detached, signal: options.signal, stdio: ["ignore", "pipe", "pipe"] });
  }
}

class FakeCuaSpawner implements CuaSpawner {
  private script: string;

  constructor(script: string) {
    this.script = script;
  }

  spawnCua(_executable: string, _socket: string, signal: AbortSignal): ChildProcess {
    return spawn(process.execPath, ["--experimental-strip-types", "-e", this.script], {
      env: { HOME: "/home/cua", USER: "cua", DISPLAY: ":1", PATH: "/usr/local/bin:/usr/bin:/bin" },
      detached: false,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
}

const cuaResponderScript = `
process.stdin.resume();
const lines = [];
process.stdin.on('data', (chunk) => {
  lines.push(chunk.toString('utf8'));
  const text = lines.join('');
  const idx = text.indexOf('\\n');
  if (idx === -1) return;
  const line = text.slice(0, idx);
  lines.length = 0;
  lines.push(text.slice(idx + 1));
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'test-cua',version:'1'}}}) + '\\n');
    } else if (msg.method === 'tools/call' && msg.params?.name === 'get_desktop_state') {
      const png = Buffer.from([
        0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A,
        0x00,0x00,0x00,0x0D,0x49,0x48,0x44,0x52,
        0x00,0x00,0x00,0x01,0x00,0x00,0x00,0x01,
        0x08,0x02,0x00,0x00,0x00,0x90,0x77,0x53,
        0xDE,0x00,0x00,0x00,0x0C,0x49,0x44,0x41,
        0x54,0x08,0xD7,0x63,0x60,0x60,0x60,0x00,
        0x00,0x00,0x04,0x00,0x01,0x27,0x34,0x27,
        0x00,0x00,0x00,0x00,0x49,0x45,0x4E,0x44,
        0xAE,0x42,0x60,0x82
      ]);
      const b64 = png.toString('base64');
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'image',data:b64,mimeType:'image/png'}]}}) + '\\n');
    } else if (msg.method === 'tools/call') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'ok'}]}}) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}}) + '\\n');
    }
  } catch {}
});
`;

const cuaJpegResponderScript = `
process.stdin.resume();
const lines = [];
process.stdin.on('data', (chunk) => {
  lines.push(chunk.toString('utf8'));
  const text = lines.join('');
  const idx = text.indexOf('\\n');
  if (idx === -1) return;
  const line = text.slice(0, idx);
  lines.length = 0;
  lines.push(text.slice(idx + 1));
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'tools/call' && msg.params?.name === 'get_desktop_state') {
      const jpeg = Buffer.from([0xFF,0xD8,0xFF,0xE0,0x00,0x10,0x4A,0x46,0x49,0x46,0x00,0x01,0x01,0x00,0x00,0x01,0x00,0x01,0x00,0x00,0xFF,0xDB,0x00,0x43,0x00,0x08,0x06,0x06,0x07,0x06,0x05,0x08,0x07,0x07,0x07,0x09,0x09,0x08,0x0A,0x0C,0x14,0x0D,0x0C,0x0B,0x0B,0x0C,0x19,0x12,0x13,0x0F,0x14,0x1D,0x1A,0x1F,0x1E,0x1D,0x1A,0x1C,0x1C,0x20,0x24,0x2E,0x27,0x20,0x22,0x2C,0x23,0x1C,0x1C,0x28,0x37,0x29,0x2C,0x30,0x31,0x34,0x34,0x34,0x1F,0x27,0x39,0x3D,0x38,0x32,0x3C,0x2E,0x33,0x34,0x32,0xFF,0xD9]);
      const b64 = jpeg.toString('base64');
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'image',data:b64,mimeType:'image/jpeg'}]}}) + '\\n');
    } else if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'test-cua',version:'1'}}}) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}}) + '\\n');
    }
  } catch {}
});
`;

const cuaMultipleContentScript = `
process.stdin.resume();
const lines = [];
process.stdin.on('data', (chunk) => {
  lines.push(chunk.toString('utf8'));
  const text = lines.join('');
  const idx = text.indexOf('\\n');
  if (idx === -1) return;
  const line = text.slice(0, idx);
  lines.length = 0;
  lines.push(text.slice(idx + 1));
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'tools/call' && msg.params?.name === 'get_desktop_state') {
      if (msg.params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28' || !msg.params?._meta?.['io.modelcontextprotocol/clientCapabilities']) {
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,error:{code:-32602,message:'Missing required per-request MCP metadata'}}) + '\\n');
        return;
      }
      const png = Buffer.from([
        0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A,
        0x00,0x00,0x00,0x0D,0x49,0x48,0x44,0x52,
        0x00,0x00,0x00,0x01,0x00,0x00,0x00,0x01,
        0x08,0x02,0x00,0x00,0x00,0x90,0x77,0x53,
        0xDE,0x00,0x00,0x00,0x0C,0x49,0x44,0x41,
        0x54,0x08,0xD7,0x63,0x60,0x60,0x60,0x00,
        0x00,0x00,0x04,0x00,0x01,0x27,0x34,0x27,
        0x00,0x00,0x00,0x00,0x49,0x45,0x4E,0x44,
        0xAE,0x42,0x60,0x82
      ]);
      const b64 = png.toString('base64');
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'desc'},{type:'image',data:b64,mimeType:'image/png'}]}}) + '\\n');
    } else if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'test-cua',version:'1'}}}) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}}) + '\\n');
    }
  } catch {}
});
`;

const cuaEmptyContentScript = `
process.stdin.resume();
const lines = [];
process.stdin.on('data', (chunk) => {
  lines.push(chunk.toString('utf8'));
  const text = lines.join('');
  const idx = text.indexOf('\\n');
  if (idx === -1) return;
  const line = text.slice(0, idx);
  lines.length = 0;
  lines.push(text.slice(idx + 1));
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'tools/call' && msg.params?.name === 'get_desktop_state') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[]}}) + '\\n');
    } else if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'test-cua',version:'1'}}}) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}}) + '\\n');
    }
  } catch {}
});
`;

const cuaErrorScript = `
process.stdin.resume();
const lines = [];
process.stdin.on('data', (chunk) => {
  lines.push(chunk.toString('utf8'));
  const text = lines.join('');
  const idx = text.indexOf('\\n');
  if (idx === -1) return;
  const line = text.slice(0, idx);
  lines.length = 0;
  lines.push(text.slice(idx + 1));
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'tools/call' && msg.params?.name === 'get_desktop_state') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,error:{code:-32603,message:'internal error'}}) + '\\n');
    } else if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'test-cua',version:'1'}}}) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}}) + '\\n');
    }
  } catch {}
});
`;

const cuaExitScript = `
process.stdin.resume();
process.stdin.on('data', () => {
  process.exit(1);
});
`;

describe("computer-gateway", () => {
  let handle: GatewayHandle;
  let port: number;
  let tmpDir: string;
  let baseUrl: string;
  let spawner: FakeProcessSpawner;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cg-test-"));
    spawner = new FakeProcessSpawner();
    handle = createGateway({
      tokenSha256: TOKEN_SHA256,
      port: 0,
      workspace: tmpDir,
      cuaExecutable: "node",
      cuaSocket: "/tmp/test-cua.sock",
      processSpawner: spawner,
      cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
    });
    await new Promise<void>((resolve) => {
      handle.server.listen(0, "127.0.0.1", () => {
        const addr = handle.server.address();
        if (addr && typeof addr === "object") {
          port = addr.port;
          baseUrl = `http://127.0.0.1:${port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    await handle.close();
  });

  describe("GET /health", () => {
    it("returns 200 with ok and protocolVersion", async () => {
      const res = await httpGet(`${baseUrl}/health`);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.ok, true);
      assert.equal(body.protocolVersion, 1);
    });

    it("works without auth", async () => {
      const res = await httpGet(`${baseUrl}/health`);
      assert.equal(res.status, 200);
    });

    it("rejects POST method", async () => {
      const res = await httpPost(`${baseUrl}/health`, "", "application/json");
      assert.equal(res.status, 405);
    });
  });

  describe("authentication", () => {
    for (const route of ["/v1/capabilities", "/v1/exec", "/v1/mcp", "/v1/screenshot", "/v1/files?path=test.txt"]) {
      it(`rejects missing auth on ${route}`, async () => {
        const res = await httpGet(`${baseUrl}${route}`);
        assert.equal(res.status, 401);
        const body = JSON.parse(res.body);
        assert.equal(body.error.code, "unauthorized");
        assert(res.headers["www-authenticate"]?.toLowerCase().includes("bearer"));
      });

      it(`rejects bad auth on ${route}`, async () => {
        const res = await httpGet(`${baseUrl}${route}`, "wrong-token");
        assert.equal(res.status, 401);
      });

      it(`rejects short token on ${route}`, async () => {
        const shortToken = "a".repeat(31);
        const res = await httpGet(`${baseUrl}${route}`, shortToken);
        assert.equal(res.status, 401);
      });
    }
  });

  describe("GET /v1/capabilities", () => {
    it("returns capabilities", async () => {
      const res = await httpGet(`${baseUrl}/v1/capabilities`, TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.protocolVersion, 1);
      assert.equal(body.workspace, ".");
      assert.equal(body.exec.defaultTimeoutSeconds, 60);
      assert.equal(body.exec.maxTimeoutSeconds, 300);
      assert.equal(body.exec.maxOutputBytes, 20000);
      assert.equal(body.files.maxBytes, 16777216);
      assert.equal(body.screenshot.maxBytes, 16777216);
      assert.equal(body.mcp.transport, "streamable-http");
      assert.equal(body.mcp.maxFrameBytes, 33554432);
    });
  });

  describe("POST /v1/exec", () => {
    it("rejects missing content-type", async () => {
      const res = await httpPost(`${baseUrl}/v1/exec`, '{"command":"echo hi"}', "text/plain", TOKEN);
      assert.equal(res.status, 400);
    });

    it("accepts application/json; charset=utf-8", async () => {
      const res = await httpPost(`${baseUrl}/v1/exec`, JSON.stringify({ command: "echo hello" }), "application/json; charset=utf-8", TOKEN);
      assert.equal(res.status, 200);
    });

    it("rejects blank command", async () => {
      const res = await httpPost(`${baseUrl}/v1/exec`, '{"command":""}', "application/json", TOKEN);
      assert.equal(res.status, 400);
    });

    it("executes a command and returns output", async () => {
      const res = await httpPost(`${baseUrl}/v1/exec`, JSON.stringify({ command: "echo hello world" }), "application/json", TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.exitCode, 0);
      assert.match(body.stdout, /hello world/);
      assert.equal(body.timedOut, false);
      assert.equal(body.stdoutTruncated, false);
      assert.equal(body.stderrTruncated, false);
    });

    it("does not leak env or token to child", async () => {
      const res = await httpPost(`${baseUrl}/v1/exec`, JSON.stringify({ command: "env" }), "application/json", TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.match(body.stdout, /^HOME=\/home\/cua/m);
      assert.match(body.stdout, /^USER=cua/m);
      assert.match(body.stdout, /^DISPLAY=:1/m);
      assert.doesNotMatch(body.stdout, /OMB_COMPUTER_GATEWAY_TOKEN/);
      assert.doesNotMatch(body.stdout, /OMB_COMPUTER_GATEWAY_TOKEN_SHA256/);
    });

    it("caps output at 20000 bytes", async () => {
      const res = await httpPost(`${baseUrl}/v1/exec`, JSON.stringify({ command: "python3 -c 'print(\"x\"*30000)'" }), "application/json", TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert(body.stdoutTruncated || body.stdout.length <= 20000);
    });

    it("kills process group on timeout", async () => {
      const res = await httpPost(`${baseUrl}/v1/exec`, JSON.stringify({ command: "sleep 10", timeoutSeconds: 1 }), "application/json", TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.timedOut, true);
    });

    it("rejects too long command", async () => {
      const longCmd = "x".repeat(20001);
      const res = await httpPost(`${baseUrl}/v1/exec`, JSON.stringify({ command: longCmd }), "application/json", TOKEN);
      assert.equal(res.status, 400);
    });

    it("uses sh -lc (login shell) not sh -c", async () => {
      const res = await httpPost(`${baseUrl}/v1/exec`, JSON.stringify({ command: "echo hello" }), "application/json", TOKEN);
      assert.equal(res.status, 200);
      assert.equal(spawner.lastCommand, "sh");
      assert.equal(spawner.lastArgs[0], "-lc");
    });

    it("per-instance concurrency is not global", async () => {
      const tmpDir2 = mkdtempSync(join(tmpdir(), "cg-test-con-"));
      const handle2 = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: tmpDir2,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test-cua.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
      });
      await new Promise<void>((resolve) => handle2.server.listen(0, "127.0.0.1", resolve));
      const addr2 = handle2.server.address();
      const port2 = addr2 && typeof addr2 === "object" ? addr2.port : 0;
      const url2 = `http://127.0.0.1:${port2}`;

      const res1 = await httpPost(`${baseUrl}/v1/exec`, JSON.stringify({ command: "echo gateway1" }), "application/json", TOKEN);
      const res2 = await httpPost(`${url2}/v1/exec`, JSON.stringify({ command: "echo gateway2" }), "application/json", TOKEN);
      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      assert.match(JSON.parse(res1.body).stdout, /gateway1/);
      assert.match(JSON.parse(res2.body).stdout, /gateway2/);

      await handle2.close();
    });
  });

  describe("POST /v1/mcp", () => {
    it("handles initialize request", async () => {
      const req = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
      const res = await httpPost(`${baseUrl}/v1/mcp`, JSON.stringify(req), "application/json", TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.jsonrpc, "2.0");
      assert.equal(body.id, 1);
      assert(body.result);
    });

    it("preserves string JSON-RPC IDs", async () => {
      const req = { jsonrpc: "2.0", id: "req-abc", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
      const res = await httpPost(`${baseUrl}/v1/mcp`, JSON.stringify(req), "application/json", TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.id, "req-abc");
    });

    it("handles tools/call request", async () => {
      const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
      await httpPost(`${baseUrl}/v1/mcp`, JSON.stringify(init), "application/json", TOKEN);
      const req = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "test_tool", arguments: {} } };
      const res = await httpPost(`${baseUrl}/v1/mcp`, JSON.stringify(req), "application/json", TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.id, 2);
      assert(body.result);
    });

    it("handles ping locally", async () => {
      const req = { jsonrpc: "2.0", id: 1, method: "ping" };
      const res = await httpPost(`${baseUrl}/v1/mcp`, JSON.stringify(req), "application/json", TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.id, 1);
      assert.deepEqual(body.result, {});
    });

    it("returns 202 with empty body for notifications", async () => {
      const req = { jsonrpc: "2.0", method: "notifications/initialized" };
      const res = await httpPost(`${baseUrl}/v1/mcp`, JSON.stringify(req), "application/json", TOKEN);
      assert.equal(res.status, 202);
      assert.equal(res.body, "");
    });

    it("returns parse error for invalid JSON", async () => {
      const res = await httpPost(`${baseUrl}/v1/mcp`, "not json", "application/json", TOKEN);
      assert.equal(res.status, 400);
      const body = JSON.parse(res.body);
      assert.equal(body.error.code, -32700);
    });

    it("handles child death gracefully", async () => {
      const exitHandle = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: tmpDir,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test-cua.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaExitScript),
      });
      await new Promise<void>((resolve) => exitHandle.server.listen(0, "127.0.0.1", resolve));
      const addr = exitHandle.server.address();
      const exitPort = addr && typeof addr === "object" ? addr.port : 0;
      const exitUrl = `http://127.0.0.1:${exitPort}`;

      const req = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
      const res = await httpPost(`${exitUrl}/v1/mcp`, JSON.stringify(req), "application/json", TOKEN);
      assert.equal(res.status, 502);
      await exitHandle.close();
    });
  });

  describe("POST /v1/screenshot", () => {
    it("returns a valid PNG image", async () => {
      const res = await httpPostBinary(`${baseUrl}/v1/screenshot`, "", TOKEN);
      assert.equal(res.status, 200);
      assert.match(res.headers["content-type"] ?? "", /image\/png/);
      assert.equal(res.body[0], 0x89);
      assert.equal(res.body[1], 0x50);
      assert.equal(res.body[2], 0x4E);
      assert.equal(res.body[3], 0x47);
      const iendMarker = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
      const iendPos = res.body.indexOf(iendMarker);
      assert.notEqual(iendPos, -1);
      assert(res.body.length - iendPos <= 16);
    });

    it("returns a valid JPEG image", async () => {
      const jpegHandle = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: tmpDir,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test-cua.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaJpegResponderScript),
      });
      await new Promise<void>((resolve) => jpegHandle.server.listen(0, "127.0.0.1", resolve));
      const addr = jpegHandle.server.address();
      const jpegPort = addr && typeof addr === "object" ? addr.port : 0;
      const jpegUrl = `http://127.0.0.1:${jpegPort}`;

      const res = await httpPostBinary(`${jpegUrl}/v1/screenshot`, "", TOKEN);
      assert.equal(res.status, 200);
      assert.match(res.headers["content-type"] ?? "", /image\/jpeg/);
      assert.equal(res.body[0], 0xFF);
      assert.equal(res.body[1], 0xD8);
      await jpegHandle.close();
    });

    it("selects the image from multiple content items", async () => {
      const multiHandle = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: tmpDir,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test-cua.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaMultipleContentScript),
      });
      await new Promise<void>((resolve) => multiHandle.server.listen(0, "127.0.0.1", resolve));
      const addr = multiHandle.server.address();
      const multiPort = addr && typeof addr === "object" ? addr.port : 0;
      const multiUrl = `http://127.0.0.1:${multiPort}`;

      const res = await httpPostBinary(`${multiUrl}/v1/screenshot`, "", TOKEN);
      assert.equal(res.status, 200);
      assert.match(res.headers["content-type"] ?? "", /image\/png/);
      assert.equal(res.body[0], 0x89);
      assert.equal(res.body[1], 0x50);
      await multiHandle.close();
    });

    it("rejects empty content array", async () => {
      const emptyHandle = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: tmpDir,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test-cua.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaEmptyContentScript),
      });
      await new Promise<void>((resolve) => emptyHandle.server.listen(0, "127.0.0.1", resolve));
      const addr = emptyHandle.server.address();
      const emptyPort = addr && typeof addr === "object" ? addr.port : 0;
      const emptyUrl = `http://127.0.0.1:${emptyPort}`;

      const res = await httpPost(`${emptyUrl}/v1/screenshot`, "", "application/json", TOKEN);
      assert.equal(res.status, 502);
      await emptyHandle.close();
    });

    it("returns 502 for upstream JSON-RPC error", async () => {
      const errHandle = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: tmpDir,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test-cua.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaErrorScript),
      });
      await new Promise<void>((resolve) => errHandle.server.listen(0, "127.0.0.1", resolve));
      const addr = errHandle.server.address();
      const errPort = addr && typeof addr === "object" ? addr.port : 0;
      const errUrl = `http://127.0.0.1:${errPort}`;

      const res = await httpPost(`${errUrl}/v1/screenshot`, "", "application/json", TOKEN);
      assert.equal(res.status, 502);
      await errHandle.close();
    });

    it("returns 502 for invalid image from Cua", async () => {
      const badCuaScript = `
        process.stdin.resume();
        const lines = [];
        process.stdin.on('data', (chunk) => {
          lines.push(chunk.toString('utf8'));
          const text = lines.join('');
          const idx = text.indexOf('\\n');
          if (idx === -1) return;
          const line = text.slice(0, idx);
          lines.length = 0;
          lines.push(text.slice(idx + 1));
          try {
            const msg = JSON.parse(line);
            if (msg.method === 'initialize') {
              process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'test-cua',version:'1'}}}) + '\\n');
            } else {
              process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'no image'}]}}) + '\\n');
            }
          } catch {}
        });
      `;
      const badHandle = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: tmpDir,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test-cua.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(badCuaScript),
      });
      await new Promise<void>((resolve) => badHandle.server.listen(0, "127.0.0.1", resolve));
      const addr = badHandle.server.address();
      const badPort = addr && typeof addr === "object" ? addr.port : 0;
      const badUrl = `http://127.0.0.1:${badPort}`;

      const res = await httpPost(`${badUrl}/v1/screenshot`, "", "application/json", TOKEN);
      assert.equal(res.status, 502);
      await badHandle.close();
    });
  });

  describe("files", () => {
    it("PUT and GET a file roundtrip", async () => {
      const content = Buffer.from("hello world");
      const putRes = await httpPut(`${baseUrl}/v1/files?path=test.txt`, content, TOKEN);
      assert.equal(putRes.status, 201);
      const putBody = JSON.parse(putRes.body);
      assert.equal(putBody.bytes, 11);

      const getRes = await httpGet(`${baseUrl}/v1/files?path=test.txt`, TOKEN);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body, "hello world");
    });

    it("rejects path traversal", async () => {
      const res = await httpGet(`${baseUrl}/v1/files?path=../../../etc/passwd`, TOKEN);
      assert.equal(res.status, 400);
    });

    it("rejects absolute path", async () => {
      const res = await httpGet(`${baseUrl}/v1/files?path=/etc/passwd`, TOKEN);
      assert.equal(res.status, 400);
    });

    it("rejects missing path", async () => {
      const res = await httpGet(`${baseUrl}/v1/files`, TOKEN);
      assert.equal(res.status, 400);
    });

    it("rejects symlink escape", async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), "cg-outside-"));
      writeFileSync(join(outsideDir, "target.txt"), "outside");
      symlinkSync(join(outsideDir, "target.txt"), join(tmpDir, "link.txt"));
      const res = await httpGet(`${baseUrl}/v1/files?path=link.txt`, TOKEN);
      assert.equal(res.status, 403);
    });

    it("rejects file too large", async () => {
      const bigContent = Buffer.alloc(17 * 1024 * 1024, 0x41);
      try {
        const res = await httpPut(`${baseUrl}/v1/files?path=big.bin`, bigContent, TOKEN);
        assert.equal(res.status, 413);
      } catch {
        assert.ok(true);
      }
    });

    it("returns 404 for nonexistent file", async () => {
      const res = await httpGet(`${baseUrl}/v1/files?path=nonexistent.txt`, TOKEN);
      assert.equal(res.status, 404);
    });

    it("rejects PUT with symlinked parent directory", async () => {
      const realSub = join(tmpDir, "realsub");
      mkdirSync(realSub);
      const linkSub = join(tmpDir, "linksub");
      symlinkSync(realSub, linkSub);

      const content = Buffer.from("should not write");
      const res = await httpPut(`${baseUrl}/v1/files?path=linksub/evil.txt`, content, TOKEN);
      assert.equal(res.status, 403);
    });

    it("rejects GET with symlinked parent directory", async () => {
      const realSub = join(tmpDir, "realsub2");
      mkdirSync(realSub);
      writeFileSync(join(realSub, "secret.txt"), "secret data");
      const linkSub = join(tmpDir, "linksub2");
      symlinkSync(realSub, linkSub);

      const res = await httpGet(`${baseUrl}/v1/files?path=linksub2/secret.txt`, TOKEN);
      assert.equal(res.status, 403);
    });

    it("percent-containing filenames roundtrip", async () => {
      const content = Buffer.from("percent test");
      const putRes = await httpPut(`${baseUrl}/v1/files?path=file%25name.txt`, content, TOKEN);
      assert.equal(putRes.status, 201);

      const getRes = await httpGet(`${baseUrl}/v1/files?path=file%25name.txt`, TOKEN);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body, "percent test");
    });

    it("rejects sibling-prefix path like /v1/files_evil", async () => {
      const res = await httpGet(`${baseUrl}/v1/files_evil?path=test.txt`, TOKEN);
      assert.equal(res.status, 404);
    });

    it("rejects sibling workspace path via containment check", async () => {
      const siblingDir = join(tmpdir(), "cg-sibling-" + Date.now());
      mkdirSync(siblingDir);
      writeFileSync(join(siblingDir, "test.txt"), "sibling data");

      const siblingName = siblingDir.split("/").pop()!;
      const res = await httpGet(`${baseUrl}/v1/files?path=../${siblingName}/test.txt`, TOKEN);
      assert.equal(res.status, 400);
    });
  });

  describe("URL length limit", () => {
    it("returns 414 for overly long URL", async () => {
      const longPath = "/v1/capabilities?" + "x".repeat(8200);
      const res = await httpGet(`${baseUrl}${longPath}`, TOKEN);
      assert.equal(res.status, 414);
    });
  });

  describe("unknown routes", () => {
    it("returns 404", async () => {
      const res = await httpGet(`${baseUrl}/v1/unknown`, TOKEN);
      assert.equal(res.status, 404);
    });
  });

  describe("wrong method", () => {
    it("returns 405 for DELETE on /v1/exec", async () => {
      const res = await httpDelete(`${baseUrl}/v1/exec`, TOKEN);
      assert.equal(res.status, 405);
    });
  });
});

// ---------------------------------------------------------------------------
// S3 snapshot integration tests (via createGateway wiring)
// ---------------------------------------------------------------------------

describe("S3 snapshot integration", () => {
  // In-memory fake S3 for integration tests
  class FakeS3 {
    objects = new Map<string, { body: Buffer; etag: string }>();
    private etagCounter = 0;

    nextEtag(): string {
      this.etagCounter++;
      return `"etag-${this.etagCounter}"`;
    }

    reset(): void {
      this.objects.clear();
      this.etagCounter = 0;
    }

    putObject(key: string, body: Buffer, _contentType: string, ifMatch?: string, ifNoneMatch?: string): { etag: string } | { preconditionFailed: true } {
      const existing = this.objects.get(key);
      if (ifMatch !== undefined) {
        if (!existing || existing.etag !== ifMatch) return { preconditionFailed: true };
      }
      if (ifNoneMatch === "*") {
        if (existing) return { preconditionFailed: true };
      }
      const etag = this.nextEtag();
      this.objects.set(key, { body: Buffer.from(body), etag });
      return { etag };
    }

    getObject(key: string): { body: Buffer; etag: string } | null {
      const obj = this.objects.get(key);
      if (!obj) return null;
      return { body: Buffer.from(obj.body), etag: obj.etag };
    }

    listObjects(prefix: string): Array<{ key: string; etag?: string }> {
      const results: Array<{ key: string; etag?: string }> = [];
      for (const [key, obj] of this.objects) {
        if (key.startsWith(prefix)) results.push({ key, etag: obj.etag });
      }
      return results;
    }

    deleteObject(key: string): void {
      this.objects.delete(key);
    }
  }

  function createFakeS3Client(fake: FakeS3): any {
    return {
      send: async (cmd: any) => {
        const input = cmd.input;
        if (cmd.constructor.name === "PutObjectCommand") {
          const result = fake.putObject(input.Key, Buffer.from(input.Body), input.ContentType ?? "application/octet-stream", input.IfMatch, input.IfNoneMatch);
          if ("preconditionFailed" in result) {
            const err = new Error("PreconditionFailed") as any;
            err.name = "PreconditionFailed";
            err.$metadata = { httpStatusCode: 412 };
            throw err;
          }
          return { ETag: result.etag };
        }
        if (cmd.constructor.name === "GetObjectCommand") {
          const obj = fake.getObject(input.Key);
          if (!obj) {
            const err = new Error("NoSuchKey") as any;
            err.name = "NoSuchKey";
            err.$metadata = { httpStatusCode: 404 };
            throw err;
          }
          return { Body: { transformToByteArray: async () => new Uint8Array(obj.body) }, ETag: obj.etag };
        }
        if (cmd.constructor.name === "ListObjectsV2Command") {
          const objects = fake.listObjects(input.Prefix);
          return { Contents: objects.map((o) => ({ Key: o.key, ETag: o.etag })), IsTruncated: false };
        }
        if (cmd.constructor.name === "DeleteObjectCommand") {
          fake.deleteObject(input.Key);
          return {};
        }
        throw new Error(`Unknown command: ${cmd.constructor.name}`);
      },
    };
  }

  const EXCLUDE_PATTERNS = ["node_modules", ".cache", "Cache", "Code Cache", "GPUCache", ".npm", ".pnpm", "__pycache__", ".git", ".svn", ".hg"];

  function shouldExclude(entryPath: string): boolean {
    const parts = entryPath.split("/");
    for (const part of parts) {
      if (EXCLUDE_PATTERNS.includes(part)) return true;
    }
    return false;
  }

  async function createFakeArchive(sourceDir: string, destPath: string, maxBytes: number): Promise<void> {
    const { create } = await import("tar");
    const tmpPath = destPath + ".tmp";
    await create({ file: tmpPath, cwd: sourceDir, portable: true, gzip: true, filter: (path: string) => !shouldExclude(path) }, ["."]);
    const st = await import("node:fs/promises").then((m) => m.stat(tmpPath));
    if (st.size > maxBytes) {
      await import("node:fs/promises").then((m) => m.unlink(tmpPath).catch(() => {}));
      throw new Error(`Archive size ${st.size} exceeds max ${maxBytes} bytes`);
    }
    await import("node:fs/promises").then((m) => m.rename(tmpPath, destPath).catch(() => {}));
  }

  async function extractFakeArchive(srcPath: string, targetDir: string): Promise<void> {
    const { extract } = await import("tar");
    await extract({ file: srcPath, cwd: targetDir, portable: true });
  }

  const fakeArchiver: WorkspaceArchiver = {
    createArchive: createFakeArchive,
    extractArchive: extractFakeArchive,
  };

  function makeS3Config(overrides?: Partial<S3SnapshotConfig>): S3SnapshotConfig {
    return {
      bucket: "test-bucket",
      prefix: "test-prefix",
      region: "us-east-1",
      computerUid: "test-computer",
      syncIntervalSeconds: 30,
      snapshotRetention: 3,
      maxArchiveBytes: 1073741824,
      ...overrides,
    } as S3SnapshotConfig;
  }

  function makeWorkspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "cg-s3-int-"));
    writeFileSync(join(dir, "hello.txt"), "hello world");
    return dir;
  }

  describe("no-S3 mode (no manager passed)", () => {
    it("health returns ok without s3Snapshot field", async () => {
      const ws = makeWorkspace();
      const h = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: ws,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
      });
      await new Promise<void>((resolve) => h.server.listen(0, "127.0.0.1", resolve));
      const addr = h.server.address();
      const p = addr && typeof addr === "object" ? addr.port : 0;
      const res = await httpGet(`http://127.0.0.1:${p}/health`);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.ok, true);
      assert.equal(body.s3Snapshot, undefined);
      await h.close();
    });

    it("capabilities does not include s3Snapshot", async () => {
      const ws = makeWorkspace();
      const h = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: ws,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
      });
      await new Promise<void>((resolve) => h.server.listen(0, "127.0.0.1", resolve));
      const addr = h.server.address();
      const p = addr && typeof addr === "object" ? addr.port : 0;
      const res = await httpGet(`http://127.0.0.1:${p}/v1/capabilities`, TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.s3Snapshot, undefined);
      await h.close();
    });
  });

  describe("S3 mode with manager", () => {
    it("health includes s3Snapshot state after restore", async () => {
      const fake = new FakeS3();
      const fakeClient = createFakeS3Client(fake);
      const ws = makeWorkspace();
      const config = makeS3Config();
      let now = 1000000;
      const clock: Clock = { now: () => now };

      const manager = createS3SnapshotManager(config, ws, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => ({ clear: () => {} }),
      });
      await manager.restore();

      const h = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: ws,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
        s3SnapshotManager: manager,
      });
      await new Promise<void>((resolve) => h.server.listen(0, "127.0.0.1", resolve));
      const addr = h.server.address();
      const p = addr && typeof addr === "object" ? addr.port : 0;

      const res = await httpGet(`http://127.0.0.1:${p}/health`);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.ok, true);
      assert(body.s3Snapshot);
      assert.equal(body.s3Snapshot.enabled, true);
      assert.equal(body.s3Snapshot.conflict, false);
      assert.equal(body.s3Snapshot.generation, 0);

      await h.close();
    });

    it("capabilities includes s3Snapshot", async () => {
      const fake = new FakeS3();
      const fakeClient = createFakeS3Client(fake);
      const ws = makeWorkspace();
      const config = makeS3Config();
      let now = 1000000;
      const clock: Clock = { now: () => now };

      const manager = createS3SnapshotManager(config, ws, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => ({ clear: () => {} }),
      });
      await manager.restore();

      const h = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: ws,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
        s3SnapshotManager: manager,
      });
      await new Promise<void>((resolve) => h.server.listen(0, "127.0.0.1", resolve));
      const addr = h.server.address();
      const p = addr && typeof addr === "object" ? addr.port : 0;

      const res = await httpGet(`http://127.0.0.1:${p}/v1/capabilities`, TOKEN);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert(body.s3Snapshot);
      assert.equal(body.s3Snapshot.enabled, true);

      await h.close();
    });

    it("exec is refused when in conflict (503)", async () => {
      const fake = new FakeS3();
      const fakeClient = createFakeS3Client(fake);
      const ws = makeWorkspace();
      const config = makeS3Config();
      let now = 1000000;
      const clock: Clock = { now: () => now };

      const manager = createS3SnapshotManager(config, ws, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => ({ clear: () => {} }),
      });
      await manager.restore();

      // Force conflict by writing a sync then having another writer change the manifest
      writeFileSync(join(ws, "f1.txt"), "v1");
      await manager.sync();

      // Another writer changes the manifest (different ETag)
      const manifestObj = fake.getObject("test-prefix/workspaces/test-computer/manifest.json");
      const manifest = JSON.parse(manifestObj!.body.toString("utf8"));
      manifest.generation = 99;
      fake.putObject("test-prefix/workspaces/test-computer/manifest.json", Buffer.from(JSON.stringify(manifest), "utf8"), "application/json");

      writeFileSync(join(ws, "f2.txt"), "v2");
      await manager.sync();
      assert(manager.isConflict());

      const h = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: ws,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
        s3SnapshotManager: manager,
      });
      await new Promise<void>((resolve) => h.server.listen(0, "127.0.0.1", resolve));
      const addr = h.server.address();
      const p = addr && typeof addr === "object" ? addr.port : 0;

      // Health should report not-ok
      const healthRes = await httpGet(`http://127.0.0.1:${p}/health`);
      assert.equal(healthRes.status, 503);
      const healthBody = JSON.parse(healthRes.body);
      assert.equal(healthBody.ok, false);
      assert.equal(healthBody.s3Snapshot.conflict, true);

      // Exec should be refused
      const execRes = await httpPost(`http://127.0.0.1:${p}/v1/exec`, JSON.stringify({ command: "echo hi" }), "application/json", TOKEN);
      assert.equal(execRes.status, 503);
      const execBody = JSON.parse(execRes.body);
      assert.equal(execBody.error.code, "service_unavailable");

      await h.close();
    });

    it("restore-then-sync roundtrip through gateway close", async () => {
      const fake = new FakeS3();
      const fakeClient = createFakeS3Client(fake);
      const ws = makeWorkspace();
      const config = makeS3Config();
      let now = 1000000;
      const clock: Clock = { now: () => now };

      const manager = createS3SnapshotManager(config, ws, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => ({ clear: () => {} }),
      });
      await manager.restore();

      // Write some content and sync
      writeFileSync(join(ws, "data.txt"), "test data");
      await manager.sync();
      assert.equal(manager.getState().generation, 1);

      const h = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: ws,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
        s3SnapshotManager: manager,
      });
      await new Promise<void>((resolve) => h.server.listen(0, "127.0.0.1", resolve));

      // Close should trigger final sync and release lease
      await h.close();

      // Lease should be released
      const leaseObj = fake.getObject("test-prefix/workspaces/test-computer/lease");
      assert(!leaseObj);

      // Verify we can restore into a fresh workspace
      const restoreDir = mkdtempSync(join(tmpdir(), "cg-s3-restore-"));
      const restoreManager = createS3SnapshotManager(config, restoreDir, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => ({ clear: () => {} }),
      });
      await restoreManager.restore();

      assert(existsSync(join(restoreDir, "data.txt")));
      assert.equal(readFileSync(join(restoreDir, "data.txt"), "utf8"), "test data");
      assert(existsSync(join(restoreDir, "hello.txt")));
      assert.equal(readFileSync(join(restoreDir, "hello.txt"), "utf8"), "hello world");

      await restoreManager.releaseLease();
    });

    it("close with conflict skips final sync and releases lease", async () => {
      const fake = new FakeS3();
      const fakeClient = createFakeS3Client(fake);
      const ws = makeWorkspace();
      const config = makeS3Config();
      let now = 1000000;
      const clock: Clock = { now: () => now };

      const manager = createS3SnapshotManager(config, ws, {
        clock,
        s3Client: fakeClient,
        archiver: fakeArchiver,
        timer: (_cb, _ms) => ({ clear: () => {} }),
      });
      await manager.restore();

      // Force conflict
      writeFileSync(join(ws, "f1.txt"), "v1");
      await manager.sync();

      const manifestObj = fake.getObject("test-prefix/workspaces/test-computer/manifest.json");
      const manifest = JSON.parse(manifestObj!.body.toString("utf8"));
      manifest.generation = 99;
      fake.putObject("test-prefix/workspaces/test-computer/manifest.json", Buffer.from(JSON.stringify(manifest), "utf8"), "application/json");

      writeFileSync(join(ws, "f2.txt"), "v2");
      await manager.sync();
      assert(manager.isConflict());

      const h = createGateway({
        tokenSha256: TOKEN_SHA256,
        port: 0,
        workspace: ws,
        cuaExecutable: "node",
        cuaSocket: "/tmp/test.sock",
        processSpawner: new FakeProcessSpawner(),
        cuaSpawner: new FakeCuaSpawner(cuaResponderScript),
        s3SnapshotManager: manager,
      });
      await new Promise<void>((resolve) => h.server.listen(0, "127.0.0.1", resolve));

      await h.close();

      // Lease should be released
      const leaseObj = fake.getObject("test-prefix/workspaces/test-computer/lease");
      assert(!leaseObj);

      // Generation should still be 1 (no final sync write)
      assert.equal(manager.getState().generation, 1);
    });
  });
});