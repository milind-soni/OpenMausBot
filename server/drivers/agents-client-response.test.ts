import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { createHarnessClient } from "./agents-client.ts";
import { agentsMcp } from "./agents-mcp.ts";
import { waitForExit } from "../testing/cleanup.ts";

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
  it("exposes the local action only in the opted-in stdio proxy and sends no generic tool receipt", async () => {
    const { url, paths } = await fixture('{"outcome":"completed","result":{"observation":"fixture"}}');
    const env = {
      OMB_HARNESS_URL: url, OMB_COMMS_TOKEN: "ordinary",
      OMB_LOCAL_TURN_ACTION: "1", OMB_LOCAL_TURN_ACTION_TOKEN: "per-turn-fixture",
    };
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "local_turn_action", arguments: { payload: { marker: "fixture" } },
    } };
    const shared = agentsMcp(env);
    expect(await shared(list)).not.toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: "local_turn_action" })]) } });
    expect(await shared(call)).toMatchObject({ id: 2, error: { code: -32602 } });

    const path = fileURLToPath(new URL("./agents-proxy.ts", import.meta.url));
    const proxy = spawn(process.execPath, ["--experimental-strip-types", path], { env, stdio: ["pipe", "pipe", "ignore"] });
    const lines = createInterface({ input: proxy.stdout });
    const replies = lines[Symbol.asyncIterator]();
    const send = async (message: object): Promise<unknown> => {
      proxy.stdin.write(JSON.stringify(message) + "\n");
      const reply = await replies.next();
      if (reply.done) throw new Error("stdio proxy exited without a reply");
      return JSON.parse(reply.value);
    };
    try {
      expect(await send(list)).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: "local_turn_action" })]) } });
      expect(await send({ ...call, params: { ...call.params, arguments: { ...call.params.arguments, botId: "fabricated" } } }))
        .toMatchObject({ id: 2, result: { isError: true } });
      expect(paths).toEqual([]);
      expect(await send(call)).toMatchObject({ id: 2, result: { isError: false, content: [
        { text: '{"outcome":"completed","result":{"observation":"fixture"}}' },
      ] } });
      expect(paths).toEqual(["/api/internal/local-turn-action"]);
    } finally {
      lines.close();
      proxy.stdin.end();
      await waitForExit(proxy, { signal: "SIGTERM" });
    }
  });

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
