import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { ModelSelection } from "../../shared/wire.ts";
import type { HandoffView } from "../coordinator.ts";
import { createShareAnswer } from "./share-answer.ts";

const PRIVATE = join("/data", "task-workspaces");
const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const opus: ModelSelection = { instanceId: "claude", model: "claude-opus-5" };
const node = (id: string, parentId: string | undefined, threadId: string): HandoffView => ({
  id, rootId: "root", ...(parentId ? { parentId } : {}), threadId, botId: "bolt", key: "bolt", text: "", createdAt: 0, status: "running",
  result: "", reported: false, executions: 1, kind: "work", restarts: 0, mode: "consult", reply: "resume",
});

function rule(over: {
  audiences?: Record<string, string>;
  pinned?: Record<string, string | null>;
  botFolder?: string;
  models?: Record<string, { selection?: ModelSelection; pickedModel?: ModelSelection }>;
} = {}) {
  const asked: Record<string, string> = { "scout-turn": "scout-chat", "quill-turn": "quill-chat" };
  return createShareAnswer({
    askedFrom: (one) => (one.parentId ? asked[one.parentId] : undefined),
    audienceOf: (threadId) => over.audiences?.[threadId] ?? "member:bob@acme.test",
    pinned: (_botId, threadId) => over.pinned?.[threadId],
    botFolder: () => over.botFolder,
    privateFolders: PRIVATE,
    model: (_botId, threadId) => {
      const one = over.models?.[threadId];
      return { selection: one?.selection, pickedModel: one?.pickedModel };
    },
  });
}
const first = node("a", "scout-turn", "bolt-for-scout");
const joiner = node("b", "quill-turn", "bolt-for-quill");

describe("whether a bot's answer to one requester may answer another's same request", () => {
  it("shares it where the same people see both conversations and the bot works in the same folder", () => {
    expect(rule()(first, joiner)).toBe(true);
    expect(rule({ botFolder: "/work/site" })(first, joiner)).toBe(true);
    expect(rule({ pinned: { "bolt-for-scout": "/work/site" }, botFolder: "/work/site" })(first, joiner)).toBe(true);
  });

  it("counts two conversations' own private folders as one: neither holds anything of a requester's", () => {
    expect(rule({ pinned: { "bolt-for-scout": join(PRIVATE, "bolt", "bolt-for-scout"), "bolt-for-quill": null } })(first, joiner)).toBe(true);
  });

  it("never shares it with someone who may not read the conversation it was asked from", () => {
    expect(rule({ audiences: { "scout-chat": "member:bob@acme.test", "quill-chat": "member:olive@acme.test" } })(first, joiner)).toBe(false);
    expect(rule({ audiences: { "scout-chat": "member:bob@acme.test", "quill-chat": "team" } })(first, joiner)).toBe(false);
  });

  it("never shares an answer the bot worked out in another folder: a question about files is answered from the files there", () => {
    expect(rule({ pinned: { "bolt-for-scout": "/work/site", "bolt-for-quill": "/work/app" } })(first, joiner)).toBe(false);
    expect(rule({ pinned: { "bolt-for-scout": "/work/site" } })(first, joiner)).toBe(false);
  });

  it("never shares one whose requester is unknown", () => {
    expect(rule()(node("a", undefined, "bolt-for-scout"), joiner)).toBe(false);
    expect(rule()(first, node("b", "gone-turn", "bolt-for-quill"))).toBe(false);
  });

  it("never shares with a joiner that picked a different model", () => {
    expect(rule({ models: { "bolt-for-scout": { selection: sonnet }, "bolt-for-quill": { selection: opus, pickedModel: opus } } })(first, joiner)).toBe(false);
  });

  it("never shares when the first picked a different model and the joiner did not pick", () => {
    expect(rule({ models: { "bolt-for-scout": { selection: opus, pickedModel: opus }, "bolt-for-quill": { selection: sonnet } } })(first, joiner)).toBe(false);
  });

  it("shares when both picked the same model", () => {
    expect(rule({ models: { "bolt-for-scout": { selection: opus, pickedModel: opus }, "bolt-for-quill": { selection: opus, pickedModel: opus } } })(first, joiner)).toBe(true);
  });

  it("never shares when only the joiner picked a model: the first could finish on a backup", () => {
    expect(rule({ models: { "bolt-for-scout": { selection: opus }, "bolt-for-quill": { selection: opus, pickedModel: opus } } })(first, joiner)).toBe(false);
  });

  it("shares when only the first picked the model the joiner already runs on by default", () => {
    expect(rule({ models: { "bolt-for-scout": { selection: opus, pickedModel: opus }, "bolt-for-quill": { selection: opus } } })(first, joiner)).toBe(true);
  });

  it("never shares the same model with a different effort", () => {
    const high = { ...opus, effort: "high" as const }, low = { ...opus, effort: "low" as const };
    expect(rule({ models: { "bolt-for-scout": { selection: high, pickedModel: high }, "bolt-for-quill": { selection: low, pickedModel: low } } })(first, joiner)).toBe(false);
  });

  it("never shares when the first picked one model but now runs on another the joiner picked", () => {
    expect(rule({ models: { "bolt-for-scout": { selection: opus, pickedModel: sonnet }, "bolt-for-quill": { selection: opus, pickedModel: opus } } })(first, joiner)).toBe(false);
  });

  it("shares when the joiner moved off its picked model while the first still runs on it", () => {
    expect(rule({ models: { "bolt-for-scout": { selection: sonnet, pickedModel: sonnet }, "bolt-for-quill": { selection: opus, pickedModel: sonnet } } })(first, joiner)).toBe(true);
    expect(rule({ models: { "bolt-for-scout": { selection: opus, pickedModel: opus }, "bolt-for-quill": { selection: opus, pickedModel: sonnet } } })(first, joiner)).toBe(false);
  });

  it("keeps sharing when neither picked a model, even when their models differ", () => {
    expect(rule({ models: { "bolt-for-scout": { selection: sonnet }, "bolt-for-quill": { selection: opus } } })(first, joiner)).toBe(true);
  });

  it("never shares a picked model when either effective selection is unknown", () => {
    expect(rule({ models: { "bolt-for-scout": { pickedModel: opus }, "bolt-for-quill": { selection: opus } } })(first, joiner)).toBe(false);
    expect(rule({ models: { "bolt-for-scout": { selection: opus, pickedModel: opus }, "bolt-for-quill": {} } })(first, joiner)).toBe(false);
  });
});
