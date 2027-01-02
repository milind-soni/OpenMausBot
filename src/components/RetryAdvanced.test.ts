import { describe, expect, it } from "vitest";

import type { Bot, Message } from "@/state/store";
import { advancedRetryState } from "./RetryAdvanced";

const model = (name: string) => ({ instanceId: "claude", model: name });
const request = { id: "ask", role: "user", kind: "text", text: "plan it", taskRoute: { model: "Sonnet", tier: "daily", reason: "capability" } } as Message;
const reply = { id: "reply", role: "bot", kind: "text", text: "done" } as Message;
const bot = (more: Message[] = [reply], change: Partial<Bot> = {}) => ({ id: "bot", threadId: "thread", messages: [request, ...more], ...change }) as Bot;
const defaults = { free: model("haiku"), daily: model("sonnet"), advanced: model("opus") };
const state = (subject: Bot, message = request) => advancedRetryState({ ...subject, taskRouting: true } as Bot, "thread", message, defaults);

describe("advanced retry", () => {
  it("runs at once after a plain reply, and asks first after anything else", () => {
    expect(state(bot())).toBe("run");
    expect(state(bot([{ id: "tool", role: "bot", kind: "activity" } as Message, reply]))).toBe("confirm");
  });

  it("does not ask because of the digest every finished turn leaves, unless it records work", () => {
    const digest = (work: object) => ({ id: "digest", role: "bot", kind: "digest", digest: { toolCalls: 0, memory: [], ...work } }) as unknown as Message;
    expect(state(bot([reply, digest({})]))).toBe("run");
    expect(state(bot([reply, digest({ toolCalls: 1 })]))).toBe("confirm");
    expect(state(bot([reply, digest({ memory: [{ path: "MEMORY.md", kind: "updated" }] })]))).toBe("confirm");
    const files = { changed: [], added: [], deleted: [] };
    expect(state(bot([reply, digest({ files })]))).toBe("run");
    expect(state(bot([reply, digest({ files: { ...files, added: ["a.txt"] } })]))).toBe("confirm");
  });

  it("reads a thread as pinned from followsBotModel, as the server sends it", () => {
    const task = (followsBotModel: boolean) => ({ tasks: [{ threadId: "thread", title: "t", createdAt: 0, modelSelection: model("sonnet"), followsBotModel }] });
    expect(state(bot([reply], task(true)))).toBe("run");
    expect(state(bot([reply], task(false)))).toBe("none");
  });

  it("is offered only for the latest request that a lower tier ran", () => {
    expect(state(bot([reply, { ...request, id: "next" }]))).toBe("none");
    expect(state(bot([reply], { busy: true }))).toBe("none");
    expect(state(bot(), { ...request, taskRoute: { model: "Opus", tier: "advanced", reason: "task-advanced" } })).toBe("none");
  });
});
