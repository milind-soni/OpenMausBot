import { describe, expect, it } from "vitest";

import { RemoteMcpClient } from "./mcp-http.ts";

/** A fetch that records the options of every call and answers `answer(url)`. */
function recordingFetch(answer: (url: string) => Response): { calls: Array<{ url: string; init?: RequestInit }>; fetch: typeof fetch } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const record: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return answer(String(input));
  };
  return { calls, fetch: record };
}

const redirectAnswer = () => new Response(null, { status: 307, headers: { location: "http://elsewhere.example.test/mcp" } });

describe("a remote server's redirects", () => {
  it("never follows one with the configured headers on a streamable-HTTP POST", async () => {
    const { calls, fetch } = recordingFetch(redirectAnswer);
    const client = new RemoteMcpClient({ type: "http", url: "https://mcp.example.test/mcp", headers: { "x-api-key": "fixture-key" } }, { fetch });
    try {
      await client.initialize("t", AbortSignal.timeout(5_000)).catch(() => undefined);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call.init?.redirect, call.url).toBe("manual");
    } finally {
      await client.close();
    }
  });

  it("never follows one when opening the SSE stream", async () => {
    const { calls, fetch } = recordingFetch(() => new Response("event: endpoint\ndata: /messages\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }));
    const client = new RemoteMcpClient({ type: "sse", url: "https://mcp.example.test/sse", headers: { authorization: "Bearer fixture-key" } }, { fetch });
    try {
      await client.initialize("t", AbortSignal.timeout(5_000)).catch(() => undefined);
      const opening = calls.find((call) => call.init?.method === "GET");
      expect(opening?.init?.redirect).toBe("manual");
    } finally {
      await client.close();
    }
  });

  it("never follows one on the DELETE that ends a streamable-HTTP session", async () => {
    const { calls, fetch } = recordingFetch((url) => url.endsWith("/mcp")
      ? new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { headers: { "content-type": "application/json", "mcp-session-id": "session-1" } })
      : new Response(null, { status: 204 }));
    const client = new RemoteMcpClient({ type: "http", url: "https://mcp.example.test/mcp", headers: {} }, { fetch });
    await client.initialize("t", AbortSignal.timeout(5_000));
    await client.close();
    const closing = calls.find((call) => call.init?.method === "DELETE");
    expect(closing?.init?.redirect).toBe("manual");
  });

  it("answers a redirect as a plain HTTP status, so a server that moved is not read", async () => {
    const { fetch } = recordingFetch(() => new Response("moved", { status: 301, headers: { location: "https://elsewhere.example.test/mcp" } }));
    const client = new RemoteMcpClient({ type: "http", url: "https://mcp.example.test/mcp", headers: {} }, { fetch });
    try {
      const failure = await client.initialize("t", AbortSignal.timeout(5_000)).catch((error: unknown) => error);
      expect(failure).toMatchObject({ kind: "status", status: 301 });
    } finally {
      await client.close();
    }
  });
});
