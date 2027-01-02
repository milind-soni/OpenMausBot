import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { callRoute } from "./call-route.ts";
import { createInternalToolApprovalRoutes, type InternalToolApprovalRouteDeps } from "./internal-tool-approval.ts";

const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const sender = { id: "bot-a", name: "A" } as BotRecord;

const deps = (over: Partial<InternalToolApprovalRouteDeps> = {}): InternalToolApprovalRouteDeps => ({
  sender,
  threadId: "thread-1",
  ownsThread: (botId, threadId) => botId === sender.id && threadId === "thread-1",
  readBody: async () => ({ tool: "Bash" }),
  approve: async () => ({ status: 200, body: { decision: "allow" } }),
  ...over,
});

describe("/api/internal/tool-approval", () => {
  it("passes through a method or path that is not its own", async () => {
    const route = createInternalToolApprovalRoutes(deps());
    expect((await callRoute(route, { method: "GET", path: "/api/internal/tool-approval", auth })).status).toBe(404);
    expect((await callRoute(route, { method: "POST", path: "/api/internal/tool-result", auth })).status).toBe(404);
  });

  it("answers with the gate's own status and body, for the sender and thread of its capability", async () => {
    const asked: unknown[] = [];
    const route = createInternalToolApprovalRoutes(deps({
      approve: async (who, threadId, raw) => {
        asked.push([who.id, threadId, raw]);
        return { status: 409, body: { error: "no approval is waiting" } };
      },
    }));
    expect(await callRoute(route, { method: "POST", path: "/api/internal/tool-approval", auth }))
      .toEqual({ status: 409, body: { error: "no approval is waiting" } });
    expect(asked).toEqual([["bot-a", "thread-1", { tool: "Bash" }]]);
  });

  it("refuses a conversation the sender does not own", async () => {
    const route = createInternalToolApprovalRoutes(deps({ ownsThread: () => false }));
    expect(await callRoute(route, { method: "POST", path: "/api/internal/tool-approval", auth })).toEqual({
      status: 403, body: { error: "source conversation does not belong to sender" },
    });
  });
});
