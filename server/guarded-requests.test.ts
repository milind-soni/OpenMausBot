import { describe, expect, it } from "vitest";
import type { WireMessage } from "../shared/wire.ts";
import { assertRequestTarget, guardedRequestPath, requestNeedsInput } from "./guarded-requests.ts";

const source: WireMessage = { id: "source", role: "user", kind: "text", text: "request", at: 1, parentId: null, sendId: "fixture-send-id-1234" };
const reply: WireMessage = { id: "reply", role: "bot", kind: "text", text: "reply", at: 2, parentId: source.id,
  turnId: "turn-one", requestMessageId: source.id, turnTerminal: true };
const path = (messages: WireMessage[], leaf: string | null = messages.at(-1)?.id ?? null) => guardedRequestPath(messages, leaf, source.sendId!);

describe("guarded request ancestry", () => {
  it("fences a replacement setup even when both provider turn ids are null and no text was appended", () => {
    const before = { messageId: source.id, activeLeafId: source.id, activeTurnId: null, executionId: "first-setup" };
    const target = { messageId: source.id, expectedActiveLeafId: source.id, expectedTurnId: null, expectedExecutionId: "first-setup" };
    expect(() => assertRequestTarget(before, target)).not.toThrow();
    expect(() => assertRequestTarget({ ...before, executionId: "replacement-setup" }, target)).toThrow();
    expect(() => assertRequestTarget({ ...before, activeTurnId: "newly-started-turn" }, target)).toThrow();
  });
  it("permits proven continuation turns without inventing another user message", () => {
    const resumed = { ...reply, id: "resumed", parentId: reply.id, turnId: "turn-two" };
    expect(path([source, reply, resumed])).toEqual([source, reply, resumed]);
  });
  it.each([
    [source, reply, { ...source, id: "later", parentId: reply.id, sendId: "different-send-id" }],
    [source, reply, { ...reply, id: "sibling", parentId: source.id }],
    [source, reply, { ...source, id: "duplicate" }],
    [{ ...source, steered: true }, reply],
    [{ ...source, peerAsk: { botId: "peer", name: "Peer" } }, reply],
    [source, { ...reply, parentId: "missing" }],
    [source, { ...reply, parentId: reply.id }],
  ] satisfies WireMessage[][])("rejects foreign, detached, ambiguous or cyclic provenance %#", (...messages) => {
    expect(() => path(messages)).toThrow();
  });
  it("refuses a detached final even when the selected leaf is on the original branch", () => {
    expect(() => path([source, reply, { ...reply, id: "detached" }], reply.id)).toThrow();
    expect(() => path([source, reply], source.id)).toThrow();
  });
  it("does not mistake an unrelated earlier branch for this request", () => {
    const old = { ...reply, id: "old", parentId: null };
    expect(path([old, source, reply])).toEqual([source, reply]);
  });
  it("bounds the response without returning a misleading partial transcript", () => {
    const messages = [source];
    for (let i = 0; i < 500; i++) messages.push({ ...reply, id: `reply-${i}`, parentId: messages.at(-1)!.id });
    expect(() => path(messages)).toThrow(/response limit/);
  });
  it("waits for an app to be connected, and not for one that was only said to be signed out", () => {
    const connector = { slug: "gmail", label: "Gmail", description: "", status: "required" as const, resumeKey: "task-12345" };
    expect(requestNeedsInput({ ...reply, kind: "connector", connector })).toBe(true);
    expect(requestNeedsInput({ ...reply, kind: "connector", connector: { ...connector, status: "connected" } })).toBe(false);
    expect(requestNeedsInput({ ...reply, kind: "connector", connector: { ...connector, signedOut: true } })).toBe(false);
  });
  it("lets a completed run settle while its durable question stays open", () => {
    const card = { ...reply, card: { title: "Question", subtitle: "Choose in the workspace", options: [], requestId: "question-id" } };
    expect(requestNeedsInput(card)).toBe(false);
    expect(requestNeedsInput({ ...card, card: { ...card.card, answered: "done" } })).toBe(false);
    expect(requestNeedsInput({ ...card, card: { ...card.card, expired: true } })).toBe(false);
    const secret = { ...reply, secret: { target: "openaiImageApiKey" as const, label: "Key", description: "", placeholder: "", helpUrl: "", requestKey: "key" } };
    expect(requestNeedsInput(secret)).toBe(true);
    expect(requestNeedsInput({ ...secret, secret: { ...secret.secret, superseded: true } })).toBe(false);
    expect(requestNeedsInput({ ...card, card: { ...card.card, requestType: "permission", tool: "Bash" } })).toBe(true);
    expect(requestNeedsInput({ ...card, card: { ...card.card, requestType: "permission", tool: "Bash", expired: true } })).toBe(false);
  });
});
