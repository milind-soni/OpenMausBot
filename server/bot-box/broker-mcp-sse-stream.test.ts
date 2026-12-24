import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";

import { McpSseEndpointError, rewriteMcpSseEndpoint } from "./broker-mcp-sse.ts";

async function rewrite(chunks: Buffer[], upstream = "https://mcp.example/service/sse") {
  const endpoints: string[] = [];
  const stream = Readable.from(chunks).pipe(rewriteMcpSseEndpoint(new URL(upstream), (endpoint) => {
    endpoints.push(endpoint.href);
    return "/b/test-token/mcp-orders/.mcp-sse/session";
  }));
  let text = "";
  for await (const chunk of stream) text += chunk;
  return { text, endpoints };
}

describe("legacy MCP SSE endpoint rewriting", () => {
  it("handles UTF-8, BOM and CRLF split across chunks while preserving later messages", async () => {
    const message = 'event: message\ndata: {"text":"订单已找到"}\n\n';
    const source = Buffer.from("\uFEFF: ready\r\n\r\nevent: endpoint\r\ndata: /messages/?session_id=abc\r\n\r\n" + message);
    const result = await rewrite([...source].map((byte) => Buffer.from([byte])));
    expect(result.endpoints).toEqual(["https://mcp.example/messages/?session_id=abc"]);
    expect(result.text).toBe(": ready\n\nevent: endpoint\ndata: /b/test-token/mcp-orders/.mcp-sse/session\n\n" + message);
  });

  it("resolves a relative endpoint against the configured upstream and retains event metadata", async () => {
    const result = await rewrite([Buffer.from("id: first\nevent: endpoint\nretry: 3000\ndata: messages?session_id=two\n\n")]);
    expect(result.endpoints).toEqual(["https://mcp.example/service/messages?session_id=two"]);
    expect(result.text).toBe("id: first\nevent: endpoint\nretry: 3000\ndata: /b/test-token/mcp-orders/.mcp-sse/session\n\n");
  });

  it("forwards endpoint blocks without data while waiting for an announcement", async () => {
    const prelude = "event: endpoint\n\nid: waiting\nevent: endpoint\nretry: 3000\n\n";
    const message = 'event: message\ndata: {"ready":true}\n\n';
    const result = await rewrite([Buffer.from(prelude + "event: endpoint\ndata: ?session_id=abc\n\n" + message)]);
    expect(result.endpoints).toEqual(["https://mcp.example/service/sse?session_id=abc"]);
    expect(result.text).toBe(prelude + "event: endpoint\ndata: /b/test-token/mcp-orders/.mcp-sse/session\n\n" + message);
  });

  it("only registers an endpoint on the configured origin without embedded credentials", async () => {
    for (const endpoint of ["", "https://different.example/messages", "https://user:password@mcp.example/messages"]) {
      await expect(rewrite([Buffer.from(`event: endpoint\ndata: ${endpoint}\n\n`)])).rejects.toThrow("Invalid MCP SSE endpoint");
    }
  });

  it("holds what comes before the announcement until the address is checked", () => {
    const stream = rewriteMcpSseEndpoint(new URL("https://mcp.example/sse"), () => "/b/test-token/mcp-orders/.mcp-sse/session");
    stream.write(Buffer.from(": ready\n\n"));
    expect(stream.read()).toBeNull();
    stream.write(Buffer.from("event: endpoint\ndata: /messages\n\n"));
    expect(String(stream.read())).toBe(": ready\n\nevent: endpoint\ndata: /b/test-token/mcp-orders/.mcp-sse/session\n\n");
  });

  it("refuses an address on another scheme, host or port with a named error", async () => {
    for (const endpoint of ["http://mcp.example/messages", "https://mcp.example:8443/messages", "//other.example/messages", "\\\\other.example/messages", "blob:https://mcp.example/123"]) {
      const result = rewrite([Buffer.from(`event: endpoint\ndata: ${endpoint}\n\n`)]);
      await expect(result).rejects.toBeInstanceOf(McpSseEndpointError);
      await expect(result).rejects.toThrow("not its own origin https://mcp.example");
    }
  });

  it("bounds an unfinished opening event instead of retaining an unbounded stream", async () => {
    await expect(rewrite([Buffer.from(`data: ${"x".repeat(64 * 1024)}`)])).rejects.toThrow("opening event is too large");
  });
});
