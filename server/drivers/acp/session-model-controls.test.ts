import { describe, expect, it, vi } from "vitest";
import { AppliedConfig } from "./applied-config.ts";
import { pickSessionModel, receiveConfigOptionUpdate, SessionModelControls } from "./session-model-controls.ts";

const thought = (value = "low") => ({ id: "thought_level", type: "select", category: "thought_level", currentValue: value,
  options: [{ value: "low", name: "Low" }, { value: "max", name: "Max" }] });
const modern = (model: string) => ({ configOptions: [
  { id: "model", type: "select", currentValue: model, options: [{ value: "one", name: "One" }, { value: "two", name: "Two" }] }, thought(),
] });
const legacy = (model: string) => ({ models: { currentModelId: model, availableModels: [{ modelId: "one", name: "One" }, { modelId: "two", name: "Two" }] }, configOptions: [thought()] });

function fixture(model = "two") {
  let state: any;
  const report = vi.fn();
  const controls = new SessionModelControls({
    selection: { configId: "model", agentDefault: "agent-default", allowLegacy: true }, variants: true,
    displayName: "Custom ACP", model: () => model, reportedModel: () => model,
    state: () => state, store: (value) => { state = value; }, report,
  });
  return { controls, report, state: () => state };
}

describe("ACP session model controls", () => {
  it("ignores idle updates without the live session ID, including their effect on confirmed options", () => {
    const appliedConfig = new AppliedConfig();
    appliedConfig.accepted("thought_level", "low");
    const session = { sessionId: "s", current: null, appliedConfig, sessionConfigResult: modern("one") };
    for (const id of ["other", undefined]) receiveConfigOptionUpdate(session, id, modern("two"));
    expect(session.sessionConfigResult).toEqual(modern("one"));
    expect(appliedConfig.holds("thought_level", "low", "low")).toBe(true);
  });

  it("replaces the entire idle option list while keeping legacy session state", () => {
    const appliedConfig = new AppliedConfig();
    appliedConfig.accepted("thought_level", "low");
    const session = { sessionId: "s", current: null, appliedConfig, sessionConfigResult: legacy("one") };
    receiveConfigOptionUpdate(session, "s", { configOptions: [] });
    expect(session.sessionConfigResult).toEqual({ models: legacy("one").models, configOptions: [] });
    expect(appliedConfig.holds("thought_level", "low", "low")).toBe(false);
  });

  it.each([
    { acknowledged: "wire-model", shared: undefined, expected: ["local::picker-model"] },
    { acknowledged: "wire-model", shared: ["wire-model", "other"], expected: ["local::picker-model", "other"] },
    { acknowledged: "fallback", shared: undefined, expected: ["fallback"] },
  ])("names the acknowledged model in usage limits without losing picker ids: $acknowledged, $shared", ({ acknowledged, shared, expected }) => {
    let state = modern("wire-model");
    const controls = new SessionModelControls({
      selection: { configId: "model" }, variants: false, displayName: "Agent",
      model: () => "wire-model", reportedModel: () => "local::picker-model",
      state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    controls.receive(modern(acknowledged), true);
    expect(controls.usageLimit((model) => model === acknowledged
      ? { limit: "model", ...(shared ? { limitModels: shared } : {}) } : { limit: "engine" }))
      .toEqual({ limit: "model", limitModels: expected });
    expect(controls.usageLimit(() => ({ limit: "engine" }))).toEqual({ limit: "engine" });
  });

  it("holds the agent default as well as the model it resolves to, so the next default turn finds the hold", () => {
    let state = modern("openai-codex/gpt-6.1");
    const controls = new SessionModelControls({
      selection: { configId: "model", agentDefault: "agent-default" }, variants: false, displayName: "OMP",
      model: () => "agent-default", reportedModel: () => "openai-codex/gpt-6.1",
      state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    controls.receive(modern("openai-codex/gpt-6.1"), true);
    expect(controls.usageLimit((model) => model === "openai-codex/gpt-6.1"
      ? { limit: "model", limitModels: ["openai-codex/gpt-6.1"] } : { limit: "engine" }))
      .toEqual({ limit: "model", limitModels: ["openai-codex/gpt-6.1", "agent-default"] });
  });

  it("keeps a confirmed notification when the modern setter replies with an empty acknowledgement", async () => {
    const { controls } = fixture();
    controls.receive(modern("one"), true);
    const request = vi.fn(async (_method, _params, _timeout, receive) => { controls.receive(modern("two")); receive({}); return {}; });
    await expect(controls.select(request, "s", 100)).resolves.toBe("two");
    expect(request).toHaveBeenCalledWith("session/set_config_option", { sessionId: "s", configId: "model", value: "two" }, 100, expect.any(Function));
    expect(controls.variant("max").options).toHaveLength(2);
  });

  it("rejects a modern acknowledgement that never confirms the requested model", async () => {
    const { controls } = fixture();
    controls.receive(modern("one"), true);
    await expect(controls.select(async () => ({}), "s", 100)).rejects.toThrow("did not switch to two");
  });

  it("records an unlisted model after an empty acknowledgement even when a config update arrived first", async () => {
    let state: any = {};
    const controls = new SessionModelControls({
      selection: { configId: "model", allowLegacy: true, setModelWhenUnlisted: true }, variants: true,
      displayName: "Droid", model: () => "two", reportedModel: () => "two",
      state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    const update = { configOptions: [thought()] };
    const request = vi.fn(async (_method, _params, _timeout, receive) => { controls.receive(update); receive?.({}); return {}; });
    await expect(controls.select(request, "s", 100)).resolves.toBe("two");
    expect(controls.modelOf(state)).toBe("two");
    expect(state.configOptions).toEqual(update.configOptions);
    expect(controls.variant("max").options).toHaveLength(2);
  });

  it("uses session/set_model when a legacy driver lists no models", async () => {
    let state: any = {};
    const controls = new SessionModelControls({
      selection: { configId: "model", allowLegacy: true, setModelWhenUnlisted: true }, variants: false,
      displayName: "Droid", model: () => "two", reportedModel: () => "two",
      state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    const request = vi.fn(async (_method, _params, _timeout, receive) => { receive?.({}); return {}; });
    await expect(controls.select(request, "s", 100)).resolves.toBe("two");
    expect(request).toHaveBeenCalledWith("session/set_model", { sessionId: "s", modelId: "two" }, 100, expect.any(Function));
  });

  it("treats an empty model list as unlisted so a later selection still calls session/set_model", async () => {
    let state: any = { models: { currentModelId: "one", availableModels: [] } };
    let wanted = "two";
    const controls = new SessionModelControls({
      selection: { configId: "model", allowLegacy: true, setModelWhenUnlisted: true }, variants: false,
      displayName: "Droid", model: () => wanted, reportedModel: () => wanted,
      state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    const request = vi.fn(async (_method, _params, _timeout, receive) => { receive?.({}); return {}; });
    await expect(controls.select(request, "s", 100)).resolves.toBe("two");
    wanted = "three";
    await expect(controls.select(request, "s", 100)).resolves.toBe("three");
    expect(request.mock.calls.map((call) => call[1])).toEqual([
      { sessionId: "s", modelId: "two" },
      { sessionId: "s", modelId: "three" },
    ]);
  });

  it("accepts a legacy model response with model-specific thought options and preserves the model on thought updates", async () => {
    const { controls, state } = fixture();
    controls.receive(legacy("one"), true);
    await expect(controls.select(async (_method, _params, _timeout, receive) => { const result = legacy("two"); receive?.(result); return result; }, "s", 100)).resolves.toBe("two");
    controls.receive({ configOptions: [thought("max")] });
    expect(controls.modelOf(state())).toBe("two");
    expect(controls.variant("max").currentValue).toBe("max");
  });

  it("accepts a legacy fresh notification followed by an empty acknowledgement", async () => {
    const { controls } = fixture();
    controls.receive(legacy("one"), true);
    const request = vi.fn(async (_method, _params, _timeout, receive) => { controls.receive(legacy("two")); receive({}); return {}; });
    await expect(controls.select(request, "s", 100)).resolves.toBe("two");
    expect(request).toHaveBeenCalledWith("session/set_model", { sessionId: "s", modelId: "two" }, 100, expect.any(Function));
    expect(controls.variant("max").options).toHaveLength(2);
  });

  it("does not carry the previous model's thoughts across an empty legacy setter acknowledgement", async () => {
    const { controls } = fixture();
    controls.receive(legacy("one"), true);
    await expect(controls.select(async (_method, _params, _timeout, receive) => { receive?.({}); return {}; }, "s", 100)).resolves.toBe("two");
    expect(() => controls.variant("max")).toThrow("does not advertise variant");
  });

  it("preserves agent-default without issuing a model setter, including agents with no catalog", async () => {
    const { controls } = fixture("agent-default");
    controls.receive({}, true);
    const request = vi.fn();
    await expect(controls.select(request, "s", 100)).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(controls.usesAgentDefault()).toBe(true);
  });

  it.each([modern, legacy])("does not overwrite a newer notification with an earlier model-set response", async (stateFor) => {
    const { controls } = fixture();
    controls.receive(stateFor("one"), true);
    const request = async (_method: string, _params: unknown, _timeout: number, receive?: (result: unknown) => void) => {
      const response = stateFor("two");
      receive?.(response);
      controls.receive(stateFor("one"));
      return response;
    };
    await expect(controls.select(request, "s", 100)).rejects.toThrow("did not switch to two");
  });

  it("accepts an unset currentValue only for an id the driver names", async () => {
    let state: any;
    const modelOption = (currentValue?: string) => ({ configOptions: [{ id: "model", type: "select", ...(currentValue === undefined ? {} : { currentValue }),
      options: [{ value: "auto", name: "Auto" }, { value: "one", name: "One" }] }] });
    const controlsFor = (model: string) => new SessionModelControls({
      selection: { configId: "model", unsetIds: ["auto"] }, variants: false, displayName: "GitHub Copilot",
      model: () => model, reportedModel: () => model, state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    const unset = modelOption();
    controlsFor("auto").receive(modelOption("one"), true);
    await expect(controlsFor("auto").select(async (_method, _params, _timeout, receive) => { receive?.(unset); return unset; }, "s", 100)).resolves.toBe("auto");
    expect(controlsFor("auto").confirms("auto")).toBe(true);
    expect(controlsFor("one").confirms("one")).toBe(false);
    controlsFor("one").receive(modelOption("one"), true);
    await expect(controlsFor("auto").select(async (_method, _params, _timeout, receive) => { receive?.(modelOption("one")); return modelOption("one"); }, "s", 100)).rejects.toThrow("did not switch to auto (still one)");
    controlsFor("one").receive(modelOption(), true);
    await expect(controlsFor("one").select(async () => ({}), "s", 100)).rejects.toThrow("did not switch to one (still unknown)");
  });

  it("a driver that sets its own model confirms it from session/set_model, even when the CLI lists no models", () => {
    let state: any = {};
    const controls = new SessionModelControls({
      variants: true, displayName: "Droid", model: () => "claude-opus-5", reportedModel: () => "claude-opus-5",
      state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    expect(controls.confirms("claude-opus-5")).toBe(false);
    state = { models: { currentModelId: "claude-opus-5" } };
    expect(controls.confirms("claude-opus-5")).toBe(true);
    expect(controls.confirms("gpt-5")).toBe(false);
  });

  it("clears the previous native session's settings when a new session has none", () => {
    const { controls, state } = fixture();
    controls.receive(modern("two"), true);
    controls.receive({}, true);
    expect(controls.modelOf(state())).toBeNull();
    expect(() => controls.variant("low")).toThrow("does not advertise variant");
  });

  it("confirms legacy models.currentModelId only when allowLegacy is configure and no model config option exists", () => {
    let state: any = { models: { currentModelId: "two" } };
    const controls = new SessionModelControls({
      selection: { configId: "model", allowLegacy: "configure" }, variants: true, displayName: "Droid",
      model: () => "two", reportedModel: () => "two", state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    expect(controls.modelOf(state)).toBe("two");
    expect(controls.confirms("two")).toBe(true);
    state = { ...modern("one"), models: { currentModelId: "two" } };
    expect(controls.modelOf(state)).toBe("one");
    expect(controls.confirms("two")).toBe(false);
  });
});

describe("picking the session model before the setter runs", () => {
  const catalog = { default: "one", options: [{ id: "one", label: "One" }, { id: "two", label: "Two" }] };
  const pick = (support: Parameters<typeof pickSessionModel>[0], model: string, session: any = { sessionConfigResult: modern("one") }, ownProcess = true, variant?: string) =>
    pickSessionModel(support, { configId: "model", session, requested: { threadId: "t", text: "hi", model }, turn: { threadId: "t", text: "hi", model },
      variant, reportedModel: model, catalog, ownProcess });

  it("maps a legacy pick onto the live catalog before the stale and fallback checks", () => {
    const normalizeSessionSelection = vi.fn((turn, offered: readonly string[]) => offered.includes("two") ? { ...turn, model: "two", variant: "max" } : turn);
    const picked = pick({ displayName: "Agent", normalizeSessionSelection, fallbackModel: () => "one" }, "two-max");
    expect(normalizeSessionSelection).toHaveBeenCalledWith(expect.objectContaining({ model: "two-max" }), ["one", "two"], catalog);
    expect(picked).toMatchObject({ turn: { model: "two", variant: "max" }, variant: "max", reportedModel: "two-max", staleProcess: false, notice: null });
  });

  it("falls back to the driver's pick with one notice per session for a model the session no longer offers", () => {
    const session = { sessionConfigResult: modern("one") };
    const support = { displayName: "Agent", fallbackModel: () => "one" };
    expect(pick(support, "retired", session)).toMatchObject({ turn: { model: "one" }, reportedModel: "one", notice: expect.stringContaining("no longer offers retired") });
    expect(pick(support, "retired", session)).toMatchObject({ turn: { model: "one" }, notice: null });
    expect(pick({ displayName: "Agent" }, "retired", session)).toMatchObject({ turn: { model: "retired" }, notice: null });
  });

  it("names the wanted model to the driver, and keeps it when the driver puts no other in its place", () => {
    const fallbackModel = vi.fn(() => null), session = { sessionConfigResult: modern("one") };
    expect(pick({ displayName: "Agent", fallbackModel }, "retired", session)).toMatchObject({ turn: { model: "retired" }, reportedModel: "retired", staleProcess: false, notice: null });
    expect(fallbackModel).toHaveBeenCalledWith(session.sessionConfigResult, "one", "retired");
  });

  it("asks a process that ran before the turn for a catalog model it lacks, instead of falling back", () => {
    const support = { displayName: "Agent", fallbackModel: () => "one" };
    const session = { sessionConfigResult: { configOptions: [{ id: "model", type: "select", currentValue: "one", options: [{ value: "one", name: "One" }] }] } };
    expect(pick(support, "two", session, false)).toMatchObject({ turn: { model: "two" }, staleProcess: true, notice: null });
    expect(pick({ displayName: "Agent" }, "two", session, false)).toMatchObject({ turn: { model: "two" }, staleProcess: true, notice: null });
    expect(pick(support, "two", session)).toMatchObject({ turn: { model: "one" }, staleProcess: false, notice: expect.stringContaining("no longer offers two") });
    expect(pick(support, "retired", session, false)).toMatchObject({ turn: { model: "one" }, staleProcess: false });
    expect(pickSessionModel(support, {
      configId: "model",
      session,
      requested: { threadId: "t", text: "hi", model: "two" },
      turn: { threadId: "t", text: "hi", model: "wire:two" },
      variant: undefined,
      reportedModel: "two",
      catalog,
      ownProcess: false,
    })).toMatchObject({ turn: { model: "wire:two" }, staleProcess: true, notice: null });
  });

  it("refuses to substitute a different model for a catalog-listed variant pick", () => {
    const session = { sessionConfigResult: { models: { currentModelId: "one", availableModels: [{ modelId: "one", name: "One" }] } } };
    expect(() => pick({ displayName: "Agent", fallbackModel: () => "one" }, "two", session, true, "max"))
      .toThrow("does not advertise model two for variant max");
  });
});
