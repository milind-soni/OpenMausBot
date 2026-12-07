import { describe, expect, it } from "vitest";

import { agentsServerEnv, type AgentsConversation } from "../agents-turn.ts";
import { availableTools, catalogProfileFromEnv, fullInputSchema } from "./agents-catalog.ts";
import { ALWAYS_LOAD_META, claudeUpFrontBytes, withDeferMarks } from "./agents-claude-defer.ts";
import { OWN_WORKER_DESCRIPTION, OWN_WORKER_THREAD_ENV, OWN_WORKERS_ENV } from "./agents-own-workers.ts";
import { outOfBounds } from "./agents-schema.ts";
import { ownWorkerBuiltIns } from "./claude-unusable-tools.ts";

const OWN_WORKER_CLAUDE_UP_FRONT_BYTES = 1762;

const ENV = { OMB_BOT_ID: "kiwi", OMB_SKILL_AUTHORING_ENABLED: "1", OMB_COMPUTER_SELECTION: "1" };
const startThread = (env: NodeJS.ProcessEnv) => availableTools(catalogProfileFromEnv(env)).find((tool) => tool.name === "start_thread")!;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

describe("start_thread where a bot picks its own workers", () => {
  it("is the same list, byte for byte, when the switch is off or unset", () => {
    const unset = availableTools(catalogProfileFromEnv(ENV));
    expect(catalogProfileFromEnv(ENV)).not.toHaveProperty("ownWorkers");
    expect(JSON.stringify(availableTools(catalogProfileFromEnv({ ...ENV, [OWN_WORKERS_ENV]: "0" })))).toBe(JSON.stringify(unset));
    expect(startThread(ENV).description).toMatch(/^Use for separate jobs asked for, or a second model's opinion\./);
  });

  it("carries the decision rule, opening with the trigger, and an optional reason, when on", () => {
    const on = startThread({ ...ENV, [OWN_WORKERS_ENV]: "1" });
    expect(on.description).toBe(OWN_WORKER_DESCRIPTION);
    expect(on.description.startsWith("Use for long separate work or a second opinion.")).toBe(true);
    expect(Buffer.byteLength(on.description, "utf8")).toBe(616);
    expect(on.inputSchema.properties).toMatchObject({ reason: { type: "string", maxLength: 140, description: "Why this model fits." }, report_back: { type: "boolean" } });
    expect((on.inputSchema as { required?: string[] }).required).toEqual(["title", "message"]);
    expect(bytes(on) - bytes(startThread(ENV))).toBe(-152);
    const others = (env: NodeJS.ProcessEnv) => availableTools(catalogProfileFromEnv(env)).filter((tool) => tool.name !== "start_thread");
    expect(JSON.stringify(others({ ...ENV, [OWN_WORKERS_ENV]: "1" }))).toBe(JSON.stringify(others(ENV)));
  });

  it("holds a call to the reason's length only where it is offered", () => {
    const call = { title: "Logs", message: "Count.", report_back: true, reason: "A fast scan." };
    expect(outOfBounds("start_thread", fullInputSchema("start_thread"), call)).toMatch(/unknown arguments "reason"/);
    expect(outOfBounds("start_thread", fullInputSchema("start_thread", { ownWorkers: true }), call)).toBeUndefined();
    expect(outOfBounds("start_thread", fullInputSchema("start_thread", { ownWorkers: true }), { ...call, reason: "x".repeat(141) })).toMatch(/reason takes at most 140 characters/);
  });
});

describe("start_thread on a Claude turn", () => {
  const upFront = (env: NodeJS.ProcessEnv) => {
    const profile = catalogProfileFromEnv(env);
    const marked = withDeferMarks<{ name: string; _meta?: Record<string, unknown> }>(availableTools(profile), profile);
    return { deferred: marked.find((tool) => tool.name === "start_thread")?._meta?.[ALWAYS_LOAD_META] === false, bytes: claudeUpFrontBytes(marked).total };
  };

  it("is sent whole, with its rule, only where the bot picks its own workers", () => {
    const off = upFront(ENV);
    const on = upFront({ ...ENV, [OWN_WORKERS_ENV]: "1" });
    expect(off.deferred).toBe(true);
    expect(on.deferred).toBe(false);
    expect(on.bytes - off.bytes).toBe(OWN_WORKER_CLAUDE_UP_FRONT_BYTES);
  });

  it("leaves Claude Code's own subagent out of reach, so start_thread is the way to hand work out", () => {
    expect(ownWorkerBuiltIns({ env: { [OWN_WORKERS_ENV]: "1" } })).toEqual(["Agent", "Task"]);
    expect(ownWorkerBuiltIns({ env: {} })).toEqual([]);
    expect(ownWorkerBuiltIns(undefined)).toEqual([]);
  });

  it("keeps Claude Code's own subagent where the tool selection leaves start_thread out", () => {
    const on = { env: { [OWN_WORKERS_ENV]: "1" } };
    expect(ownWorkerBuiltIns(on, { deny: ["mcp:agents:start_thread"] })).toEqual([]);
    expect(ownWorkerBuiltIns(on, { allow: ["native:*"] })).toEqual([]);
    expect(ownWorkerBuiltIns(on, { allow: ["native:*", "mcp:agents:*"] })).toEqual(["Agent", "Task"]);
  });
});

describe("the switch on a turn", () => {
  const conversation = (over: Partial<AgentsConversation> = {}, ownWorkers = true): AgentsConversation => ({
    threadId: "t1", bot: { id: "kiwi" }, room: false, teamComputer: false,
    host: { skillAuthoring: true, sharedComputers: false, cloudHome: false, team: false, voiceNotes: false, x: false, research: false, imageGeneration: false, localVm: true, ownWorkers },
    ...over,
  });
  const env = (value: AgentsConversation) => agentsServerEnv(value, { generation: "g", depth: 0, skillAuthoring: true }, () => "token", "http://127.0.0.1:1");

  it("reaches only a person's own conversation", () => {
    expect(env(conversation())[OWN_WORKERS_ENV]).toBe("1");
    expect(env(conversation({}, false))).not.toHaveProperty(OWN_WORKERS_ENV);
    expect(env(conversation({ room: true }))).not.toHaveProperty(OWN_WORKERS_ENV);
    expect(env(conversation({ botDriven: true }))).not.toHaveProperty(OWN_WORKERS_ENV);
  });

  it("gives a coordinator full start_thread while the switch is on, and its workers none at all", () => {
    const coordinator = env(conversation({ botDriven: true, worker: "coordinator" }));
    expect(coordinator[OWN_WORKERS_ENV]).toBe("1");
    expect(coordinator).not.toHaveProperty(OWN_WORKER_THREAD_ENV);
    expect(env(conversation({ botDriven: true, worker: "coordinator" }, false))[OWN_WORKER_THREAD_ENV]).toBe("1");
    expect(env(conversation({ botDriven: true, worker: "coordinator", room: true }))).not.toHaveProperty(OWN_WORKERS_ENV);
  });

  it("marks a leaf's own turns, whatever the switch now says", () => {
    expect(env(conversation({ botDriven: true, worker: "leaf" }))[OWN_WORKER_THREAD_ENV]).toBe("1");
    expect(env(conversation({ botDriven: true, worker: "leaf" }))).not.toHaveProperty(OWN_WORKERS_ENV);
    expect(env(conversation({ botDriven: true, worker: "leaf" }, false))[OWN_WORKER_THREAD_ENV]).toBe("1");
    expect(env(conversation({ botDriven: true }))).not.toHaveProperty(OWN_WORKER_THREAD_ENV);
    expect(env(conversation())).not.toHaveProperty(OWN_WORKER_THREAD_ENV);
  });
});

describe("a worker's own list", () => {
  const names = (env: NodeJS.ProcessEnv) => availableTools(catalogProfileFromEnv(env)).map((tool) => tool.name);

  it("leaves out start_thread and coordinate_bots, which it is refused, and nothing else", () => {
    const worker = names({ ...ENV, [OWN_WORKER_THREAD_ENV]: "1" });
    expect(worker).not.toContain("start_thread");
    expect(worker).not.toContain("coordinate_bots");
    expect(worker).toEqual(names(ENV).filter((name) => name !== "start_thread" && name !== "coordinate_bots"));
    expect(catalogProfileFromEnv(ENV)).not.toHaveProperty("ownWorkerThread");
  });
});
