import { describe, expect, it, vi } from "vitest";
import type { DecisionRow } from "../decision-log.ts";
import { callRoute } from "./call-route.ts";
import { createInternalTeamSetupRoutes, type InternalTeamSetupDeps } from "./internal-team-setup.ts";

const AUTH = { kind: "loopback", scopes: ["admin", "client"] } as const;
const CHIEF = { id: "chief-1", name: "Chief", color: "teal" } as const;

function buildDeps(options: {
  body?: unknown;
  group?: boolean;
  missingChief?: boolean;
  owned?: boolean;
  proposed?: unknown;
} = {}) {
  const decisions: Array<Omit<DecisionRow, "at">> = [];
  const submit = vi.fn(async () => (options.proposed ?? {
    state: "pending",
    requestId: "req-1",
    detail: "Set up Ops team",
    applied: false,
  }) as never);
  const submitDeletion = vi.fn(async () => (options.proposed ?? {
    state: "applied",
    requestId: "req-2",
    detail: "Remove unused helper",
    appliedBy: "level",
  }) as never);

  const deps: InternalTeamSetupDeps = {
    readBody: async () => options.body ?? {},
    threadId: "t-chief",
    bot: () => (options.missingChief ? null : CHIEF),
    connectorThread: () => (options.owned === false ? null : (options.group ? { group: { id: "room-1" } } : {})),
    canCommit: () => true,
    teamSetupRequests: { submit, submitDeletion },
    appendDecision: (row) => decisions.push(row),
  };
  return { deps, decisions, submit, submitDeletion };
}

describe("internal team-setup and bot-deletion routes", () => {
  it("falls through with 404 on unmatched paths or methods", async () => {
    const handler = createInternalTeamSetupRoutes(buildDeps().deps);
    expect(await callRoute(handler, { method: "GET", path: "/api/internal/team-setup-requests", auth: AUTH }))
      .toEqual({ status: 404, body: { error: "no route for GET /api/internal/team-setup-requests" } });
    expect(await callRoute(handler, { method: "POST", path: "/api/internal/other", auth: AUTH }))
      .toEqual({ status: 404, body: { error: "no route for POST /api/internal/other" } });
  });

  it("validates payloads and records pending team setup requests", async () => {
    const invalid = await callRoute(
      createInternalTeamSetupRoutes(buildDeps({ body: { plan: {}, extra: true } }).deps),
      { method: "POST", path: "/api/internal/team-setup-requests", auth: AUTH },
    );
    expect(invalid).toEqual({ status: 400, body: { error: "Invalid team setup request" } });

    const missingChief = buildDeps({ body: { plan: { name: "Ops" } }, missingChief: true });
    expect(await callRoute(createInternalTeamSetupRoutes(missingChief.deps), {
      method: "POST", path: "/api/internal/team-setup-requests", auth: AUTH,
    })).toEqual({ status: 403, body: { error: "Source conversation no longer belongs to the Chief" } });
    expect(missingChief.submit).not.toHaveBeenCalled();
    expect(missingChief.decisions).toEqual([]);

    const unownedThread = buildDeps({ body: { plan: { name: "Ops" } }, owned: false });
    expect(await callRoute(createInternalTeamSetupRoutes(unownedThread.deps), {
      method: "POST", path: "/api/internal/team-setup-requests", auth: AUTH,
    })).toEqual({ status: 403, body: { error: "Source conversation no longer belongs to the Chief" } });
    expect(unownedThread.submit).not.toHaveBeenCalled();
    expect(unownedThread.decisions).toEqual([]);

    const { deps, decisions, submit } = buildDeps({
      body: { plan: { name: "Ops" } },
      group: true,
    });
    const created = await callRoute(createInternalTeamSetupRoutes(deps), {
      method: "POST", path: "/api/internal/team-setup-requests", auth: AUTH,
    });
    expect(created).toEqual({
      status: 201,
      body: { state: "pending", requestId: "req-1", detail: "Set up Ops team", applied: false },
    });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      botId: CHIEF.id,
      threadId: "t-chief",
      plan: { name: "Ops" },
      from: { botId: CHIEF.id, name: CHIEF.name, color: CHIEF.color },
    }));
    expect(decisions).toEqual([{
      threadId: "t-chief",
      requestId: "req-1",
      botId: CHIEF.id,
      tool: "set_up_team",
      summary: "Set up Ops team",
      decision: "card-shown",
      source: "profile",
    }]);
  });

  it("validates payloads and records applied bot deletion requests", async () => {
    for (const badBody of [
      { targetBotId: "", reason: "unused" },
      { targetBotId: "bot-2", reason: "   " },
      { targetBotId: "bot-2", reason: "a".repeat(501) },
      { targetBotId: "bot-2", reason: "unused", extra: 1 },
    ]) {
      const invalid = await callRoute(
        createInternalTeamSetupRoutes(buildDeps({ body: badBody }).deps),
        { method: "POST", path: "/api/internal/bot-deletion-requests", auth: AUTH },
      );
      expect(invalid).toEqual({ status: 400, body: { error: "An exact bot id and deletion reason are required" } });
    }

    const { deps, decisions, submitDeletion } = buildDeps({
      body: { targetBotId: "bot-2", reason: "  retired assistant  " },
    });
    const created = await callRoute(createInternalTeamSetupRoutes(deps), {
      method: "POST", path: "/api/internal/bot-deletion-requests", auth: AUTH,
    });
    expect(created).toEqual({
      status: 201,
      body: { state: "applied", requestId: "req-2", detail: "Remove unused helper", appliedBy: "level" },
    });
    expect(submitDeletion).toHaveBeenCalledWith(expect.objectContaining({
      botId: CHIEF.id,
      threadId: "t-chief",
      targetBotId: "bot-2",
      reason: "retired assistant",
    }));
    expect(decisions).toEqual([{
      threadId: "t-chief",
      requestId: "req-2",
      botId: CHIEF.id,
      tool: "delete_bot",
      summary: "Remove unused helper",
      decision: "auto-approved",
      source: "level",
    }]);
  });
});

describe("a setup the team's rules may refuse", () => {
  it("hands the rule to the service, which knows what the setup asks for", async () => {
    const { deps, submit } = buildDeps({ body: { plan: { name: "Ops" } } });
    const refusal = () => "Only admins of Acme can make bots.";
    await callRoute(createInternalTeamSetupRoutes({ ...deps, refusal }), { method: "POST", path: "/api/internal/team-setup-requests", auth: AUTH });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ refusal }));
    const deletion = buildDeps({ body: { targetBotId: "bot-2", reason: "unused" } });
    await callRoute(createInternalTeamSetupRoutes({ ...deletion.deps, refusal }), { method: "POST", path: "/api/internal/bot-deletion-requests", auth: AUTH });
    expect(deletion.submitDeletion).toHaveBeenCalledWith(expect.objectContaining({ refusal }));
  });
});
