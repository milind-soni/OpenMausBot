import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { createHarnessClient } from "./agents-client.ts";
import { agentsMcp } from "./agents-mcp.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
});

async function fixture(body: string, status = 200) {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!);
    request.resume();
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body);
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, paths };
}

describe("agents harness response validation", () => {
  it.each(["", "{ unfinished", "null", "[]"])("does not announce an attached file after a successful HTTP response with body %j", async (body) => {
    const { url, paths } = await fixture(body);
    const handle = agentsMcp({ OMB_HARNESS_URL: url, OMB_COMMS_TOKEN: "fixture-token", OMB_BOT_ID: "fixture-bot", OMB_THREAD_ID: "fixture-thread" });
    const reply = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "attach_file", arguments: { path: "/fixture/report.txt" } } });
    expect(paths).toContain("/api/internal/attach-file");
    expect(reply).toMatchObject({ id: 1, result: { isError: true, content: [{ type: "text", text: "Harness returned an invalid JSON object (HTTP 200)." }] } });
  });

  it("passes a confirmed attachment through the actual agents MCP call", async () => {
    const { url } = await fixture(JSON.stringify({ name: "report.txt", bytes: 42 }));
    const handle = agentsMcp({ OMB_HARNESS_URL: url, OMB_COMMS_TOKEN: "fixture-token", OMB_BOT_ID: "fixture-bot", OMB_THREAD_ID: "fixture-thread" });
    const reply = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "attach_file", arguments: { path: "/fixture/report.txt" } } });
    expect(reply).toMatchObject({ id: 2, result: { isError: false, content: [{ text: "Attached report.txt (42 bytes). It now appears in the chat with a preview." }] } });
  });

  it.each(["upstream unavailable", "null", "[]"])("keeps a refused HTTP status with a non-object body %j", async (body) => {
    const { url } = await fixture(body, 503);
    const client = createHarnessClient(url, "fixture-token");
    await expect(client.apiResponse("/api/internal/attach-file")).resolves.toEqual({ ok: false, status: 503, body: {} });
    await expect(client.api("/api/internal/attach-file")).rejects.toThrow("HTTP 503");
  });

  it("keeps a JSON refusal's original error", async () => {
    const { url } = await fixture(JSON.stringify({ error: "File is not in the working folder." }), 403);
    await expect(createHarnessClient(url, "fixture-token").api("/api/internal/attach-file")).rejects.toThrow("File is not in the working folder.");
  });
});
