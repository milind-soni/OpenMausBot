import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { readStdioLines } from "../../stdio-lines.ts";
import { removeTempDir, waitForExit } from "../../testing/cleanup.ts";
import { makeTestTls, TEST_TLS_HOST } from "../../testing/test-tls.ts";

const scratch = mkdtempSync(join(tmpdir(), "omb-grok-build-proxy-"));
const tls = makeTestTls(scratch);

afterAll(() => removeTempDir(scratch));

/** A log line of the SDK's own (`HH:MM:SS.mmm INFO  …`, the time in UTC): it writes these to stdout where a call has no
 * run logger of its own, as on Windows. */
const SDK_LOG_LINE = /^\d{2}:\d{2}:\d{2}\.\d{3} [A-Z]+ /;

const [major, minor] = process.versions.node.split(".").map(Number);
/** Node reads NODE_USE_ENV_PROXY for node:http and node:https from 24.5 on; below that the bridge refuses to start. */
const envProxyRoutes = major > 24 || (major === 24 && minor >= 5);

describe("Grok Build behind the bot-box egress proxy", () => {
  it.skipIf(!tls || !envProxyRoutes)("sends session/new and session/prompt through the gate", async () => {
    const paths: string[] = [];
    const tunnels: string[] = [];
    const sockets = new Set<Socket>();
    let reachedPrompt!: () => void;
    const promptAtGate = new Promise<void>((resolve) => { reachedPrompt = resolve; });
    const backend = createHttpsServer({ key: tls!.key, cert: tls!.cert }, (req, res) => {
      const path = req.url ?? "";
      paths.push(path);
      req.resume();
      req.on("end", () => {
        if (path === "/auth/exchange_user_api_key") {
          const token = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.x`;
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accessToken: token }));
        } else if (path === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [{ id: "composer-2.5", displayName: "Composer 2.5" }] }));
        } else if (path === "/agent.v1.AgentService/RunSSE") {
          reachedPrompt();
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ code: "invalid_argument", message: "fixture reached prompt" }));
        } else {
          res.writeHead(200, { "content-type": "application/proto" }).end(Buffer.alloc(0));
        }
      });
    });
    const gate = createServer((_req: IncomingMessage, res: ServerResponse) => res.writeHead(502).end());
    gate.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
      tunnels.push(req.url ?? "");
      sockets.add(client);
      const upstream = connect((backend.address() as AddressInfo).port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));

    let child: ChildProcessWithoutNullStreams | undefined;
    try {
      const via = `http://127.0.0.1:${(gate.address() as AddressInfo).port}`;
      child = spawn(process.execPath, [
        "--experimental-strip-types", join(import.meta.dirname, "bridge.ts"),
        "--sandbox", "off", "--auto-review", "off", "--settings", "", "--model", "composer-2.5",
      ], {
        env: {
          PATH: process.env.PATH,
          HOME: scratch,
          CURSOR_BACKEND_URL: `https://${TEST_TLS_HOST}:${(backend.address() as AddressInfo).port}`,
          NODE_EXTRA_CA_CERTS: tls!.certPath,
          NODE_USE_ENV_PROXY: "1",
          HTTPS_PROXY: via,
          HTTP_PROXY: via,
          https_proxy: via,
          http_proxy: via,
          NO_PROXY: "",
          no_proxy: "",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
      // Framed as the ACP host reads the engine (server/drivers/acp/host.ts): whole lines, and a line that is not JSON is
      // skipped there. Here it is kept for the assertion below, never thrown from the stream's handler.
      const strays: string[] = [];
      let errors = "";
      readStdioLines(child.stdout, (line) => {
        let message: { id?: number; result?: unknown; error?: { message?: string } };
        try { message = JSON.parse(line); } catch { strays.push(line); return; }
        if (typeof message?.id !== "number") return;
        const request = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) request?.reject(new Error(message.error.message));
        else request?.resolve(message.result);
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { errors += chunk; });
      let id = 0;
      const request = (method: string, params: Record<string, unknown>) => new Promise<any>((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error(`${method} timed out: ${errors}; paths=${JSON.stringify(paths)}; tunnels=${JSON.stringify(tunnels)}; stdout=${JSON.stringify(strays)}`));
        }, 10_000);
        pending.set(requestId, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
      });

      await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await request("authenticate", { methodId: "openmausbot-key", _meta: { apiKey: "fake-fixture-key" } });
      const session = await request("session/new", { cwd: scratch, mcpServers: [] });
      expect(session.sessionId).toEqual(expect.any(String));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "session/prompt",
        params: { sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] } })}\n`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          promptAtGate,
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`prompt did not reach the gate: ${JSON.stringify(paths)}`)), 10_000); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      expect(tunnels.length).toBeGreaterThan(0);
      expect(paths).toContain("/auth/exchange_user_api_key");
      expect(paths).toContain("/v1/models");
      expect(paths).toContain("/agent.v1.AgentService/RunSSE");
      const unexpectedErrors = errors
        .replace(/^(?:\(node:\d+\) )?ExperimentalWarning: Type Stripping is an experimental feature[^\n]*\r?\n?(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n?)?/gm, "")
        .trim();
      expect(unexpectedErrors).toBe("");
      expect(strays.filter((line) => !SDK_LOG_LINE.test(line)), "stdout: JSON-RPC frames and the SDK's own log lines only").toEqual([]);
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await waitForExit(child);
      for (const socket of sockets) socket.destroy();
      backend.closeAllConnections();
      gate.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => backend.close(() => resolve())),
        new Promise<void>((resolve) => gate.close(() => resolve())),
      ]);
    }
  }, 20_000);
});
