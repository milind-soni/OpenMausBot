import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { agentsMcp } from "./agents-mcp.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
});

async function fixture(approval: { decision: "allow" | "deny"; message?: string }) {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!);
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/api/internal/tool-approval") response.end(JSON.stringify(approval));
    else if (request.url === "/api/internal/attach-file") response.end(JSON.stringify({ name: "report.txt", bytes: 42 }));
    else response.end("{}");
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const handle = agentsMcp({
    OMB_HARNESS_URL: url, OMB_COMMS_TOKEN: "fixture-token", OMB_BOT_ID: "fixture-bot",
    OMB_THREAD_ID: "fixture-thread", OMB_TOOL_APPROVAL: "1",
  });
  return { handle, paths };
}

const callAttach = (handle: ReturnType<typeof agentsMcp>) => handle({
  jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "attach_file", arguments: { path: "/fixture/report.txt" } },
});

describe("agents MCP approval policy gate", () => {
  it("runs the tool after the harness allows it", async () => {
    const { handle, paths } = await fixture({ decision: "allow" });
    expect(await callAttach(handle)).toMatchObject({
      id: 1, result: { isError: false, content: [{ text: "Attached report.txt (42 bytes). It now appears in the chat with a preview." }] },
    });
    expect(paths[0]).toBe("/api/internal/tool-approval");
  });

  it("does not run the tool when the harness or the person denies it", async () => {
    const { handle, paths } = await fixture({ decision: "deny", message: "The person denied this tool call." });
    expect(await callAttach(handle)).toMatchObject({
      id: 1, result: { isError: true, content: [{ text: "The person denied this tool call." }] },
    });
    expect(paths).toContain("/api/internal/tool-approval");
    expect(paths).not.toContain("/api/internal/attach-file");
  });
});
