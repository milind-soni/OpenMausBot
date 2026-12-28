import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { TOOL_RESULT_MAX_CHARS, TOOL_RESULT_PREVIEW_CHARS, ToolResults } from "../tool-results.ts";
import { callRoute } from "./call-route.ts";
import { createInternalToolResultRoutes } from "./internal-tool-results.ts";

const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

describe("/api/internal/tool-result", () => {
  it("passes through non-matching paths and methods", async () => {
    const toolResults = new ToolResults();
    const route = createInternalToolResultRoutes({
      capability: { botId: "bot-a", threadId: "thread-1" },
      readBody: async () => undefined,
      toolResults,
    });
    expect((await callRoute(route, { method: "DELETE", path: "/api/internal/tool-result", auth })).status).toBe(404);
    expect((await callRoute(route, { method: "GET", path: "/api/internal/other", auth })).status).toBe(404);
  });

  it("validates POST payloads and saves bounded text for the owning bot conversation", async () => {
    const toolResults = new ToolResults(() => 1_000);
    let body: unknown;
    const route = createInternalToolResultRoutes({
      capability: { botId: "bot-a", threadId: "thread-1" },
      readBody: async () => body,
      toolResults,
    });

    for (const invalid of [
      undefined,
      null,
      [],
      {},
      { text: "" },
      { text: 42 },
      { text: "x".repeat(TOOL_RESULT_MAX_CHARS + 1) },
      { text: "ok", truncated: "yes" },
    ]) {
      body = invalid;
      expect(await callRoute(route, { method: "POST", path: "/api/internal/tool-result", auth })).toEqual({
        status: 400,
        body: { error: "Expected bounded text and an optional truncated boolean." },
      });
    }

    body = { text: "alpha output", truncated: true };
    const saved = await callRoute(route, { method: "POST", path: "/api/internal/tool-result", auth });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({
      length: 12,
      truncated: true,
    });
    expect(String(saved.body.id)).toMatch(/^r-[0-9a-f-]{36}$/);
  });

  it("validates GET queries, pages saved output for the owner, and isolates other conversations", async () => {
    const toolResults = new ToolResults(() => 2_000);
    const owner = { botId: "bot-a", threadId: "thread-1" };
    let body: unknown = { text: `${"a".repeat(TOOL_RESULT_PREVIEW_CHARS)}tail` };
    const ownerRoute = createInternalToolResultRoutes({
      capability: owner,
      readBody: async () => body,
      toolResults,
    });
    const peerRoute = createInternalToolResultRoutes({
      capability: { botId: "bot-a", threadId: "thread-2" },
      readBody: async () => undefined,
      toolResults,
    });

    const saved = await callRoute(ownerRoute, { method: "POST", path: "/api/internal/tool-result", auth });
    const id = String(saved.body.id);

    for (const badPath of [
      "/api/internal/tool-result",
      "/api/internal/tool-result?id=bad-id&offset=0",
      `/api/internal/tool-result?id=${id}&offset=-1`,
      `/api/internal/tool-result?id=${id}&offset=1.5`,
      `/api/internal/tool-result?id=${id}&offset=abc`,
    ]) {
      expect(await callRoute(ownerRoute, { method: "GET", path: badPath, auth })).toEqual({
        status: 400,
        body: { error: "Expected a saved result id and a non-negative integer offset." },
      });
    }

    const page1 = await callRoute(ownerRoute, { method: "GET", path: `/api/internal/tool-result?id=${id}`, auth });
    expect(page1.status).toBe(200);
    expect(page1.body).toMatchObject({ id, offset: 0, nextOffset: TOOL_RESULT_PREVIEW_CHARS });

    const page2 = await callRoute(ownerRoute, {
      method: "GET",
      path: `/api/internal/tool-result?id=${id}&offset=${TOOL_RESULT_PREVIEW_CHARS}`,
      auth,
    });
    expect(page2.status).toBe(200);
    expect(page2.body).toMatchObject({ id, text: "tail", offset: TOOL_RESULT_PREVIEW_CHARS });

    const outOfRange = await callRoute(ownerRoute, {
      method: "GET",
      path: `/api/internal/tool-result?id=${id}&offset=${TOOL_RESULT_PREVIEW_CHARS + 100}`,
      auth,
    });
    expect(outOfRange.status).toBe(404);

    const wrongThread = await callRoute(peerRoute, { method: "GET", path: `/api/internal/tool-result?id=${id}&offset=0`, auth });
    expect(wrongThread.status).toBe(404);
  });
});
