import { describe, expect, it, vi } from "vitest";
import type { DecisionRow } from "../decision-log.ts";
import { callRoute } from "./call-route.ts";
import {
  createInternalProfileModelRoutes,
  type InternalProfileModelDeps,
} from "./internal-profile-model.ts";

const AUTH = { kind: "loopback", scopes: ["admin", "client"] } as const;
const SENDER = { id: "bot-1", name: "Scout", color: "teal" } as const;

function buildDeps(options: {
  body?: unknown;
  group?: boolean;
  missingBot?: boolean;
  owned?: boolean;
  targetRefusal?: string | null;
  editRefusal?: string | null;
  profileResult?: unknown;
  modelResult?: unknown;
} = {}) {
  const decisions: Array<Omit<DecisionRow, "at">> = [];
  const profileSubmit = vi.fn(() => (options.profileResult ?? {
    requestId: "req-prof-1",
    messageId: "msg-1",
    title: "Update profile",
    summary: "Speak replies off",
    detail: "Disable spoken replies",
    state: "pending",
  }) as never);
  const modelSubmit = vi.fn(() => (options.modelResult ?? {
    requestId: "req-mod-1",
    messageId: "msg-2",
    title: "Change model",
    summary: "Switch default model",
    detail: "Use fast model",
    state: "applied",
  }) as never);
  const validateProfileTarget = vi.fn(() => options.targetRefusal ?? null);

  const deps: InternalProfileModelDeps = {
    readBody: async () => options.body ?? {},
    bot: (id) => (options.missingBot || id !== SENDER.id ? null : SENDER),
    connectorThread: () => (options.owned === false ? null : (options.group ? { group: { id: "room-1" } } : {})),
    validateProfileTarget,
    editRefusal: () => options.editRefusal ?? null,
    profileRequests: { submit: profileSubmit },
    modelRequests: { submit: modelSubmit },
    appendDecision: (row) => decisions.push(row),
  };

  return { deps, decisions, profileSubmit, modelSubmit, validateProfileTarget };
}

describe("internal profile and model routes", () => {
  it("falls through with 404 on unmatched methods or paths", async () => {
    const handler = createInternalProfileModelRoutes(buildDeps().deps);
    expect(await callRoute(handler, { method: "GET", path: "/api/internal/profile-requests", auth: AUTH }))
      .toEqual({ status: 404, body: { error: "no route for GET /api/internal/profile-requests" } });
    expect(await callRoute(handler, { method: "GET", path: "/api/internal/model-requests", auth: AUTH }))
      .toEqual({ status: 404, body: { error: "no route for GET /api/internal/model-requests" } });
    expect(await callRoute(handler, { method: "POST", path: "/api/internal/other", auth: AUTH }))
      .toEqual({ status: 404, body: { error: "no route for POST /api/internal/other" } });
  });

  it("rejects invalid payloads and unknown or unowned senders for profile requests", async () => {
    const invalid = await callRoute(
      createInternalProfileModelRoutes(buildDeps({
        body: { fromBotId: "bot-1", fromThreadId: "t-1", changes: {}, reason: "ok", extra: true },
      }).deps),
      { method: "POST", path: "/api/internal/profile-requests", auth: AUTH },
    );
    expect(invalid).toEqual({ status: 400, body: { error: "invalid profile proposal" } });

    const missingBot = buildDeps({
      body: { fromBotId: "bot-1", fromThreadId: "t-1", changes: {}, reason: "ok" },
      missingBot: true,
    });
    expect(await callRoute(createInternalProfileModelRoutes(missingBot.deps), {
      method: "POST", path: "/api/internal/profile-requests", auth: AUTH,
    })).toEqual({ status: 403, body: { error: "unknown sender" } });
    expect(missingBot.profileSubmit).not.toHaveBeenCalled();

    const unowned = buildDeps({
      body: { fromBotId: "bot-1", fromThreadId: "t-1", changes: {}, reason: "ok" },
      owned: false,
    });
    expect(await callRoute(createInternalProfileModelRoutes(unowned.deps), {
      method: "POST", path: "/api/internal/profile-requests", auth: AUTH,
    })).toEqual({ status: 403, body: { error: "source conversation does not belong to sender" } });
    expect(unowned.profileSubmit).not.toHaveBeenCalled();
  });

  it("supports targetCheck and submits profile proposals with decision logging", async () => {
    const selfCheck = buildDeps({
      body: { fromBotId: "bot-1", fromThreadId: "t-1", changes: {}, reason: "ok", targetCheck: true },
      targetRefusal: "should not be called for self",
    });
    expect(await callRoute(createInternalProfileModelRoutes(selfCheck.deps), {
      method: "POST", path: "/api/internal/profile-requests", auth: AUTH,
    })).toEqual({ status: 200, body: { ok: true } });
    expect(selfCheck.validateProfileTarget).not.toHaveBeenCalled();
    expect(selfCheck.profileSubmit).not.toHaveBeenCalled();

    const deniedPeer = buildDeps({
      body: { fromBotId: "bot-1", fromThreadId: "t-1", forBotId: "bot-2", changes: {}, reason: "ok", targetCheck: true },
      targetRefusal: "Only Chief can edit peers",
    });
    expect(await callRoute(createInternalProfileModelRoutes(deniedPeer.deps), {
      method: "POST", path: "/api/internal/profile-requests", auth: AUTH,
    })).toEqual({ status: 403, body: { error: "Only Chief can edit peers" } });
    expect(deniedPeer.validateProfileTarget).toHaveBeenCalledWith("bot-1", "bot-2");

    const allowedPeer = buildDeps({
      body: { fromBotId: "bot-1", fromThreadId: "t-1", forBotId: "bot-2", changes: {}, reason: "ok", targetCheck: true },
      targetRefusal: null,
    });
    expect(await callRoute(createInternalProfileModelRoutes(allowedPeer.deps), {
      method: "POST", path: "/api/internal/profile-requests", auth: AUTH,
    })).toEqual({ status: 200, body: { ok: true } });

    const created = buildDeps({
      body: {
        fromBotId: "bot-1",
        fromThreadId: "t-room",
        forBotId: "  bot-2  ",
        changes: { speakReplies: false },
        reason: "quiet",
      },
      group: true,
    });
    expect(await callRoute(createInternalProfileModelRoutes(created.deps), {
      method: "POST", path: "/api/internal/profile-requests", auth: AUTH,
    })).toEqual({
      status: 201,
      body: {
        requestId: "req-prof-1",
        messageId: "msg-1",
        title: "Update profile",
        summary: "Speak replies off",
        detail: "Disable spoken replies",
        state: "pending",
      },
    });
    expect(created.profileSubmit).toHaveBeenCalledWith({
      botId: "bot-1",
      threadId: "t-room",
      targetBotId: "bot-2",
      changes: { speakReplies: false },
      reason: "quiet",
      from: { botId: "bot-1", name: "Scout", color: "teal" },
    });
    expect(created.decisions).toEqual([{
      threadId: "t-room",
      requestId: "req-prof-1",
      botId: "bot-1",
      botName: "Scout",
      tool: "update_profile",
      summary: "Disable spoken replies",
      decision: "card-shown",
      source: "profile",
    }]);
  });

  it("changes neither the profile nor the default model for someone who may not edit the bot", async () => {
    const body = { fromBotId: "bot-1", fromThreadId: "t-1", reason: "ok" };
    for (const [path, extra] of [
      ["/api/internal/profile-requests", { changes: { soul: "Mine now" } }],
      ["/api/internal/profile-requests", { changes: {}, targetCheck: true }],
      ["/api/internal/model-requests", { modelSelection: { instanceId: "claude", model: "fast" } }],
    ] as const) {
      const refused = buildDeps({ body: { ...body, ...extra }, editRefusal: "Only people who can edit Scout can change this." });
      expect(await callRoute(createInternalProfileModelRoutes(refused.deps), { method: "POST", path, auth: AUTH }))
        .toEqual({ status: 403, body: { error: "Only people who can edit Scout can change this." } });
      expect(refused.profileSubmit).not.toHaveBeenCalled();
      expect(refused.modelSubmit).not.toHaveBeenCalled();
    }
  });

  it("validates, guards, submits, and logs decisions for model requests", async () => {
    const invalid = await callRoute(
      createInternalProfileModelRoutes(buildDeps({
        body: { fromBotId: "", fromThreadId: "t-1", modelSelection: {}, reason: "ok" },
      }).deps),
      { method: "POST", path: "/api/internal/model-requests", auth: AUTH },
    );
    expect(invalid).toEqual({ status: 400, body: { error: "invalid model proposal" } });

    const missingBot = buildDeps({
      body: { fromBotId: "bot-1", fromThreadId: "t-1", modelSelection: {}, reason: "ok" },
      missingBot: true,
    });
    expect(await callRoute(createInternalProfileModelRoutes(missingBot.deps), {
      method: "POST", path: "/api/internal/model-requests", auth: AUTH,
    })).toEqual({ status: 403, body: { error: "unknown sender" } });
    expect(missingBot.modelSubmit).not.toHaveBeenCalled();

    const unowned = buildDeps({
      body: { fromBotId: "bot-1", fromThreadId: "t-1", modelSelection: {}, reason: "ok" },
      owned: false,
    });
    expect(await callRoute(createInternalProfileModelRoutes(unowned.deps), {
      method: "POST", path: "/api/internal/model-requests", auth: AUTH,
    })).toEqual({ status: 403, body: { error: "source conversation does not belong to sender" } });
    expect(unowned.modelSubmit).not.toHaveBeenCalled();

    const applied = buildDeps({
      body: {
        fromBotId: "bot-1",
        fromThreadId: "t-dm",
        forBotId: "   ",
        modelSelection: { instanceId: "inst-1", model: "m-1" },
        reason: "faster",
      },
      group: false,
    });
    expect(await callRoute(createInternalProfileModelRoutes(applied.deps), {
      method: "POST", path: "/api/internal/model-requests", auth: AUTH,
    })).toEqual({
      status: 201,
      body: {
        requestId: "req-mod-1",
        messageId: "msg-2",
        title: "Change model",
        summary: "Switch default model",
        detail: "Use fast model",
        state: "applied",
      },
    });
    expect(applied.modelSubmit).toHaveBeenCalledWith({
      botId: "bot-1",
      threadId: "t-dm",
      targetBotId: "bot-1",
      selection: { instanceId: "inst-1", model: "m-1" },
      reason: "faster",
      from: undefined,
    });
    expect(applied.decisions).toEqual([{
      threadId: "t-dm",
      requestId: "req-mod-1",
      botId: "bot-1",
      botName: "Scout",
      tool: "update_model",
      summary: "Use fast model",
      decision: "auto-approved",
      source: "full-access",
    }]);

    const levelApplied = buildDeps({
      body: {
        fromBotId: "bot-1",
        fromThreadId: "t-dm",
        modelSelection: { instanceId: "inst-1", model: "m-2" },
        reason: "policy",
      },
      modelResult: {
        requestId: "req-mod-2",
        messageId: "msg-3",
        title: "Change model",
        summary: "Switch default model",
        detail: "Use level-approved model",
        state: "applied",
        appliedBy: "level",
      },
    });
    expect(await callRoute(createInternalProfileModelRoutes(levelApplied.deps), {
      method: "POST", path: "/api/internal/model-requests", auth: AUTH,
    })).toMatchObject({ status: 201, body: { requestId: "req-mod-2", state: "applied", appliedBy: "level" } });
    expect(levelApplied.decisions).toEqual([{
      threadId: "t-dm",
      requestId: "req-mod-2",
      botId: "bot-1",
      botName: "Scout",
      tool: "update_model",
      summary: "Use level-approved model",
      decision: "auto-approved",
      source: "level",
    }]);
  });
});
