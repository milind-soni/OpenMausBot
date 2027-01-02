import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, loadConfig, parseConfigPatch, parseStoredConfig, saveConfig } from "./config.ts";
import type { TextGenerationOptions } from "./contracts.ts";
import { ChatHttpError } from "./drivers/openai-chat-refusals.ts";
import { createMemoryUpkeep, NO_TEXT_ENGINE, type UpkeepBot } from "./memory-upkeep.ts";
import { closeMessageDb } from "./message-db.ts";
import { createJobSlots } from "./job-slots.ts";
import { createSideJobs, helperSelection, reliedOnEngines, type SideJobBot, type SideJobInstance, type SideJobsDeps } from "./side-jobs.ts";
import { ensureWorkspace, workspaceDir, WORKSPACES_DIR } from "./workspace.ts";

type Booked = { row: Parameters<SideJobsDeps["book"]>[0]; tokensReported: boolean; notificationThreadId: string };
type Call = { prompt: string; options?: TextGenerationOptions };

const NO_MODELS: SideJobInstance["models"] = { default: "", options: [] };

/** An engine with a one-off text call (Claude, an API model), reporting
 * usage the way those drivers do. */
function textEngine(instanceId: string, driverKind: string, reply: (prompt: string) => Promise<string> | string = () => `${instanceId} wrote this`,
  models: SideJobInstance["models"] = NO_MODELS) {
  const calls: Call[] = [];
  const instance: SideJobInstance = {
    instanceId,
    driverKind,
    enabled: true,
    models: { ...models },
    adapter: { capabilities: { agentsMcp: true } },
    generateText: async (prompt, options) => {
      calls.push({ prompt, options });
      const text = await reply(prompt);
      options?.onUsage?.({ model: options.model ?? `${instanceId}-small`, input: 120, output: 30, costUsd: 0.002 });
      return text;
    },
  };
  return { instance, calls };
}

/** Pi or Muse Code: turns only, no one-off text call of any kind. */
const turnsOnly = (instanceId: string, driverKind: string, agentsMcp = true): SideJobInstance =>
  ({ instanceId, driverKind, enabled: true, models: NO_MODELS, adapter: { capabilities: { agentsMcp } } });

/** Codex or an ACP engine: its only one-off call is the background one,
 * a whole agent process per call. */
function backgroundEngine(instanceId: string, driverKind: string) {
  const calls: Call[] = [];
  const instance: SideJobInstance = {
    instanceId,
    driverKind,
    enabled: true,
    models: NO_MODELS,
    adapter: { capabilities: { agentsMcp: true } },
    generateMemoryText: async (prompt, options) => {
      calls.push({ prompt, options });
      options?.onUsage?.({ model: `${instanceId}-own`, input: 40, output: 10 });
      return `${instanceId}'s own engine wrote this`;
    },
  };
  return { instance, calls };
}

const bot = (id: string, instanceId: string): SideJobBot => ({ id, name: `Bot ${id}`, threadId: `main-${id}`, modelSelection: { instanceId } });

function setup(options: { helper?: { instanceId: string; model?: string } | null; modelAllowed?: SideJobsDeps["modelAllowed"]; smallModels?: SideJobsDeps["smallModels"]; slots?: SideJobsDeps["slots"] } = {}) {
  const claude = textEngine("claude", "claudeAgent");
  const openrouter = textEngine("openrouter", "openai-compat");
  const acp = backgroundEngine("grok", "grokBuild");
  const codex = backgroundEngine("codex", "codex");
  const state = {
    helper: options.helper === undefined ? { instanceId: "claude" } : options.helper,
    instances: new Map<string, SideJobInstance>([
      ["claude", claude.instance],
      ["openrouter", openrouter.instance],
      ["grok", acp.instance],
      ["codex", codex.instance],
      ["pi", turnsOnly("pi", "piAgent")],
      ["muse", turnsOnly("muse", "museCode")],
    ]),
    bots: new Map<string, SideJobBot>(["claude", "openrouter", "grok", "codex", "pi", "muse"].map((id) => [id, bot(id, id)])),
    refused: new Set<string>(),
    overBudget: false,
    cappedBots: new Set<string>(),
    booked: [] as Booked[],
    logs: [] as string[],
  };
  const jobs = createSideJobs({
    bot: (id) => state.bots.get(id),
    instance: (id) => state.instances.get(id) ?? null,
    refusal: (instance) => (state.refused.has(instance.instanceId) ? "the organisation does not allow this engine" : undefined),
    helper: () => state.helper,
    ...(options.modelAllowed ? { modelAllowed: options.modelAllowed } : {}),
    smallModels: options.smallModels ?? { refused: () => new Set(), remember: () => {} },
    assertWithinBudget: (botId) => {
      if (state.overBudget) throw new Error("this workspace has reached its monthly spend limit");
      if (botId && state.cappedBots.has(botId)) throw new Error("this bot has reached its usage cap");
    },
    book: (row, tokensReported, notificationThreadId) => state.booked.push({ row, tokensReported, notificationThreadId }),
    log: (line) => state.logs.push(line),
    ...(options.slots ? { slots: options.slots } : {}),
  });
  return { jobs, state, claude, openrouter, acp, codex };
}

describe("who a job is booked to", () => {
  it("checks replies on the thread's Codex model within the bot's own budget", async () => {
    const { state, jobs, codex, claude } = setup();
    const threadId = "original", model = "selected";
    const check = jobs.text("reply-check", "claude", { threadId, modelSelection: { instanceId: "codex", model } })!;
    await check.generateText("Check the result");
    expect(codex.calls[0].options).toMatchObject({ threadId, model, requireModel: true, effort: "low" });
    expect(state.booked[0].row).toMatchObject({ threadId, botId: "claude" });
    state.cappedBots.add("claude");
    await expect(check.generateText("More")).rejects.toThrow("usage cap");
    expect(codex.calls).toHaveLength(1);
    expect(jobs.text("reply-check", "claude", { threadId })).toBeNull();
    expect(claude.calls).toHaveLength(0);
  });

  it("names the person it is done for, on the bot's own engine and on a helper's, and nobody when none is given", async () => {
    const { state, jobs } = setup();
    state.helper = { instanceId: "openrouter" };
    const askedBy = "ada@acme.test";
    await jobs.text("memory", "claude", { askedBy })!.generateText("Note this");
    await jobs.text("memory", "claude")!.generateText("Note this");
    await jobs.text("memory", "pi", { askedBy })!.generateText("Note this");
    expect(state.booked.map(({ row }) => row.trigger)).toEqual([
      { kind: "bot", botId: "claude", email: askedBy }, { kind: "bot", botId: "claude" }, { kind: "helper", botId: "pi", job: "memory", email: askedBy },
    ]);
  });
});

describe("the meeting's selected model", () => {
  it("keeps a warm director on the chosen model and effort, and honors changes and spend limits", async () => {
    const { state, jobs, claude } = setup();
    const selection = { instanceId: "claude", model: "claude-opus-5-5", effort: "max" as const };
    state.bots.get("claude")!.modelSelection = selection;
    const ask = vi.fn(async () => "hello");
    const open = vi.fn(() => ({ ask, closed: false, close: vi.fn() }));
    claude.instance.openTextSession = open;
    const session = jobs.session("meeting-director", "claude", "direct")!;
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ model: selection.model, effort: "max" }));
    state.cappedBots.add("claude");
    await expect(session.ask("more")).rejects.toThrow(/usage cap/);
    expect(ask).not.toHaveBeenCalled();
    state.bots.get("claude")!.modelSelection = { ...selection, model: "claude-sonnet-5-5" };
    expect(session.closed).toBe(true);
  });

  it.each(["meeting-director", "meeting-route"] as const)("pins %s without silently switching to a helper or a cheaper model", async job => {
    const { state, jobs, openrouter, codex } = setup();
    const selection = { instanceId: "openrouter", model: "my-provider/mine", variant: "thinking" };
    state.bots.get("openrouter")!.modelSelection = selection;
    await jobs.text(job, "openrouter")!.generateText("Which person?");
    expect(openrouter.calls[0]?.options).toMatchObject({ model: selection.model, variant: selection.variant });
    expect(openrouter.calls[0]?.options?.fallback).toBeUndefined();
    const native = { instanceId: "codex", model: "gpt-fake-default", effort: "xhigh" as const };
    state.bots.get("codex")!.modelSelection = native;
    await jobs.text(job, "codex")!.generateText("What changed?");
    expect(codex.calls[0]?.options).toMatchObject({ model: native.model, effort: native.effort, requireModel: true });
    expect(jobs.text(job, "pi")).toBeNull();
    state.cappedBots.add("codex");
    await expect(jobs.text(job, "codex")!.generateText("more")).rejects.toThrow(/usage cap/);
    expect(codex.calls).toHaveLength(1);
  });

  it("respects the provider default and a blocked selection for both kinds of director", async () => {
    const { state, jobs, claude } = setup({ modelAllowed: ({ model }) => model !== "blocked" });
    const open = vi.fn<NonNullable<SideJobInstance["openTextSession"]>>(() => ({ ask: async () => "answer", closed: false, close: vi.fn() }));
    claude.instance.openTextSession = open;
    claude.instance.models.default = "chosen-default";
    expect(jobs.session("meeting-director", "claude", "direct")).toBeTruthy();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ model: "chosen-default" }));
    expect(open.mock.calls[0]?.[0]).not.toHaveProperty("effort");
    state.bots.get("claude")!.modelSelection.model = "blocked";
    expect(jobs.session("meeting-director", "claude", "direct")).toBeNull();
    expect(jobs.text("meeting-director", "claude")).toBeNull();
    expect(jobs.text("meeting-route", "claude")).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe("a suggestion", () => {
  it("runs on the bot's own named model, never a small or helper one", async () => {
    const { state, jobs, claude, openrouter } = setup({ helper: { instanceId: "openrouter" } });
    state.bots.get("claude")!.modelSelection = { instanceId: "claude", model: "claude-opus-5-6" };
    await jobs.text("suggestion", "claude", {})!.generateText("Anything to suggest?");
    expect(claude.calls[0]?.options).toMatchObject({ model: "claude-opus-5-6", requireModel: true });
    expect(claude.calls[0]?.options?.fallback).toBeUndefined();
    expect(openrouter.calls).toEqual([]);
    expect(state.booked.map(({ row }) => row.trigger)).toEqual([{ kind: "bot", botId: "claude" }]);
  });

  it("runs on the engine's default when the bot names no model, through its background call", async () => {
    const { state, jobs, codex } = setup();
    state.instances.set("codex", { ...codex.instance, models: { default: "gpt-fake-default", options: [] } });
    await jobs.text("suggestion", "codex", {})!.generateText("Anything to suggest?");
    expect(codex.calls[0]?.options).toMatchObject({ model: "gpt-fake-default", requireModel: true });
  });

  it("is not written for a bot whose engine writes no background text, even with a helper set", () => {
    const { state, jobs } = setup();
    state.bots.get("pi")!.modelSelection = { instanceId: "pi", model: "pi-model" };
    expect(jobs.text("suggestion", "pi", {})).toBeNull();
  });

  it("makes no call for a bot at its usage cap", async () => {
    const { state, jobs, claude } = setup();
    state.bots.get("claude")!.modelSelection = { instanceId: "claude", model: "claude-opus-5-6" };
    state.cappedBots.add("claude");
    await expect(jobs.text("suggestion", "claude", {})!.generateText("p")).rejects.toThrow(/usage cap/);
    expect(claude.calls).toEqual([]);
  });

  it("waits its turn behind other background calls, with no jumping ahead", async () => {
    const { state, jobs, claude } = setup({ slots: createJobSlots(1) });
    state.bots.get("claude")!.modelSelection = { instanceId: "claude", model: "claude-opus-5-6" };
    const waiting = vi.fn();
    await Promise.all([
      jobs.text("memory", "claude")!.generateText("first"),
      jobs.text("memory", "claude")!.generateText("second"),
      jobs.text("suggestion", "claude", {})!.generateText("third", { waiting }),
    ]);
    expect(waiting).toHaveBeenCalled();
    expect(claude.calls.map((call) => call.prompt)).toEqual(["first", "second", "third"]);
  });
});

describe("what a bot watches", () => {
  it("app-watch runs on the bot's own account, and never on the helper model", async () => {
    const { state, jobs, claude, openrouter } = setup({ helper: { instanceId: "openrouter" } });
    state.bots.get("claude")!.modelSelection = { instanceId: "claude", model: "claude-opus-5-6" };
    await jobs.text("app-watch", "claude")!.generateText("Does this matter?");
    expect(claude.calls[0]?.options).toMatchObject({ model: "claude-opus-5-6", requireModel: true });
    expect(claude.calls[0]?.options?.fallback).toBeUndefined();
    expect(state.booked.map(({ row }) => row.trigger)).toEqual([{ kind: "bot", botId: "claude" }]);
    state.bots.get("pi")!.modelSelection = { instanceId: "pi", model: "pi-model" };
    expect(jobs.text("app-watch", "pi")).toBeNull();
    expect(openrouter.calls).toEqual([]);
  });

  it("app-watch runs on the chosen model through the background call of an engine that has only that", async () => {
    const { state, jobs, codex, claude } = setup();
    state.bots.get("codex")!.modelSelection = { instanceId: "codex", model: "gpt-fake-large", effort: "high" };
    await jobs.text("app-watch", "codex")!.generateText("Does this matter?");
    expect(codex.calls[0]?.options).toMatchObject({ model: "gpt-fake-large", effort: "high", requireModel: true });
    expect(codex.calls[0]?.options?.fallback).toBeUndefined();
    expect(claude.calls).toEqual([]);
  });

  it("app-watch goes ahead of memory upkeep that is still waiting", async () => {
    const { state, jobs, claude } = setup({ slots: createJobSlots(1) });
    state.bots.get("claude")!.modelSelection = { instanceId: "claude", model: "claude-opus-5-6" };
    await Promise.all([
      jobs.text("memory", "claude")!.generateText("first"),
      jobs.text("memory", "claude")!.generateText("second"),
      jobs.text("app-watch", "claude")!.generateText("third"),
    ]);
    expect(claude.calls.map((call) => call.prompt)).toEqual(["first", "third", "second"]);
  });

  it("app-watch makes no call for a bot at its usage cap", async () => {
    const { state, jobs, claude } = setup();
    state.bots.get("claude")!.modelSelection = { instanceId: "claude", model: "claude-opus-5-6" };
    state.cappedBots.add("claude");
    await expect(jobs.text("app-watch", "claude")!.generateText("p")).rejects.toThrow(/usage cap/);
    expect(claude.calls).toEqual([]);
  });
});

describe("background model settings", () => {
  const file = join(DATA_DIR, "config.json");
  beforeEach(() => {
    mkdirSync(DATA_DIR, { recursive: true });
    rmSync(file, { force: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(file, { force: true });
  });

  it("names the engines the server relies on itself, each once: the helper and the saved model for new bots", () => {
    expect(reliedOnEngines({}, {})).toEqual([]);
    expect(reliedOnEngines({ helper: { instanceId: "grok" }, defaultModelSelection: { instanceId: "claude" }, newBotDefaults: { profile: { modelSelection: { instanceId: "claude" } } } }, {})).toEqual(["grok", "claude"]);
    expect(reliedOnEngines({ helper: { instanceId: "grok" } }, { OMB_HELPER_INSTANCE: "" }), "switched off").toEqual([]);
  });

  it("is unset by default, and needs an instance before a model means anything", () => {
    expect(helperSelection({})).toBeNull();
    expect(helperSelection({ helper: {} })).toBeNull();
    expect(helperSelection({ helper: { instanceId: "  " } })).toBeNull();
    expect(helperSelection({ helper: { model: "claude-haiku-4-5" } })).toBeNull();
    expect(helperSelection({ helper: { instanceId: " claude " } })).toEqual({ instanceId: "claude" });
    expect(helperSelection({ helper: { instanceId: "openrouter", model: " openai/gpt-5.4-mini " } })).toEqual({ instanceId: "openrouter", model: "openai/gpt-5.4-mini" });
  });

  it("is off altogether when its model could not be a model id, rather than quietly using another model", () => {
    // a model id reaches a CLI's argument list, so it never starts with a dash or holds a space
    for (const model of ["--dangerously-skip-permissions", "two words", "line\nbreak"]) {
      expect(helperSelection({ helper: { instanceId: "claude", model } }), model).toBeNull();
    }
  });

  it("is read from config.json, with OMB_HELPER_INSTANCE and OMB_HELPER_MODEL winning", () => {
    expect(helperSelection(loadConfig())).toBeNull();
    writeFileSync(file, JSON.stringify({ helper: { instanceId: "claude", model: "claude-haiku-4-5" } }));
    expect(helperSelection(loadConfig())).toEqual({ instanceId: "claude", model: "claude-haiku-4-5" });
    vi.stubEnv("OMB_HELPER_INSTANCE", "openrouter");
    vi.stubEnv("OMB_HELPER_MODEL", "openai/gpt-5.4-mini");
    expect(helperSelection(loadConfig())).toEqual({ instanceId: "openrouter", model: "openai/gpt-5.4-mini" });
    // an empty value switches a saved helper off without editing the file
    vi.stubEnv("OMB_HELPER_INSTANCE", "");
    expect(helperSelection(loadConfig())).toBeNull();
  });

  it("can be set from the environment alone", () => {
    vi.stubEnv("OMB_HELPER_INSTANCE", "claude");
    expect(helperSelection(loadConfig())).toEqual({ instanceId: "claude" });
    expect(helperSelection({}, { OMB_HELPER_INSTANCE: "openrouter", OMB_HELPER_MODEL: "openai/gpt-5.4-mini" })).toEqual({ instanceId: "openrouter", model: "openai/gpt-5.4-mini" });
    // a model alone names no helper, and a model that could not be a model id switches it off, from the environment too
    expect(helperSelection({}, { OMB_HELPER_MODEL: "claude-haiku-4-5" })).toBeNull();
    expect(helperSelection({ helper: { instanceId: "claude" } }, { OMB_HELPER_MODEL: "--print" })).toBeNull();
  });

  it("is not something a settings request can switch on, and a mistyped entry never costs the rest of the file", () => {
    expect(parseConfigPatch({ helper: { instanceId: "claude" }, language: "en" })).toEqual({ language: "en" });
    expect(parseStoredConfig({ helper: { instanceId: "claude" } })).toEqual({ helper: { instanceId: "claude" } });
    expect(parseStoredConfig({ helper: "claude", language: "en" })).toEqual({ language: "en" });
    expect(parseStoredConfig({ helper: { instanceId: 7 }, language: "en" })).toEqual({ language: "en" });
  });

  it("merges partial thread-title settings and can explicitly clear the selected model", () => {
    const model = { instanceId: "openrouter", model: "vendor/title-model" };
    saveConfig(parseConfigPatch({ threadTitles: { model } }));
    saveConfig(parseConfigPatch({ threadTitles: { followUp: true } }));
    expect(loadConfig().threadTitles).toEqual({ model, followUp: true });
    saveConfig(parseConfigPatch({ threadTitles: { model: null } }));
    expect(loadConfig().threadTitles).toEqual({ model: null, followUp: true });
    expect(() => parseConfigPatch({ threadTitles: { model: { ...model, model: "--print" } } })).toThrow();
  });
});

describe("the setup card's answers", () => {
  const catalog: SideJobInstance["models"] = { default: "x-large", options: [{ id: "x-large", label: "X large" }, { id: "x-mini", label: "X mini" }] };
  function card(options: { quickModelsUsable?: boolean; modelAllowed?: SideJobsDeps["modelAllowed"]; reply?: () => string; models?: SideJobInstance["models"] } = {}) {
    const remembered: string[] = [];
    const booked: Booked[] = [];
    const api = textEngine("api", "openai-compat", options.reply, options.models ?? catalog);
    const claude = textEngine("claude", "claudeAgent", undefined, catalog);
    const own: SideJobInstance = options.quickModelsUsable === undefined ? api.instance : { ...api.instance, quickModelsUsable: () => options.quickModelsUsable! };
    const instances = new Map<string, SideJobInstance>([["api", own], ["claude", claude.instance], ["pi", turnsOnly("pi", "piAgent")]]);
    const jobs = createSideJobs({
      bot: (id) => ({ ...bot(id, id), modelSelection: { instanceId: id, model: id === "api" ? "x-large" : undefined } }),
      instance: (id) => instances.get(id) ?? null,
      refusal: () => undefined,
      helper: () => ({ instanceId: "claude" }),
      ...(options.modelAllowed ? { modelAllowed: options.modelAllowed } : {}),
      smallModels: { refused: () => new Set(), remember: (_instance, model) => remembered.push(model) },
      assertWithinBudget: () => {},
      book: (row, tokensReported, notificationThreadId) => booked.push({ row, tokensReported, notificationThreadId }),
    });
    return { jobs, api, claude, remembered, booked };
  }

  it("use the engine's fastest model, but leave Claude on its own one-off model", async () => {
    const { jobs, api, claude } = card();
    await jobs.text("setup-suggestions", "api")!.generateText("p");
    expect(api.calls[0]!.options?.model).toBe("x-mini");
    await jobs.text("setup-suggestions", "claude")!.generateText("p");
    expect(claude.calls[0]!.options?.model).toBeUndefined();
  });

  it("run at the level the fast model names for quick work", async () => {
    const { jobs, api } = card({ models: { default: "x-large", options: [{ id: "x-large", label: "X large" }, { id: "x-moon", label: "X moon", quick: { variant: "none" } }] } });
    await jobs.text("setup-suggestions", "api")!.generateText("p");
    await jobs.text("quick-actions", "api")!.generateText("p");
    expect(api.calls.map((call) => [call.options?.model, call.options?.variant])).toEqual([["x-moon", "none"], ["x-moon", "none"]]);
  });

  it("name no model where the sign-in refuses small ones or the workspace has not assigned it", async () => {
    for (const options of [{ quickModelsUsable: false }, { modelAllowed: () => false }]) {
      const { jobs, api } = card(options);
      await jobs.text("setup-suggestions", "api")!.generateText("p");
      expect(api.calls[0]!.options?.model, JSON.stringify(options)).toBeUndefined();
    }
  });

  it("remember a refused fast model, so the next card skips it", async () => {
    const { jobs, remembered } = card({ reply: () => { throw new Error("400 invalid_request_error: model x-mini is not available"); } });
    await expect(jobs.text("setup-suggestions", "api")!.generateText("p")).rejects.toThrow("x-mini");
    expect(remembered).toEqual(["x-mini"]);
  });

  it("are booked as their own rows, with the helper's job named", async () => {
    const { jobs, booked } = card();
    await jobs.text("setup-suggestions", "api")!.generateText("p");
    await jobs.text("setup-suggestions", "pi")!.generateText("p");
    expect(booked.map((entry) => entry.row.threadId)).toEqual([expect.stringMatching(/^setup-suggestions-/), expect.stringMatching(/^setup-suggestions-/)]);
    expect(booked.map((entry) => entry.row.trigger)).toEqual([{ kind: "bot", botId: "api" }, { kind: "helper", botId: "pi", job: "setup-suggestions" }]);
  });
});

describe("who writes a thread title", () => {
  const titleModel = { instanceId: "openrouter", model: "vendor/title-model" };

  it("uses the configured provider and model with usage, without acquiring a second slot", async () => {
    const slots = createJobSlots(1);
    const run = vi.spyOn(slots, "run");
    const { jobs, state, claude, openrouter } = setup({ slots });
    const writer = jobs.text("thread-title", "claude", { titleModel, threadId: "private-chat" });
    const signal = new AbortController().signal;
    expect(await writer!.generateText("title prompt", { signal, maxOutputTokens: 512 })).toBe("openrouter wrote this");
    expect(openrouter.calls[0]?.options).toMatchObject({ model: titleModel.model, signal, maxOutputTokens: 512, finalTextOnly: true });
    expect(state.booked[0]?.row).toMatchObject({ instanceId: "openrouter", model: titleModel.model, threadId: "private-chat" });
    expect(claude.calls).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    state.cappedBots.add("claude");
    await expect(writer!.generateText("another title")).rejects.toThrow("this bot has reached its usage cap");
    state.overBudget = true;
    await expect(writer!.generateText("another title")).rejects.toThrow("monthly spend limit");
    expect(openrouter.calls).toHaveLength(1);
  });

  it("keeps restricted titles on the conversation's model and forbids helper fallback", async () => {
    const { jobs, claude, openrouter } = setup({ helper: titleModel });
    const modelSelection = { instanceId: "claude", model: "conversation-sonnet" };
    await jobs.text("thread-title", "claude", { titleModel, ownOnly: true, modelSelection })!.generateText("own title");
    expect(claude.calls[0]?.options?.model).toBe(modelSelection.model);
    expect(jobs.text("thread-title", "codex", { titleModel, ownOnly: true })).toBeNull();
    expect(openrouter.calls).toEqual([]);
  });

  it("uses the conversation model or the permitted helper's one-off call", async () => {
    const { jobs, state, claude, codex, openrouter } = setup({ helper: titleModel });
    const modelSelection = { instanceId: "claude", model: "conversation-sonnet" };
    await jobs.text("thread-title", "codex", { modelSelection })!.generateText("own title");
    expect(claude.calls[0]?.options?.model).toBe(modelSelection.model);
    expect(jobs.text("thread-title", "codex")?.via).toBe("helper");
    await jobs.text("thread-title", "codex")!.generateText("helper title");
    expect(openrouter.calls[0]?.options?.model).toBe(titleModel.model);
    expect(codex.calls).toEqual([]);
    state.bots.set("codex", { ...bot("codex", "codex"), helperModel: false });
    expect(jobs.text("thread-title", "codex")).toBeNull();
  });

  it("keeps unavailable, policy-refused and unassigned selections from using another model", () => {
    const modelSelection = { instanceId: "claude", model: "company-haiku" };
    const { jobs, state } = setup({ modelAllowed: ({ model }) => [modelSelection.model, titleModel.model].includes(model) });
    expect(jobs.text("thread-title", "claude", { modelSelection, titleModel })).toBeTruthy();
    expect(jobs.text("thread-title", "claude", { modelSelection, titleModel: { instanceId: "codex", model: titleModel.model } })).toBeNull();
    expect(jobs.text("thread-title", "claude", { modelSelection, titleModel: { ...titleModel, model: "unassigned" } })).toBeNull();
    state.refused.add("openrouter");
    expect(jobs.text("thread-title", "claude", { modelSelection, titleModel })).toBeNull();
  });
});

describe("who writes a small job", () => {
  it("is the bot's own engine whenever it can: the helper is never called", async () => {
    const { jobs, state, claude, openrouter } = setup({ helper: { instanceId: "openrouter" } });
    for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) {
      const text = jobs.text(job, "claude");
      expect(text?.via, job).toBe("engine");
      expect(await text!.generateText(`${job} prompt`)).toBe("claude wrote this");
    }
    expect(claude.calls.map((call) => call.prompt)).toEqual(["compaction prompt", "memory prompt", "skill-review prompt", "setup-suggestions prompt"]);
    expect(openrouter.calls).toEqual([]);
    expect(state.booked.every((entry) => entry.row.instanceId === "claude")).toBe(true);
  });

  it("is the helper for an engine with no text call, Pi and Muse Code alike", async () => {
    const { jobs, claude } = setup();
    for (const botId of ["pi", "muse"]) {
      for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) {
        const text = jobs.text(job, botId);
        expect(text?.via, `${botId} ${job}`).toBe("helper");
        expect(await text!.generateText(`${botId} ${job}`)).toBe("claude wrote this");
      }
    }
    expect(claude.calls).toHaveLength(8);
  });

  it("is nobody when no helper is set: the job keeps the fallback it has today", () => {
    const { jobs, state } = setup({ helper: null });
    for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) {
      expect(jobs.text(job, "pi"), job).toBeNull();
      expect(jobs.text(job, "muse"), job).toBeNull();
    }
    expect(state.logs).toEqual([]);
  });

  it.each(["grok", "codex"] as const)("never answers for a person with %s's own background call, which runs a whole agent with tools", async (botId) => {
    const all = setup();
    const own = botId === "grok" ? all.acp : all.codex;
    const answer = all.jobs.text("representative", botId);
    expect(answer?.via).toBe("helper");
    await answer!.generateText("representative prompt");
    expect(own.calls).toEqual([]);
    expect(all.claude.calls.map((call) => call.prompt)).toEqual(["representative prompt"]);
    expect(setup({ helper: null }).jobs.text("representative", botId)).toBeNull();
    expect(all.jobs.text("representative", "claude")?.via, "an engine's one-off text call has no tools").toBe("engine");
  });

  it.each(["grok", "codex"] as const)("gives %s the helper for the compaction summary only: its own background call keeps memory upkeep and the skill review", async (botId) => {
    const all = setup();
    const { jobs, claude } = all;
    const own = botId === "grok" ? all.acp : all.codex;
    expect(jobs.text("memory", botId)?.via).toBe("engine");
    expect(jobs.text("skill-review", botId)?.via).toBe("engine");
    expect(await jobs.text("memory", botId)!.generateText("memory prompt")).toBe(`${botId}'s own engine wrote this`);
    expect(own.calls.map((call) => call.prompt)).toEqual(["memory prompt"]);
    expect(claude.calls).toEqual([]);
    // that call starts a whole agent process, so the summary a turn waits for never uses it
    const summary = jobs.text("compaction", botId);
    expect(summary?.via).toBe("helper");
    await summary!.generateText("summary prompt");
    expect(own.calls).toHaveLength(1);
    expect(claude.calls.map((call) => call.prompt)).toEqual(["summary prompt"]);
    expect(setup({ helper: null }).jobs.text("compaction", botId)).toBeNull();
    // the setup card's answers are waited on too, so they never start an agent process either
    const card = jobs.text("setup-suggestions", botId);
    expect(card?.via).toBe("helper");
    await card!.generateText("card prompt");
    expect(own.calls).toHaveLength(1);
    expect(setup({ helper: null }).jobs.text("setup-suggestions", botId)).toBeNull();
  });

  it("uses the engine a conversation is running on for its summary, when that is not the bot's default", async () => {
    const { jobs, state, claude, openrouter } = setup({ helper: { instanceId: "openrouter" } });
    // the bot's default is Pi, this conversation runs on Claude
    const own = jobs.text("compaction", "pi", { instance: state.instances.get("claude")! });
    expect(own?.via).toBe("engine");
    await own!.generateText("summary");
    expect(claude.calls).toHaveLength(1);
    expect(openrouter.calls).toEqual([]);
  });

  it("asks the helper for the model the setting names, and for its own default otherwise", async () => {
    const named = setup({ helper: { instanceId: "openrouter", model: "openai/gpt-5.4-mini" } });
    await named.jobs.text("memory", "pi")!.generateText("p");
    expect(named.openrouter.calls[0]!.options?.model).toBe("openai/gpt-5.4-mini");
    expect(named.state.booked[0]!.row.model).toBe("openai/gpt-5.4-mini");

    const unnamed = setup();
    await unnamed.jobs.text("memory", "pi")!.generateText("p");
    expect(unnamed.claude.calls[0]!.options).not.toHaveProperty("model");
    expect(unnamed.state.booked[0]!.row.model).toBe("claude-small");
  });

  it("passes the job's own stop signal through to whoever writes", async () => {
    const { jobs, claude } = setup();
    const controller = new AbortController();
    await jobs.text("memory", "pi")!.generateText("p", { signal: controller.signal });
    expect(claude.calls[0]!.options?.signal).toBe(controller.signal);
  });
});

describe("the small model a bot's own engine writes on", () => {
  const refusals = () => {
    const refused = new Map<string, Set<string>>();
    return {
      refused: (instanceId: string): ReadonlySet<string> => refused.get(instanceId) ?? new Set(),
      remember: (instanceId: string, model: string) => { refused.set(instanceId, new Set([...refused.get(instanceId) ?? [], model])); },
    };
  };

  it("comes with the bot's own model and the small models its engine refused, read at every call", async () => {
    const smallModels = refusals();
    const { jobs, state, codex } = setup({ smallModels });
    state.bots.set("codex", { ...bot("codex", "codex"), modelSelection: { instanceId: "codex", model: "gpt-6-astra" } });
    const memory = jobs.text("memory", "codex")!;
    await memory.generateText("first");
    codex.calls[0]!.options!.fallback!.onRefused("gpt-5.4-mini");
    await memory.generateText("second");
    expect(codex.calls.map((call) => call.options?.fallback)).toEqual([
      expect.objectContaining({ model: "gpt-6-astra", refused: new Set() }),
      expect.objectContaining({ model: "gpt-6-astra", refused: new Set(["gpt-5.4-mini"]) }),
    ]);
    expect(smallModels.refused("codex")).toEqual(new Set(["gpt-5.4-mini"]));
    expect(state.logs).toContain("small model gpt-5.4-mini refused on codex: background text runs on the bot's own model");
  });

  it("names no model of the bot's on another engine, and is never sent to a helper", async () => {
    const { jobs, state, claude, codex } = setup({ smallModels: refusals() });
    state.bots.set("pi", { ...bot("pi", "pi"), modelSelection: { instanceId: "pi", model: "pi-large" } });
    await jobs.text("memory", "pi", { instance: state.instances.get("codex")! })!.generateText("p");
    expect(codex.calls[0]!.options?.fallback).not.toHaveProperty("model");
    await jobs.text("memory", "pi")!.generateText("p");
    expect(claude.calls[0]!.options).not.toHaveProperty("fallback");
  });
});

describe("what a helper call is booked as", () => {
  it("is its own usage row: the bot it was for, the helper's instance and model, and a trigger that says helper", async () => {
    const { jobs, state } = setup();
    await jobs.text("memory", "pi")!.generateText("p");
    await jobs.text("compaction", "codex")!.generateText("p");
    await jobs.text("skill-review", "muse")!.generateText("p");
    expect(state.booked.map((entry) => entry.row)).toEqual([
      expect.objectContaining({ botId: "pi", botName: "Bot pi", instanceId: "claude", driverKind: "claudeAgent", model: "claude-small", input: 120, output: 30, costUsd: 0.002, trigger: { kind: "helper", botId: "pi", job: "memory" } }),
      expect.objectContaining({ botId: "codex", instanceId: "claude", trigger: { kind: "helper", botId: "codex", job: "compaction" } }),
      expect.objectContaining({ botId: "muse", instanceId: "claude", trigger: { kind: "helper", botId: "muse", job: "skill-review" } }),
    ]);
    // one row per call, never two calls under one key
    expect(state.booked.map((entry) => entry.row.threadId)).toEqual([
      expect.stringMatching(/^memory-[0-9a-f-]{36}$/),
      expect.stringMatching(/^compaction-[0-9a-f-]{36}$/),
      expect.stringMatching(/^skill-review-[0-9a-f-]{36}$/),
    ]);
    expect(new Set(state.booked.map((entry) => entry.row.threadId)).size).toBe(3);
    // a spend alert lands in the bot's main conversation, as for its own background calls
    expect(state.booked.map((entry) => entry.notificationThreadId)).toEqual(["main-pi", "main-codex", "main-muse"]);
    expect(state.booked.every((entry) => entry.tokensReported)).toBe(true);
  });

  it("books a helper that reports no tokens as unpriced, not as a free call", async () => {
    const { jobs, state } = setup();
    state.instances.set("claude", { ...state.instances.get("claude")!, generateText: async (_prompt, options) => {
      options?.onUsage?.({ model: "claude-small" });
      return "text";
    } });
    await jobs.text("memory", "pi")!.generateText("p");
    expect(state.booked[0]).toMatchObject({ row: { input: 0, output: 0, costUsd: null }, tokensReported: false });
  });

  it("leaves the bot's own background calls booked as they were, and its own summary unbooked", async () => {
    const { jobs, state } = setup();
    await jobs.text("memory", "claude")!.generateText("p");
    await jobs.text("skill-review", "claude")!.generateText("p");
    await jobs.text("compaction", "claude")!.generateText("p");
    await jobs.text("memory", "codex")!.generateText("p");
    expect(state.booked.map((entry) => entry.row)).toEqual([
      expect.objectContaining({ botId: "claude", instanceId: "claude", driverKind: "claudeAgent", threadId: expect.stringMatching(/^memory-/), trigger: { kind: "bot", botId: "claude" } }),
      expect.objectContaining({ botId: "claude", instanceId: "claude", threadId: expect.stringMatching(/^skill-review-/), trigger: { kind: "bot", botId: "claude" } }),
      expect.objectContaining({ botId: "codex", instanceId: "codex", driverKind: "codex", model: "codex-own", threadId: expect.stringMatching(/^memory-/), trigger: { kind: "bot", botId: "codex" } }),
    ]);
  });

  it("makes no call for a workspace at its spend limit, on the helper as on the bot's own background calls", async () => {
    const { jobs, state, claude } = setup();
    state.overBudget = true;
    await expect(jobs.text("memory", "pi")!.generateText("p")).rejects.toThrow("monthly spend limit");
    await expect(jobs.text("compaction", "codex")!.generateText("p")).rejects.toThrow("monthly spend limit");
    await expect(jobs.text("memory", "claude")!.generateText("p")).rejects.toThrow("monthly spend limit");
    expect(claude.calls).toEqual([]);
    expect(state.booked).toEqual([]);
  });
});

describe("when the helper is not used", () => {
  it("never takes over from a bot whose own engine is missing or disallowed", () => {
    const { jobs, state } = setup();
    state.refused.add("muse");
    state.refused.add("codex");
    state.instances.delete("pi");
    for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) {
      expect(jobs.text(job, "muse"), job).toBeNull();
      expect(jobs.text(job, "codex"), job).toBeNull();
      expect(jobs.text(job, "pi"), job).toBeNull();
      expect(jobs.text(job, "no-such-bot"), job).toBeNull();
    }
  });

  it("is never an engine the organisation does not allow", async () => {
    const { jobs, state, claude } = setup();
    state.refused.add("claude");
    for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) expect(jobs.text(job, "pi"), job).toBeNull();
    expect(jobs.text("compaction", "codex")).toBeNull();
    expect(claude.calls).toEqual([]);
    expect(state.logs).toEqual([expect.stringContaining("the organisation does not allow this engine")]);
  });

  it("is never a model a hosted workspace has not been assigned", () => {
    const assigned = (selection: { instanceId: string; model: string }) => selection.instanceId === "claude" && selection.model === "company-haiku";
    expect(setup({ helper: { instanceId: "claude", model: "claude-opus-5-5" }, modelAllowed: assigned }).jobs.text("memory", "pi")).toBeNull();
    expect(setup({ helper: { instanceId: "claude", model: "company-haiku" }, modelAllowed: assigned }).jobs.text("memory", "pi")?.via).toBe("helper");
    // with no model named the instance uses its own default, which a hosted workspace already limits
    expect(setup({ helper: { instanceId: "claude" }, modelAllowed: assigned }).jobs.text("memory", "pi")?.via).toBe("helper");
  });

  it("is skipped when the instance is not connected, switched off, or has no one-off text call of its own", () => {
    const missing = setup({ helper: { instanceId: "gone" } });
    expect(missing.jobs.text("memory", "pi")).toBeNull();
    expect(missing.state.logs).toEqual([expect.stringContaining('"gone" is not connected')]);

    const off = setup();
    off.state.instances.set("claude", { ...off.state.instances.get("claude")!, enabled: false });
    expect(off.jobs.text("memory", "pi")).toBeNull();

    // Codex's or an ACP engine's background call starts a whole agent process: it serves its own bots only
    for (const instanceId of ["muse", "codex", "grok"]) {
      const unable = setup({ helper: { instanceId } });
      expect(unable.jobs.text("memory", "pi"), instanceId).toBeNull();
      expect(unable.jobs.text("compaction", "pi"), instanceId).toBeNull();
      expect(unable.state.logs).toEqual([expect.stringContaining("cannot make a one-off text call")]);
    }
  });

  it("reads a helper that cannot even be looked up as no helper: nothing is thrown at the job, and it is said once", () => {
    const broken = (deps: Partial<SideJobsDeps>) => {
      const logs: string[] = [];
      const claude = textEngine("claude", "claudeAgent");
      const engines: Record<string, SideJobInstance> = { claude: claude.instance, pi: turnsOnly("pi", "piAgent") };
      const jobs = createSideJobs({
        bot: (id) => bot(id, id),
        instance: (id) => engines[id] ?? null,
        refusal: () => undefined,
        helper: () => ({ instanceId: "claude" }),
        smallModels: { refused: () => new Set(), remember: () => {} },
        assertWithinBudget: () => {},
        book: () => {},
        log: (line) => logs.push(line),
        ...deps,
      });
      return { jobs, logs, claude };
    };
    const lookups = {
      "the setting": broken({ helper: () => { throw new Error("config.json could not be read"); } }),
      "the instance": broken({ instance: (id) => { if (id === "claude") throw new Error("the registry is reloading"); return turnsOnly("pi", "piAgent"); } }),
      "the policy": broken({ refusal: (instance) => { if (instance.instanceId === "claude") throw new Error("the policy could not be read"); return undefined; } }),
      "the hosted list": broken({ helper: () => ({ instanceId: "claude", model: "m" }), modelAllowed: () => { throw new Error("no catalog"); } }),
    };
    for (const [what, { jobs, logs, claude }] of Object.entries(lookups)) {
      for (let i = 0; i < 3; i += 1) {
        for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) expect(jobs.text(job, "pi"), `${what} ${job}`).toBeNull();
      }
      expect(logs, what).toHaveLength(1);
      expect(logs[0], what).toContain("could not be looked up");
      expect(claude.calls, what).toEqual([]);
    }
  });

  it("says where the text goes, or why it does not, once per change rather than on every call", () => {
    const { jobs, state } = setup({ helper: { instanceId: "gone" } });
    for (let i = 0; i < 5; i += 1) jobs.text("memory", "pi");
    expect(state.logs).toHaveLength(1);
    state.helper = { instanceId: "claude", model: "claude-haiku-4-5" };
    for (let i = 0; i < 5; i += 1) expect(jobs.text("memory", "pi")?.via).toBe("helper");
    state.helper = { instanceId: "gone" };
    jobs.text("memory", "pi");
    expect(state.logs).toEqual([
      expect.stringContaining('"gone" is not connected'),
      expect.stringContaining('are written by "claude" (claude-haiku-4-5)'),
      expect.stringContaining('"gone" is not connected'),
    ]);
    // a bot whose own engine writes says nothing
    const quiet = setup();
    quiet.jobs.text("memory", "claude");
    expect(quiet.state.logs).toEqual([]);
  });

  it("never writes for a bot switched to never use the helper, for any of the three jobs, as if none were set", async () => {
    const { jobs, state, claude } = setup();
    // Pi has no text call at all; Codex has none for the summary
    state.bots.set("pi", { ...bot("pi", "pi"), helperModel: false });
    state.bots.set("codex", { ...bot("codex", "codex"), helperModel: false });
    for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) expect(jobs.text(job, "pi"), job).toBeNull();
    expect(jobs.text("compaction", "codex")).toBeNull();
    // nothing was asked of the helper, and nothing is said about it either
    expect(claude.calls).toEqual([]);
    expect(state.booked).toEqual([]);
    expect(state.logs).toEqual([]);

    // a bot without the switch still gets the helper, beside it
    for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) expect(jobs.text(job, "muse")?.via, job).toBe("helper");
    // and switching it back on is all it takes
    state.bots.set("pi", { ...bot("pi", "pi"), helperModel: true });
    expect(jobs.text("memory", "pi")?.via).toBe("helper");
  });

  it("reads anything but an absent switch or a strict true as never: a hand-edited record fails closed", () => {
    const { jobs, state, claude } = setup();
    for (const odd of ["false", "true", 0, 1, null, {}, []]) {
      state.bots.set("pi", { ...bot("pi", "pi"), helperModel: odd as unknown as boolean });
      for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) expect(jobs.text(job, "pi"), `${JSON.stringify(odd)} ${job}`).toBeNull();
    }
    expect(claude.calls).toEqual([]);
    expect(state.logs).toEqual([]);
    // absent and true are the only two that allow it
    state.bots.set("pi", bot("pi", "pi"));
    expect(jobs.text("memory", "pi")?.via).toBe("helper");
    state.bots.set("pi", { ...bot("pi", "pi"), helperModel: true });
    expect(jobs.text("memory", "pi")?.via).toBe("helper");
  });

  it("leaves a bot's own engine writing when the bot is switched to never use the helper", async () => {
    const { jobs, state, claude, codex, openrouter } = setup({ helper: { instanceId: "openrouter" } });
    state.bots.set("claude", { ...bot("claude", "claude"), helperModel: false });
    state.bots.set("codex", { ...bot("codex", "codex"), helperModel: false });
    for (const job of ["compaction", "memory", "skill-review", "setup-suggestions"] as const) expect(jobs.text(job, "claude")?.via, job).toBe("engine");
    await jobs.text("memory", "claude")!.generateText("p");
    await jobs.text("memory", "codex")!.generateText("p");
    expect(claude.calls).toHaveLength(1);
    expect(codex.calls).toHaveLength(1);
    expect(openrouter.calls).toEqual([]);
  });

  it("does not open the skill review to an engine that cannot mount the bot's skill tools", () => {
    const { jobs, state } = setup();
    state.instances.set("pi", turnsOnly("pi", "piAgent", false));
    expect(jobs.text("skill-review", "pi")).toBeNull();
    // the other jobs do not depend on those tools
    expect(jobs.text("memory", "pi")?.via).toBe("helper");
    // and an engine with its own text call is held to the same gate, as before
    state.instances.set("claude", { ...state.instances.get("claude")!, adapter: { capabilities: { agentsMcp: false } } });
    expect(jobs.text("skill-review", "claude")).toBeNull();
  });
});

// server/memory-upkeep.test.ts drives upkeep with a scripted engine; here the
// engine is whatever the resolver hands it, as server/index.ts wires it.
describe("memory upkeep through the resolver", () => {
  const BOT: UpkeepBot = { id: "pi", name: "Bot pi" };
  const facts = JSON.stringify([{ text: "The person is vegetarian", kind: "preference", evidence: "I'm vegetarian", confidence: 0.9 }]);
  const turns = [{ person: "I'm vegetarian", bot: "Noted." }];

  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    rmSync(WORKSPACES_DIR, { recursive: true, force: true });
  });

  const upkeep = (jobs: ReturnType<typeof setup>["jobs"]) => createMemoryUpkeep({
    bots: () => [BOT],
    bot: (id) => (id === BOT.id ? BOT : undefined),
    engine: (botId) => jobs.text("memory", botId),
    busy: () => false,
    addToAboutMe: () => 0,
    sourceLabel: () => 'chat "Plans"',
    quietMs: () => 60_000,
    tidyHour: () => 3,
    now: () => new Date(2026, 8, 25, 10, 0),
  });
  const memory = () => readFileSync(join(workspaceDir(BOT.id), "MEMORY.md"), "utf8");

  it("persists the actual fallback model in the upkeep status for the configured choice", async () => {
    const { jobs, state } = setup();
    const selection = { instanceId: "openrouter", model: "vendor/memory" };
    const automatic = "vendor/auto";
    state.bots.set(BOT.id, { ...bot(BOT.id, selection.instanceId), memoryModel: selection });
    const calls = vi.fn(async (prompt: string, options?: TextGenerationOptions) => {
      if (options?.model === selection.model) throw new ChatHttpError(404, "upstream HTTP 404: No endpoints for this model found.");
      options?.checkModel?.(automatic);
      options?.onUsage?.({ model: "vendor/served" });
      return prompt.includes("CAPTURE step") ? facts : '{"moves": []}';
    });
    const own = state.instances.get(selection.instanceId)!;
    state.instances.set(selection.instanceId, { ...own, openRouter: true, models: { default: automatic, options: [] }, generateText: calls });
    const service = upkeep(jobs);

    expect(await service.capture({ botId: BOT.id, threadId: "t1", turns })).toMatchObject({ added: 1 });
    expect(calls.mock.calls.map(([, options]) => options?.model)).toEqual([selection.model, undefined]);
    expect(upkeep(jobs).status(BOT.id).memoryModel).toEqual({ ...selection, last: { ...selection, state: "fallback", used: "vendor/served" } });
  });

  it("captures for a Pi bot once a helper is set", async () => {
    const { jobs, state } = setup();
    state.instances.set("claude", textEngine("claude", "claudeAgent", (prompt) => (prompt.includes("CAPTURE step") ? facts : '{"moves": []}')).instance);
    const service = upkeep(jobs);
    expect(service.status(BOT.id).modelSteps).toBe(true);
    expect(await service.capture({ botId: BOT.id, threadId: "t1", turns })).toMatchObject({ added: 1 });
    expect(memory()).toContain("The person is vegetarian");
    expect(state.booked.length).toBeGreaterThan(0);
    expect(state.booked.every((entry) => entry.row.botId === BOT.id && entry.row.instanceId === "claude" && entry.row.trigger.kind === "helper")).toBe(true);
  });

  it("captures nothing without a helper, and says the engine cannot, as today", async () => {
    const service = upkeep(setup({ helper: null }).jobs);
    expect(service.status(BOT.id).modelSteps).toBe(false);
    expect(await service.capture({ botId: BOT.id, threadId: "t1", turns })).toMatchObject({ added: 0, note: NO_TEXT_ENGINE });
    expect(await service.tidy(BOT.id)).toMatchObject({ contradictionsChecked: false, note: NO_TEXT_ENGINE });
  });

  it("captures nothing for a bot switched to never use the helper, with a helper set: the same answer as with none", async () => {
    const { jobs, state, claude } = setup();
    state.bots.set(BOT.id, { ...bot(BOT.id, "pi"), helperModel: false });
    const service = upkeep(jobs);
    expect(service.status(BOT.id).modelSteps).toBe(false);
    expect(await service.capture({ botId: BOT.id, threadId: "t1", turns })).toMatchObject({ added: 0, note: NO_TEXT_ENGINE });
    expect(await service.tidy(BOT.id)).toMatchObject({ contradictionsChecked: false, note: NO_TEXT_ENGINE });
    expect(claude.calls).toEqual([]);
  });

  it("writes nothing and fails nothing when the helper throws or the workspace is at its spend limit", async () => {
    const failing = setup();
    failing.state.instances.set("claude", textEngine("claude", "claudeAgent", () => Promise.reject(new Error("503 from the provider"))).instance);
    ensureWorkspace(BOT.id);
    const before = memory();
    expect(await upkeep(failing.jobs).capture({ botId: BOT.id, threadId: "t1", turns })).toMatchObject({ added: 0, note: "The capture call did not answer in time." });
    expect(memory()).toBe(before);

    const capped = setup();
    capped.state.overBudget = true;
    expect(await upkeep(capped.jobs).capture({ botId: BOT.id, threadId: "t1", turns })).toMatchObject({ added: 0, note: "The capture call did not answer in time." });
    expect(capped.claude.calls).toEqual([]);
    expect(memory()).toBe(before);
  });
});

describe("background engine calls across bots", () => {
  it("run a few at once, while the ones a turn or a person waits on start at once", async () => {
    let open = 0, most = 0;
    const releases: Array<() => void> = [];
    const { jobs, state } = setup({ slots: createJobSlots(1) });
    state.instances.set("claude", { ...state.instances.get("claude")!, generateText: async () => {
      open += 1; most = Math.max(most, open);
      await new Promise<void>((resolve) => releases.push(resolve));
      open -= 1;
      return "ok";
    } });
    const memory = [jobs.text("memory", "claude")!.generateText("a"), jobs.text("memory", "claude")!.generateText("b")];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(open).toBe(1);
    const summary = jobs.text("compaction", "claude")!.generateText("c");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(open).toBe(2);
    while (releases.length || open) { releases.shift()?.(); await new Promise((resolve) => setTimeout(resolve, 5)); }
    expect(await Promise.all([...memory, summary])).toEqual(["ok", "ok", "ok"]);
    expect(most).toBe(2);
  });
});

it("allows a pinned comparison only through an explicit comparison capability", async () => {
  const { jobs, state, codex, claude } = setup();
  const scout = state.bots.get("codex")!;
  scout.modelSelection = { instanceId: "codex", model: "chosen" };
  expect(jobs.text("workflow-compare", "codex")).toBeNull();
  codex.instance.generateComparisonText = codex.instance.generateMemoryText!;
  const runner = jobs.text("workflow-compare", "codex")!;
  await runner.generateText("classify");
  expect(codex.calls[0]?.options).toMatchObject({ model: "chosen", requireModel: true, finalTextOnly: true });
  expect(codex.calls[0]?.options?.fallback).toBeUndefined();
  scout.modelSelection = { instanceId: "codex", model: "changed" };
  await expect(runner.generateText("again")).rejects.toMatchObject({ status: 409 });
  expect(codex.calls).toHaveLength(1);
  expect(claude.calls).toHaveLength(0);
});

it("compares on one exact allowed text model without helper or background fallback",async()=>{
  const {jobs,state,codex,openrouter,claude}=setup();
  expect(jobs.text("workflow-compare","codex")).toBeNull();
  expect(codex.calls).toHaveLength(0);
  const selection={instanceId:"openrouter",model:"provider/allowed"};
  state.bots.get("openrouter")!.modelSelection=selection;
  const runner=jobs.text("workflow-compare","openrouter")!;
  await runner.generateText("Sample");
  expect(openrouter.calls[0]?.options).toMatchObject({model:selection.model,requireModel:true,finalTextOnly:true});
  expect(openrouter.calls[0]?.options?.fallback).toBeUndefined();
  expect(runner.comparison?.cost()).toBe(0.002);
  expect(state.booked).toHaveLength(1);
  state.cappedBots.add("openrouter");
  await expect(runner.generateText("Again")).rejects.toThrow(/usage cap/);
  expect(openrouter.calls).toHaveLength(1);
  expect(claude.calls).toHaveLength(0);
});

it("never sends the queued comparison after its viewer loses access",async()=>{
  const {workflowCompareModel}=await import("./side-jobs.ts");
  const {jobs,openrouter,state}=setup();
  state.bots.get("openrouter")!.modelSelection={instanceId:"openrouter",model:"provider/allowed"};
  const compare=workflowCompareModel(jobs,"openrouter")!;
  await expect(compare.generate("Private example",new AbortController().signal,()=>{throw Error("revoked")})).rejects.toThrow("revoked");
  expect(openrouter.calls).toHaveLength(0);
  expect(state.booked).toHaveLength(0);
});

it("classifies feedback on the pinned engine without falling back to a helper", async () => {
  const { jobs, state, codex, claude } = setup();
  state.bots.get("codex")!.modelSelection = { instanceId: "codex", model: "chosen" };
  expect(jobs.text("chat-feedback", "codex")).toBeNull();
  codex.instance.generateComparisonText = codex.instance.generateMemoryText!;
  const runner = jobs.text("chat-feedback", "codex")!;
  await runner.generateText("classify");
  expect(codex.calls[0]?.options).toMatchObject({ model: "chosen", requireModel: true, finalTextOnly: true });
  expect(claude.calls).toHaveLength(0);
});
