import { describe, expect, it } from "vitest";
import { formatQuestionAnswers } from "../../../shared/ask-question.ts";
import type { RuntimeEvent } from "../../contracts.ts";
import { parseAntigravityElicitationForm } from "../antigravity-elicitation.ts";
import {
  acpElicitationCapability,
  elicitationWireResult,
  openAcpElicitation,
  refuseAcpElicitation,
  type AcpElicitationSupport,
} from "./elicitation.ts";
import type { AcpAskFinish } from "./turn-state.ts";

function rig(elicitation?: boolean | AcpElicitationSupport) {
  const sent: any[] = [];
  const events: RuntimeEvent[] = [];
  const asks = new Map<string, AcpAskFinish>();
  let flushed = 0;
  const turn = {
    asks,
    controlsHost: false,
    flushAssistantText: () => { flushed += 1; },
  };
  const base = () => ({
    eventId: "ev-1",
    provider: "antigravityAgent",
    threadId: "t-1",
    turnId: "turn-1",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const open = (msg: { id?: unknown; method?: unknown; params?: unknown }) =>
    openAcpElicitation(msg, { elicitation, displayName: "Google Gemini (Antigravity)" }, turn, (frame) => sent.push(frame), (event) => events.push(event), base);
  return { sent, events, asks, open, getFlushed: () => flushed };
}

describe("ACP elicitation", () => {
  it("advertises only elicitation.form capability when enabled and never url", () => {
    expect(acpElicitationCapability(undefined)).toEqual({});
    expect(acpElicitationCapability(false)).toEqual({});
    expect(acpElicitationCapability(true)).toEqual({ elicitation: { form: {} } });
    expect(acpElicitationCapability({ parseForm: parseAntigravityElicitationForm })).toEqual({ elicitation: { form: {} } });
    expect(acpElicitationCapability(true)).not.toHaveProperty("elicitation.url");
  });

  it("formats flat replies for elicitation/create and nested replies for legacy methods", () => {
    expect(elicitationWireResult("elicitation/create", { action: "accept", content: { q1: "1" } })).toEqual({
      action: "accept",
      content: { q1: "1" },
    });
    expect(elicitationWireResult("session/elicitation", { action: "decline" })).toEqual({
      action: { action: "decline" },
    });
    expect(elicitationWireResult("_session/elicitation", { action: "cancel" })).toEqual({
      action: { action: "cancel" },
    });
  });

  it("ignores elicitation requests when disabled on AcpSupport", () => {
    const r = rig(undefined);
    expect(r.open({ id: 1, method: "elicitation/create", params: { mode: "form" } })).toBe(false);
    expect(refuseAcpElicitation({ id: 1, method: "elicitation/create" }, undefined, (frame) => r.sent.push(frame))).toBe(false);
    expect(r.sent).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it("cancels elicitation requests arriving between turns with the right wire shape", () => {
    const sent: any[] = [];
    expect(refuseAcpElicitation({ id: 10, method: "elicitation/create" }, true, (frame) => sent.push(frame))).toBe(true);
    expect(refuseAcpElicitation({ id: 11, method: "session/elicitation" }, true, (frame) => sent.push(frame))).toBe(true);
    expect(refuseAcpElicitation({ id: 12, method: "_session/elicitation" }, true, (frame) => sent.push(frame))).toBe(true);
    expect(sent).toEqual([
      { jsonrpc: "2.0", id: 10, result: { action: "cancel" } },
      { jsonrpc: "2.0", id: 11, result: { action: { action: "cancel" } } },
      { jsonrpc: "2.0", id: 12, result: { action: { action: "cancel" } } },
    ]);
  });

  it("declines URL elicitations with runtime.notice (never -32602) and filters non-https URLs", () => {
    const r = rig(true);
    expect(r.open({
      id: 20,
      method: "elicitation/create",
      params: { mode: "url", url: "https://example.com/auth", serverName: "github", message: "Sign in" },
    })).toBe(true);
    expect(r.open({
      id: 21,
      method: "session/elicitation",
      params: { mode: "url", url: "javascript:alert(1)" },
    })).toBe(true);

    expect(r.sent).toEqual([
      { jsonrpc: "2.0", id: 20, result: { action: "decline" } },
      { jsonrpc: "2.0", id: 21, result: { action: { action: "decline" } } },
    ]);
    expect(r.events).toHaveLength(2);
    expect(r.events[0]).toMatchObject({
      type: "runtime.notice",
      text: { key: "chat.notice.elicitationUrlDeclinedWithUrl", params: { server: "github", url: "https://example.com/auth" } },
    });
    expect(r.events[1]).toMatchObject({
      type: "runtime.notice",
      text: { key: "chat.notice.elicitationUrlDeclined", params: { server: "Google Gemini (Antigravity)" } },
    });
  });

  it("declines unaskable or invalid schemas with runtime.notice (never -32602)", () => {
    const r = rig({ parseForm: parseAntigravityElicitationForm });
    expect(r.open({
      id: 30,
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Provide token",
        requestedSchema: { type: "object", properties: { api_key: { type: "string" } }, required: ["api_key"] },
      },
    })).toBe(true);
    expect(r.open({
      id: 31,
      method: "elicitation/create",
      params: { mode: "form", requestedSchema: null },
    })).toBe(true);

    expect(r.sent).toEqual([
      { jsonrpc: "2.0", id: 30, result: { action: "decline" } },
      { jsonrpc: "2.0", id: 31, result: { action: "decline" } },
    ]);
    expect(r.events[0]).toMatchObject({
      type: "runtime.notice",
      text: { key: "chat.notice.elicitationFormDeclinedOneMessage", params: { server: "Google Gemini (Antigravity)", message: "Provide token" } },
    });
    expect(r.events[1]).toMatchObject({
      type: "runtime.notice",
      text: { key: "chat.notice.elicitationFormDeclinedOne", params: { server: "Google Gemini (Antigravity)" } },
    });
  });

  it("opens QuestionCard for elicitation/create and handles accept, decline, and system cancel", () => {
    const r = rig({ parseForm: parseAntigravityElicitationForm });
    const params = {
      mode: "form",
      message: "The agent has 1 question.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string", title: "Pick a color", oneOf: [{ const: "1", title: "Blue" }, { const: "2", title: "Green" }] },
          q1_other: { type: "string", title: "Other" },
        },
      },
    };

    expect(r.open({ id: 40, method: "elicitation/create", params })).toBe(true);
    expect(r.getFlushed()).toBe(1);
    const opened = r.events[0] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(opened).toMatchObject({
      type: "request.opened",
      requestType: "question",
      tool: "ask_user",
      summary: "Pick a color",
      choices: ["Blue", "Green"],
      declinable: true,
      requiresExplicitApproval: true,
    });
    const finish = r.asks.get(opened.requestId!)!;
    expect(finish("answer", "user", formatQuestionAnswers(opened.questions!, [["Green"]]))).toBe("answered");
    expect(r.sent[0]).toEqual({ jsonrpc: "2.0", id: 40, result: { action: "accept", content: { q1: "2" } } });

    // User decline -> action: "decline"
    expect(r.open({ id: 41, method: "session/elicitation", params })).toBe(true);
    const opened2 = r.events[2] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(r.asks.get(opened2.requestId!)!("deny", "user")).toBe("rejected");
    expect(r.sent[1]).toEqual({ jsonrpc: "2.0", id: 41, result: { action: { action: "decline" } } });

    // System cancel (turn interrupted/settled) -> action: "cancel"
    expect(r.open({ id: 42, method: "_session/elicitation", params })).toBe(true);
    const opened3 = r.events[4] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(r.asks.get(opened3.requestId!)!("cancel", "system")).toBe("rejected");
    expect(r.sent[2]).toEqual({ jsonrpc: "2.0", id: 42, result: { action: { action: "cancel" } } });
  });

  it("opens an explicit confirmation card for an empty-properties form", () => {
    const r = rig(true);
    expect(r.open({
      id: 50,
      method: "elicitation/create",
      params: { mode: "form", serverName: "github", message: "Allow access?", requestedSchema: { type: "object", properties: {} } },
    })).toBe(true);
    const opened = r.events[0] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(opened).toMatchObject({
      type: "request.opened",
      requestType: "permission",
      tool: "mcp__github",
      summary: "github: Allow access?",
      requiresExplicitApproval: true,
    });
    expect(r.asks.get(opened.requestId!)!("allow", "user")).toBe("allowed-once");
    expect(r.sent[0]).toEqual({ jsonrpc: "2.0", id: 50, result: { action: "accept", content: {} } });

    // Benign metadata/bounds that still accept {} also open confirmation.
    expect(r.open({
      id: 51,
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Confirm?",
        requestedSchema: {
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
          minProperties: 0,
          maxProperties: 0,
        },
      },
    })).toBe(true);
    expect(r.events.at(-1)).toMatchObject({ type: "request.opened", requestType: "permission" });
  });

  it("declines empty-properties forms with unsupported or unsatisfiable root schema constraints", () => {
    const invalidSchemas: Record<string, unknown>[] = [
      { type: "object", properties: {}, minProperties: 1 },
      { type: "object", properties: {}, maxProperties: -1 },
      { type: "object", properties: {}, maxProperties: 1.5 },
      { type: "object", properties: {}, allOf: [{ required: ["a"] }] },
      { type: "object", properties: {}, anyOf: [{ required: ["a"] }] },
      { type: "object", properties: {}, oneOf: [{ required: ["a"] }] },
      { type: "object", properties: {}, not: {} },
      JSON.parse('{"type":"object","properties":{},"if":{},"then":{"required":["a"]}}') as Record<string, unknown>,
      { type: "object", properties: {}, $ref: "#/$defs/foo" },
      { type: "object", properties: {}, patternProperties: { "^x-": { type: "string" } } },
      { type: "object", properties: {}, dependentRequired: { a: ["b"] } },
      { type: "object", properties: {}, const: { a: 1 } },
      { type: "object", properties: {}, enum: [{ a: 1 }] },
      { type: "object", properties: {}, writeOnly: true },
    ];
    for (const [index, requestedSchema] of invalidSchemas.entries()) {
      const r = rig(true);
      expect(r.open({
        id: 60 + index,
        method: "elicitation/create",
        params: { mode: "form", message: "Continue?", requestedSchema },
      })).toBe(true);
      expect(r.sent).toEqual([{ jsonrpc: "2.0", id: 60 + index, result: { action: "decline" } }]);
      expect(r.events).toHaveLength(1);
      expect(r.events[0]).toMatchObject({ type: "runtime.notice" });
    }
  });

  it("validates root object constraints for non-empty forms at open time and answer time", () => {
    const invalidNonEmpty: Record<string, unknown>[] = [
      { type: "object", properties: { repo: { type: "string" } }, required: ["repo"], minProperties: 2 },
      { type: "object", properties: { repo: { type: "string" } }, not: {} },
      { type: "object", properties: { repo: { type: "string" } }, allOf: [{ required: ["repo"] }] },
      { type: "object", properties: { repo: { type: "string" } }, dependentRequired: { repo: ["owner"] } },
      { type: "object", properties: { repo: { type: "string" } }, maxProperties: 0 },
      { type: "object", properties: { a: { type: "string" }, b: { type: "string" } }, required: ["a", "b"], maxProperties: 1 },
      { type: "object", properties: { a: { type: "string" }, b: { type: "string" } }, minProperties: 2, maxProperties: 1 },
      { type: "object", properties: { repo: { type: "string" } }, minProperties: -1 },
      { type: "object", properties: { repo: { type: "string" } }, additionalProperties: "invalid" },
      {
        type: "object",
        properties: {
          q1: { type: "string", title: "Pick one", oneOf: [{ const: "1", title: "Yes" }] },
        },
        not: {},
      },
      {
        type: "object",
        properties: {
          q1: { type: "string", title: "Pick one", oneOf: [{ const: "1", title: "Yes" }] },
        },
        minProperties: 2,
      },
    ];
    for (const [index, requestedSchema] of invalidNonEmpty.entries()) {
      const r = rig({ parseForm: parseAntigravityElicitationForm });
      expect(r.open({
        id: 100 + index,
        method: "elicitation/create",
        params: { mode: "form", message: "Fill fields", requestedSchema },
      })).toBe(true);
      expect(r.sent).toEqual([{ jsonrpc: "2.0", id: 100 + index, result: { action: "decline" } }]);
      expect(r.events).toHaveLength(1);
      expect(r.events[0]).toMatchObject({ type: "runtime.notice" });
    }

    const rMin = rig(true);
    expect(rMin.open({
      id: 200,
      method: "elicitation/create",
      params: {
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "string" } },
          minProperties: 2,
        },
      },
    })).toBe(true);
    const openedMin = rMin.events[0] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(openedMin.type).toBe("request.opened");
    expect(
      rMin.asks.get(openedMin.requestId!)!("answer", "user", formatQuestionAnswers(openedMin.questions!, [["only-a"], []])),
    ).toBe("rejected");
    expect(rMin.sent[0]).toEqual({ jsonrpc: "2.0", id: 200, result: { action: "decline" } });

    expect(rMin.open({
      id: 201,
      method: "elicitation/create",
      params: {
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "string" } },
          minProperties: 2,
        },
      },
    })).toBe(true);
    const openedMinOk = rMin.events[2] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(
      rMin.asks.get(openedMinOk.requestId!)!("answer", "user", formatQuestionAnswers(openedMinOk.questions!, [["val-a"], ["val-b"]])),
    ).toBe("answered");
    expect(rMin.sent[1]).toEqual({ jsonrpc: "2.0", id: 201, result: { action: "accept", content: { a: "val-a", b: "val-b" } } });

    const rMax = rig(true);
    expect(rMax.open({
      id: 202,
      method: "elicitation/create",
      params: {
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "string" } },
          maxProperties: 1,
        },
      },
    })).toBe(true);
    const openedMax = rMax.events[0] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(
      rMax.asks.get(openedMax.requestId!)!("answer", "user", formatQuestionAnswers(openedMax.questions!, [["val-a"], ["val-b"]])),
    ).toBe("rejected");
    expect(rMax.sent[0]).toEqual({ jsonrpc: "2.0", id: 202, result: { action: "decline" } });

    expect(rMax.open({
      id: 203,
      method: "elicitation/create",
      params: {
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "string" } },
          maxProperties: 1,
        },
      },
    })).toBe(true);
    const openedMaxOk = rMax.events[2] as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(
      rMax.asks.get(openedMaxOk.requestId!)!("answer", "user", formatQuestionAnswers(openedMaxOk.questions!, [["val-a"], []])),
    ).toBe("answered");
    expect(rMax.sent[1]).toEqual({ jsonrpc: "2.0", id: 203, result: { action: "accept", content: { a: "val-a" } } });
  });

  it("cancels both confirmation and form elicitations if the turn is revoked during flushAssistantText", () => {
    for (const [id, requestedSchema] of [
      [301, { type: "object", properties: {} }],
      [302, { type: "object", properties: { name: { type: "string" } }, required: ["name"] }],
    ] as const) {
      const sent: any[] = [];
      const events: RuntimeEvent[] = [];
      const asks = new Map<string, AcpAskFinish>();
      const state = { stopped: false, settled: false };
      const turn = {
        asks,
        controlsHost: false,
        state,
        revoked: () => state.stopped || state.settled,
        flushAssistantText: () => { state.stopped = true; },
      };
      const base = () => ({
        eventId: "ev-flush",
        provider: "antigravityAgent",
        threadId: "t-flush",
        turnId: "turn-flush",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      expect(openAcpElicitation(
        { id, method: "elicitation/create", params: { mode: "form", requestedSchema } },
        { elicitation: true, displayName: "Google Gemini (Antigravity)" },
        turn,
        (frame) => sent.push(frame),
        (event) => events.push(event),
        base,
      )).toBe(true);
      expect(sent).toEqual([{ jsonrpc: "2.0", id, result: { action: "cancel" } }]);
      expect(asks.size).toBe(0);
      expect(events).toEqual([]);
    }
  });
});
