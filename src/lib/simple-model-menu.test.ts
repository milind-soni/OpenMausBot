import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo, ModelSelection } from "@/state/store";
import { favoriteKey, favoriteModels, forgetFavoriteModelsForTest, toggleFavoriteModel } from "./favorite-models";
import { forgetHiddenModelsForTest, hiddenModelKey } from "./hidden-models";
import { modelName, nameBesideMark, simpleModelMenu, SIMPLE_SEARCH_AFTER } from "./simple-model-menu";

vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});

type Menu = ReturnType<typeof simpleModelMenu>;
type Option = InstanceInfo["models"]["options"][number];

const claudeModels: Option[] = [
  { id: "sonnet-5", label: "Claude Sonnet 5" },
  { id: "fable-5-1", label: "Claude Fable 5.1" },
  { id: "fable-5", label: "Claude Fable 5" },
  { id: "opus-5-5", label: "Claude Opus 5.5" },
  { id: "opus-5", label: "Claude Opus 5" },
  { id: "haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "haiku-5", label: "Claude Haiku 5" },
  { id: "sonnet-4-5", label: "Claude Sonnet 4.5" },
];
const engine = (instanceId: string, driverKind: string, displayName: string, access: InstanceInfo["access"], options: Option[], extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId, driverKind, displayName, access,
  snapshot: { state: "available", version: "1.0.0", authenticated: true },
  models: { default: options.find((option) => !option.custom)?.id ?? "", options },
  ...extra,
});
const claude = (extra: Partial<InstanceInfo> = {}, options = claudeModels) => engine("claude", "claudeAgent", "Claude", "subscription", options, { ...extra, models: { default: "sonnet-5", options } });
const codex = engine("codex", "codex", "Codex", "subscription", [{ id: "gpt-5.6", label: "GPT-5.6" }, { id: "gpt-5.6-mini", label: "GPT-5.6 mini" }, { id: "gpt-5.5", label: "GPT-5.5" }]);
const cursor = engine("cursor", "cursorAgent", "Cursor", "subscription", [{ id: "auto", label: "Auto" }]);
const openaiKey = engine("openai", "openai-compat", "OpenAI", "api", [{ id: "gpt-5.6", label: "GPT-5.6" }]);
const claudeKey = engine("claudeApi", "claudeAgent", "Claude (API key)", "api", claudeModels.slice(0, 2));
const thinkingLevels = [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }];
const antigravity = engine("antigravity", "antigravityAgent", "Google Gemini", "subscription", [
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", variants: thinkingLevels },
  { id: "gemini-4-neon", label: "Gemini 4 Neon", variants: thinkingLevels },
], { capabilities: { modelVariants: true } });
const pi = engine("pi", "piAgent", "pi", "custom", [
  { id: "llama", label: "Llama 4", custom: true },
  { id: "gemma", label: "Gemma 4", custom: true, loaded: true },
]);
const sonnet: ModelSelection = { instanceId: "claude", model: "sonnet-5" };

function menu(listed: InstanceInfo[], options: Partial<Parameters<typeof simpleModelMenu>[0]> = {}): Menu {
  return simpleModelMenu({
    instances: listed, listed, selection: sonnet,
    bot: { name: "Pepper", selection: sonnet },
    query: "", expanded: new Set(), probing: new Set(), loading: false,
    ...options,
  });
}
const rows = (built: Menu, index = 0) => {
  const body = built.groups[index]!.body;
  return body.kind === "models" ? body.rows.map((row) => row.label) : [];
};
const body = (built: Menu, index = 0) => built.groups[index]!.body;

describe("a starred model", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    forgetFavoriteModelsForTest();
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) });
  });
  afterEach(() => {
    stored.clear();
    forgetFavoriteModelsForTest();
  });

  it("comes first among its provider's suggestions, and counts against them", () => {
    toggleFavoriteModel("claude", "haiku-5");
    const built = menu([claude()]);
    expect(built.favorites.map((entry) => entry.row.label)).toEqual(["Haiku 5"]);
    expect(rows(built)).toEqual(["Haiku 5", "Fable 5.1", "Fable 5", "Opus 5.5"]);
  });

  it("carries a star saved on a thinking level over to its model, and leaves the level key", () => {
    const level = JSON.stringify(["gemini-4-neon", "high"]);
    stored.set("omb-favorite-models", JSON.stringify([favoriteKey("antigravity", level)]));
    forgetFavoriteModelsForTest();
    const built = menu([antigravity]);
    expect(built.favorites.map((entry) => entry.row.label)).toEqual(["Gemini 4 Neon"]);
    expect(favoriteModels().has(favoriteKey("antigravity", "gemini-4-neon"))).toBe(true);
    expect(favoriteModels().has(favoriteKey("antigravity", level))).toBe(true);
    toggleFavoriteModel("antigravity", "gemini-4-neon");
    expect(favoriteModels().has(favoriteKey("antigravity", "gemini-4-neon"))).toBe(false);
    expect(favoriteModels().has(favoriteKey("antigravity", level))).toBe(false);
  });

  it("lists one row per thinking level for a menu with no reasoning row of its own", () => {
    const built = menu([antigravity], { expandVariants: true, expanded: new Set(["antigravity"]) });
    expect(rows(built)).toEqual([
      "Gemini 3.8 Flash · Low", "Gemini 3.8 Flash · Medium",
      "Gemini 4 Neon · Low", "Gemini 4 Neon · Medium",
    ]);
    expect(body(built)).toMatchObject({ kind: "models", total: 4 });
    const group = body(built);
    expect(group.kind === "models" ? group.rows[0] : undefined).toMatchObject({ model: "gemini-3.8-flash", variant: "low" });
  });

  it("pins every provider's starred models above the providers, newest first", () => {
    toggleFavoriteModel("claude", "haiku-5");
    toggleFavoriteModel("codex", "gpt-5.5");
    const built = menu([claude(), codex]);
    expect(built.favorites.map((entry) => [entry.row.label, entry.row.route])).toEqual([
      ["GPT-5.5", "OpenAI"],
      ["Haiku 5", "Claude"],
    ]);
    expect(rows(built, 1)[0]).toBe("GPT-5.5");
  });

  it("stays first in a search", () => {
    const many = Array.from({ length: 14 }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` }));
    toggleFavoriteModel("claude", "model-13");
    const found = menu([claude({}, many)], {
      query: "model",
      selection: { instanceId: "claude", model: "model-0" },
      bot: { name: "Pepper", selection: { instanceId: "claude", model: "model-0" } },
    });
    expect(found.favorites).toEqual([]);
    expect(rows(found)[0]).toBe("Model 13");
  });

  it("leaves a starred model out of Favorites when it cannot be picked", () => {
    const models = claudeModels.map((option) => option.id === "haiku-5" ? { ...option, orgBlocked: true as const }
      : option.id === "opus-5" ? { ...option, needsCliUpdate: "2.1.1" } : option);
    toggleFavoriteModel("claude", "haiku-5");
    toggleFavoriteModel("claude", "opus-5");
    const built = menu([claude({}, models)]);
    expect(built.favorites).toEqual([]);
    const group = built.groups[0]!.body;
    expect(group.kind === "models" && group.rows.filter((row) => row.blocked).map((row) => row.option.id)).toEqual(["opus-5", "haiku-5"]);
  });

  it("stays out of another provider, and goes back when unstarred", () => {
    toggleFavoriteModel("codex", "haiku-5");
    expect(rows(menu([claude()]))).toEqual(["Fable 5.1", "Fable 5", "Opus 5.5", "Opus 5"]);
    toggleFavoriteModel("claude", "haiku-5");
    toggleFavoriteModel("claude", "haiku-5");
    expect(rows(menu([claude()]))).toEqual(["Fable 5.1", "Fable 5", "Opus 5.5", "Opus 5"]);
  });

  it("survives a reload, and a saved list that makes no sense counts as none", () => {
    toggleFavoriteModel("claude", "haiku-5");
    forgetFavoriteModelsForTest();
    expect(favoriteModels().has(favoriteKey("claude", "haiku-5"))).toBe(true);
    stored.set("omb-favorite-models", "{not json");
    forgetFavoriteModelsForTest();
    expect(favoriteModels().size).toBe(0);
    stored.set("omb-favorite-models", JSON.stringify({ a: 1 }));
    forgetFavoriteModelsForTest();
    expect(favoriteModels().size).toBe(0);
  });
});

describe("Ollama in the Simple model menu", () => {
  const ollama = engine("openaiCompat", "openai-compat", "Ollama", "api", [
    { id: "llama3.2:latest", label: "llama3.2:latest", custom: true, local: { bytes: 2_019_393_189, parameters: "3.2B", quantization: "Q4_K_M", tools: true } },
    { id: "gemma2:2b", label: "gemma2:2b", custom: true, local: { bytes: 912_000_000, parameters: "2.6B", tools: false } },
  ], { serverKind: "ollama" });

  it("is headed Ollama, with no API key, and says what each pulled model is", () => {
    const built = menu([ollama], { selection: { instanceId: "openaiCompat", model: "" } });
    expect(built.groups.map((group) => group.label)).toEqual(["Ollama"]);
    const body = built.groups[0]!.body;
    expect(body.kind === "models" && body.rows.map((row) => [row.label, row.detail])).toEqual([
      ["llama3.2:latest", "3.2B · Q4_K_M · 2 GB"],
      ["gemma2:2b", "2.6B · 912 MB · No tools"],
    ]);
  });

  it("says what the selected model is too", () => {
    const built = menu([ollama], { selection: { instanceId: "openaiCompat", model: "gemma2:2b" } });
    expect(built.current).toMatchObject({ label: "gemma2:2b", meta: "2.6B · 912 MB · No tools", title: "Ollama · gemma2:2b · 2.6B · 912 MB · No tools" });
  });

  it("keeps the API key heading for another OpenAI-compatible server", () => {
    expect(menu([openaiKey]).groups.map((group) => group.label)).toEqual(["OpenAI · API key"]);
  });
});

describe("the Simple model menu", () => {
  it("puts the current model on top, then the rest of its provider under a heading, in short names", () => {
    const built = menu([claude()]);
    expect(built.current).toMatchObject({ label: "Claude Sonnet 5", title: "Claude · Claude Sonnet 5", warning: false, pending: false });
    expect(built.current!.meta).toBeUndefined();
    expect(built.groups.map((group) => group.label)).toEqual(["Claude"]);
    expect(rows(built)).toEqual(["Fable 5.1", "Fable 5", "Opus 5.5", "Opus 5"]);
    expect(body(built)).toMatchObject({ kind: "models", total: 8, toggle: "more" });
    expect(built.search).toBe(false);
  });

  it("opens a group's whole list in place, keeping its suggestions first, and folds it back", () => {
    const opened = menu([claude()], { expanded: new Set(["claude"]) });
    expect(rows(opened)).toEqual(["Fable 5.1", "Fable 5", "Opus 5.5", "Opus 5", "Haiku 5.5", "Haiku 5", "Sonnet 4.5"]);
    expect(body(opened)).toMatchObject({ toggle: "less" });
  });

  it("shows the one model a toggle would hide instead of the toggle", () => {
    const built = menu([claude({}, claudeModels.slice(0, 6))]);
    expect(rows(built)).toEqual(["Fable 5.1", "Fable 5", "Opus 5.5", "Opus 5", "Haiku 5.5"]);
    expect(body(built)).toMatchObject({ toggle: null });
  });

  it("keeps older models behind the toggle, even a single one or when nothing else is left to suggest", () => {
    const grok = engine("grok", "grokAgent", "Grok", "subscription", [
      { id: "grok-4.7", label: "Grok 4.7" },
      { id: "grok-4.6", label: "Grok 4.6", older: true },
      { id: "grok-4.5", label: "Grok 4.5", older: true },
    ]);
    const on = (model: string, expanded: string[] = []) => {
      const selection: ModelSelection = { instanceId: "grok", model };
      return menu([grok], { selection, bot: { name: "Pepper", selection }, expanded: new Set(expanded) });
    };
    expect(rows(on("grok-4.7"))).toEqual([]);
    expect(body(on("grok-4.7"))).toMatchObject({ toggle: "more", total: 3 });
    expect(rows(on("grok-4.7", ["grok"]))).toEqual(["Grok 4.6", "Grok 4.5"]);
    expect(body(on("grok-4.7", ["grok"]))).toMatchObject({ toggle: "less" });
    expect(rows(on("grok-4.6"))).toEqual(["Grok 4.7"]);
    expect(body(on("grok-4.6"))).toMatchObject({ toggle: "more" });
    expect(rows(on("grok-4.6", ["grok"]))).toEqual(["Grok 4.7", "Grok 4.5"]);
  });

  it("lists every ready provider at once: the current one first, then sign-ins, API keys and local engines", () => {
    const built = menu([codex, openaiKey, pi, claude(), claudeKey]);
    expect(built.groups.map((group) => group.label)).toEqual(["Claude", "OpenAI", "OpenAI · API key", "Claude · API key", "pi"]);
    expect(rows(built, 1)).toEqual(["GPT-5.6", "GPT-5.6 mini", "GPT-5.5"]);
    expect(rows(built, 3)).toEqual(["Sonnet 5", "Fable 5.1"]);
  });

  it("offers three suggestions in a provider that does not hold the current model", () => {
    const built = menu([claude(), engine("other", "codex", "Codex", "subscription", claudeModels.slice(0, 5))]);
    expect(rows(built, 1)).toHaveLength(3);
    expect(body(built, 1)).toMatchObject({ toggle: "more", total: 5 });
  });

  it("leaves out a provider whose only model is the current one", () => {
    expect(menu([cursor], { selection: { instanceId: "cursor", model: "auto" } }).groups).toEqual([]);
  });

  it("names each signed-in account of one family, and keeps a signed-out sibling one click from signing in", () => {
    const work = engine("claude-work", "claudeAgent", "Work", "subscription", claudeModels.slice(0, 2));
    const home = { ...engine("claude-home", "claudeAgent", "Home", "subscription", claudeModels.slice(0, 2)),
      snapshot: { state: "available" as const, authenticated: false } };
    const built = menu([claude(), work, home]);
    expect(built.groups.map((group) => [group.label, group.body.kind])).toEqual([
      ["Claude", "models"], ["Claude · Work", "models"], ["Claude · Home", "signIn"],
    ]);
    expect(built.groups[1]).toMatchObject({ provider: "Claude", account: "Work" });
    expect(built.current!.meta).toBe("Claude");
  });

  it("says why a provider cannot run: set up, sign in, managed, or nothing listed yet", () => {
    const missing = { ...cursor, snapshot: { state: "unavailable" as const, reason: "not found" } };
    const signedOut = { ...codex, snapshot: { state: "available" as const, authenticated: false } };
    const managed = { ...openaiKey, policy: { organizationName: "Acme", reason: "Company models only." } };
    const plan = engine("chatgpt", "codex", "ChatGPT plan", "subscription", [], { snapshot: { state: "available", authenticated: true, chatgptPlan: true } });
    const built = menu([claude(), missing, signedOut, managed, plan]);
    expect(Object.fromEntries(built.groups.map((group) => [group.instance.instanceId, group.body]))).toMatchObject({
      cursor: { kind: "setUp" }, codex: { kind: "signIn" }, openai: { kind: "policy", organization: "Acme" }, chatgpt: { kind: "empty", loading: false },
    });
  });

  it("says a provider is loading its models while it lists them, and offers to check again once it lists none", () => {
    const unlisted = claude({}, []);
    const loading = menu([unlisted], { refreshing: "claude" });
    expect(loading.current).toMatchObject({ label: "sonnet-5", pending: true });
    expect(body(loading)).toEqual({ kind: "empty", loading: true });
    expect(body(menu([unlisted]))).toEqual({ kind: "empty", loading: false });
    expect(menu([unlisted]).current).toMatchObject({ pending: false });
  });

  it("keeps a signed-out engine's local models with a way to sign in for its own", () => {
    const signedOut = claude({ snapshot: { state: "available", authenticated: false } }, [...claudeModels, { id: "ollama::qwen3", label: "qwen3 (Ollama)", custom: true }]);
    const built = menu([signedOut], { selection: { instanceId: "claude", model: "ollama::qwen3" } });
    expect(built.current).toMatchObject({ label: "qwen3 (Ollama)", warning: false });
    expect(body(built)).toMatchObject({ kind: "models", rows: [], signInForOwn: true });
    const onOfficial = menu([signedOut]);
    expect(onOfficial.current).toMatchObject({ meta: "Sign-in required", warning: true });
    expect(rows(onOfficial)).toEqual(["qwen3 (Ollama)"]);
  });

  it("marks local models apart only where a provider mixes them with its own", () => {
    const withLocal = claude({}, [...claudeModels.slice(0, 2), { id: "ollama::qwen3", label: "qwen3 (Ollama)", custom: true }]);
    expect(body(menu([withLocal]))).toMatchObject({ localFrom: 1 });
    expect(body(menu([claude(), pi]), 1)).toMatchObject({ localFrom: null });
    expect(rows(menu([claude(), pi]), 1)).toEqual(["Gemma 4", "Llama 4"]);
  });

  it("says it is looking for local models while a provider with none yet is probed", () => {
    expect(body(menu([claude()], { probing: new Set(["claude"]) }))).toMatchObject({ probing: true });
    const withLocal = claude({}, [...claudeModels, { id: "ollama::qwen3", label: "qwen3 (Ollama)", custom: true }]);
    expect(body(menu([withLocal], { probing: new Set(["claude"]) }))).toMatchObject({ probing: false });
  });

  it("tells same-named models apart by their route", () => {
    const routes = engine("pi", "piAgent", "pi", "custom", [
      { id: "anthropic/sonnet", label: "Claude Sonnet 4.5", custom: true, provider: "anthropic" },
      { id: "bedrock/sonnet", label: "Claude Sonnet 4.5", custom: true, provider: "amazon-bedrock" },
      { id: "openai/gpt", label: "GPT-5.6", custom: true, provider: "openai" },
    ]);
    const piRows = (menu([claude(), routes]).groups[1]!.body as Extract<Menu["groups"][number]["body"], { kind: "models" }>).rows;
    expect(piRows.map((row) => [row.label, row.route])).toEqual([
      ["Claude Sonnet 4.5", "anthropic"], ["Claude Sonnet 4.5", "amazon-bedrock"], ["GPT-5.6", undefined],
    ]);
  });

  it("offers the bot's model to a thread on its own once, in the follow row, not again in its provider", () => {
    const own = menu([claude(), codex], { bot: { name: "Pepper", selection: { instanceId: "codex", model: "gpt-5.6" }, follows: false } });
    expect(own.follow).toBe(true);
    expect(rows(own, 1)).toEqual(["GPT-5.6 mini", "GPT-5.5"]);
    const onlyModel = menu([claude(), cursor], { bot: { name: "Pepper", selection: { instanceId: "cursor", model: "auto" }, follows: false } });
    expect(onlyModel.groups.map((group) => group.label)).toEqual(["Claude"]);
    expect(rows(menu([claude(), codex], { bot: { name: "Pepper", selection: { instanceId: "codex", model: "gpt-5.6" } } }), 1))
      .toEqual(["GPT-5.6", "GPT-5.6 mini", "GPT-5.5"]);
    const router = engine("router", "openai-compat", "OpenRouter", "api", [1, 2, 3, 4].map((index) => ({ id: `r-${index}`, label: `Router ${index}` })));
    const searched = menu([claude(), codex, router], { query: "gpt-5.6", bot: { name: "Pepper", selection: { instanceId: "codex", model: "gpt-5.6" }, follows: false } });
    expect(searched.follow).toBe(false);
    expect(rows(searched)).toEqual(["GPT-5.6", "GPT-5.6 mini"]);
  });

  it("names a model the catalog calls by one bare word with its provider, wherever no heading is beside it", () => {
    const auto = menu([claude(), cursor], { selection: { instanceId: "cursor", model: "auto" } });
    expect(auto.current).toMatchObject({ label: "Cursor Auto", title: "Cursor · Auto" });
    expect(modelName(cursor, "auto")).toBe("Cursor Auto");
    expect(modelName(claude(), "sonnet-5")).toBe("Claude Sonnet 5");
    expect(modelName(codex, "gpt-5.6")).toBe("GPT-5.6");
    expect(modelName(pi, "llama")).toBe("Llama 4");
    expect(modelName(undefined, "gone-model")).toBe("gone-model");
    expect(modelName(cursor, "gone-model")).toBe("gone-model");
  });

  it("lists each Antigravity model once, and names the picked thinking level beside the current model (#4160)", () => {
    const variants = [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }];
    const gemini = engine("antigravity", "antigravityAgent", "Google Gemini", "subscription", [
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", variants },
      { id: "gemini-4-neon", label: "Gemini 4 Neon", variants },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
    ], { capabilities: { modelVariants: true } });
    const picked = menu([gemini], { selection: { instanceId: "antigravity", model: "gemini-3.8-flash", variant: "medium" } });
    expect(picked.current).toMatchObject({ label: "Gemini 3.8 Flash · Medium" });
    expect(picked.current?.title).toBe("Google Gemini · Gemini 3.8 Flash · Medium");
    expect(rows(picked)).toEqual(["Gemini 4 Neon", "Orchestrator (Carbon)"]);
    expect(menu([gemini], { selection: { instanceId: "antigravity", model: "gemini-4-neon" } }).groups[0]!.body)
      .toMatchObject({ kind: "models", total: 3 });
    const pickedLow = menu([gemini], { selection: { instanceId: "antigravity", model: "gemini-3.8-flash", variant: "low" } });
    expect(pickedLow.current).toMatchObject({ label: "Gemini 3.8 Flash · Low" });
    expect(modelName(gemini, "gemini-3.8-flash")).toBe("Gemini 3.8 Flash");
    expect(modelName(gemini, "gemini-3.8-flash", "gone")).toBe("Gemini 3.8 Flash");
    expect(modelName({ ...gemini, driverKind: "opencodeGo" }, "gemini-3.8-flash", "medium")).toBe("Gemini 3.8 Flash");
    expect(modelName(gemini, "gemini-3.8-flash", "low")).toBe("Gemini 3.8 Flash · Low");
  });

  it("is busy while the menu reads its providers or one provider's models", () => {
    expect(menu([claude()]).busy).toBe(false);
    expect(menu([claude()], { loading: true }).busy).toBe(true);
    expect(menu([claude()], { refreshing: "claude" }).busy).toBe(true);
  });

  it("says on the current model when the thread follows its bot, and offers no follow row then", () => {
    const built = menu([claude()], { bot: { name: "Pepper", selection: sonnet, follows: true } });
    expect(built.current!.meta).toBe("Pepper's model");
    expect(built.follow).toBe(false);
    expect(menu([claude()]).follow).toBe(false);
  });

  it("shows a model whose engine has not loaded as waiting, then as unavailable", () => {
    expect(menu([], { loading: true }).current).toMatchObject({ label: "sonnet-5", pending: true });
    expect(menu([], { loading: true }).empty).toBe("loading");
    expect(menu([]).current).toMatchObject({ meta: "Unavailable", warning: true, pending: false });
    expect(menu([]).empty).toBe("none");
  });

  it("counts only models a person can pick toward the search box", () => {
    const missing = engine("cursor", "cursorAgent", "Cursor", "subscription", claudeModels.slice(0, 6), { snapshot: { state: "unavailable", reason: "not found" } });
    const managed = { ...engine("router", "openai-compat", "Router", "api", claudeModels), policy: { organizationName: "Acme", reason: "No." } };
    expect(menu([claude(), missing, managed]).search).toBe(false);
  });

  it("searches only past twelve models, across every provider, with the current model checked in place", () => {
    expect(menu([claude(), codex]).search).toBe(false);
    const many = engine("router", "openai-compat", "OpenRouter", "api",
      Array.from({ length: SIMPLE_SEARCH_AFTER }, (_, index) => ({ id: `model-${index}`, label: `Router ${index}` })));
    expect(menu([claude(), many], { query: "sonnet" }).search).toBe(true);
    const found = menu([claude(), codex, many], { query: "sonnet 5" });
    expect(found.current).toBeNull();
    expect(found.groups.map((group) => group.label)).toEqual(["Claude"]);
    expect((found.groups[0]!.body as Extract<Menu["groups"][number]["body"], { kind: "models" }>).rows.map((row) => [row.label, row.current]))
      .toEqual([["Sonnet 5", true]]);
    expect(found.results).toBe(1);
    expect(menu([claude(), codex, many], { query: "zzz" })).toMatchObject({ groups: [], results: 0 });
  });
});

describe("the paged menu's AI page and Model page", () => {
  it("lists every AI in a steady order with the model switching to it selects: its default, else its first it may pick", () => {
    const blockedDefault = engine("router", "openai-compat", "OpenRouter", "api", [{ id: "r-1", label: "Router 1", orgBlocked: true }, { id: "r-2", label: "Router 2" }]);
    const built = menu([codex, pi, blockedDefault, claude()]);
    expect(built.ais.map((ai) => [ai.label, ai.current, ai.pick, ai.meta])).toEqual([
      ["OpenAI", false, "gpt-5.6", undefined], ["Claude", true, "sonnet-5", undefined], ["OpenRouter · API key", false, "r-2", undefined], ["pi", false, "gemma", undefined],
    ]);
  });

  it("says why an AI cannot be switched to as it is, and offers no model for it", () => {
    const missing = { ...cursor, snapshot: { state: "unavailable" as const, reason: "not found" } };
    const signedOut = { ...codex, snapshot: { state: "available" as const, authenticated: false } };
    const managed = { ...openaiKey, policy: { organizationName: "Acme", reason: "Company models only." } };
    const plan = engine("chatgpt", "codex", "ChatGPT plan", "subscription", [], { snapshot: { state: "available", authenticated: true, chatgptPlan: true } });
    const built = menu([claude(), missing, signedOut, managed, plan]);
    expect(Object.fromEntries(built.ais.map((ai) => [ai.instance.instanceId, [ai.meta, ai.pick]]))).toEqual({
      claude: [undefined, "sonnet-5"], cursor: ["Setup required", undefined], codex: ["Sign-in required", undefined],
      openai: ["Managed by Acme", undefined], chatgpt: ["No models to show here yet.", undefined],
    });
  });

  it("searches once the selected AI alone has more than eight models, whatever the others hold", () => {
    const nine = [...claudeModels, { id: "opus-4", label: "Claude Opus 4" }];
    const big = engine("router", "openai-compat", "OpenRouter", "api", Array.from({ length: 20 }, (_, index) => ({ id: `model-${index}`, label: `Router ${index}` })));
    expect(menu([claude(), big], { paged: true }).search).toBe(false);
    expect(menu([claude(), big]).search).toBe(true);
    expect(menu([claude({}, nine)], { paged: true }).search).toBe(true);
    expect(menu([claude({}, nine)]).search).toBe(false);
    expect(menu([claude({}, nine)], { paged: true, query: "opus" }).results).toBe(3);
  });

  it("names a model beside its AI's logo without the provider's word", () => {
    expect(nameBesideMark(claude(), "Claude Sonnet 5")).toBe("Sonnet 5");
    expect(nameBesideMark(codex, "GPT-5.6")).toBe("GPT-5.6");
    expect(nameBesideMark(undefined, "Claude Sonnet 5")).toBe("Claude Sonnet 5");
  });
});

describe("a model that needs a newer CLI", () => {
  const gated = claudeModels.map((option) => option.id === "opus-5-5" ? { ...option, needsCliUpdate: "2.1.321" } : option);
  const pick = (model: string) => ({ instanceId: "claude", model });
  const menuOn = (model: string) => simpleModelMenu({
    instances: [claude({}, gated)], listed: [claude({}, gated)], selection: pick(model),
    bot: { name: "Scout", selection: pick(model) }, query: "", expanded: new Set(["claude"]), probing: new Set(), loading: false,
  });

  it("stays listed but cannot be picked", () => {
    const body = menuOn("sonnet-5").groups[0]!.body;
    if (body.kind !== "models") throw new Error("expected the models");
    expect(body.rows.filter((row) => row.blocked).map((row) => row.option.id)).toEqual(["opus-5-5"]);
  });

  it("offers the update on the current row instead of failing the turn", () => {
    expect(menuOn("opus-5-5").current).toMatchObject({ warning: true, blocked: true, meta: "Update Claude" });
  });
});

describe("a model the organization turned off", () => {
  const blockedModels = claudeModels.map((option) => option.id === "opus-5-5" ? { ...option, orgBlocked: true as const } : option);
  const pick = (model: string) => ({ instanceId: "claude", model });
  const menuOn = (model: string) => simpleModelMenu({
    instances: [claude({}, blockedModels)], listed: [claude({}, blockedModels)], selection: pick(model),
    bot: { name: "Scout", selection: pick(model) }, query: "", expanded: new Set(["claude"]), probing: new Set(), loading: false,
  });

  it("stays listed, marked, among the others", () => {
    const body = menuOn("sonnet-5").groups[0]!.body;
    if (body.kind !== "models") throw new Error("expected the models");
    expect(body.rows.filter((row) => row.blocked).map((row) => row.option.id)).toEqual(["opus-5-5"]);
    expect(body.rows.length).toBeGreaterThan(1);
  });

  it("says so on the current row, with nothing to set up", () => {
    expect(menuOn("opus-5-5").current).toMatchObject({ warning: true, blocked: true, meta: "Turned off by your organization" });
    expect(menuOn("sonnet-5").current?.blocked).toBeUndefined();
  });
});

describe("custom ACP engine with a discovered catalog", () => {
  // A customAcp engine (e.g. Devin) ships a discovered catalog whose options are NOT marked
  // `custom`; the menu must list them instead of collapsing to hand-added models only.
  const devin = engine("devin", "customAcp", "Devin", "custom", [
    { id: "agent-default", label: "Agent default", custom: true },
    { id: "swe-2-high", label: "SWE-2", variants: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }, { id: "max", label: "Max" }] },
    { id: "deepseek-v4-1-flash-high", label: "DeepSeek V4.1 Flash" },
  ]);
  const devinSelection: ModelSelection = { instanceId: "devin", model: "swe-2-high", variant: "high" };

  it("shows the selected catalog model as current and lists the other models", () => {
    const built = menu([devin], { selection: devinSelection, bot: { name: "Pepper", selection: devinSelection } });
    expect(built.current?.label).toBe("SWE-2");
    expect(rows(built)).toEqual(["DeepSeek V4.1 Flash", "Agent default"]);
  });
});

describe("signed-out custom sign-in engine (Prime Agent)", () => {
  const prime = (authenticated: boolean) => engine("prime", "primeAgent", "Prime Agent", "custom", [
    { id: "agent-default", label: "Prime Agent default", custom: true },
  ], {
    snapshot: { state: "available", version: "0.10.10", authenticated },
    modelsUnconfirmed: true,
    models: { default: "agent-default", options: [{ id: "agent-default", label: "Prime Agent default", custom: true }] },
  });

  it("blocks picking when signed out and marks AI and current row as needing sign-in", () => {
    const signedOut = prime(false);
    const built = menu([claude(), signedOut]);
    const primeAi = built.ais.find((ai) => ai.instance.instanceId === "prime");
    expect(primeAi?.pick).toBeUndefined();
    expect(primeAi?.meta).toBe("Sign-in required");
    expect(built.groups.find((group) => group.instance.instanceId === "prime")?.body).toEqual({ kind: "signIn" });
    const selected: ModelSelection = { instanceId: "prime", model: "agent-default" };
    const asCurrent = menu([signedOut], { selection: selected, bot: { name: "Pepper", selection: selected } });
    expect(asCurrent.current).toMatchObject({ warning: true, meta: "Sign-in required" });
  });

  it("offers setup without a pick until Prime confirms sign-in", () => {
    const selection = { instanceId: "prime", model: "agent-default" };
    for (const snapshot of [{ state: "available" }, { state: "available", unverified: true },
      { state: "available", unverified: true, authenticated: true }] as const) {
      const built = menu([{ ...prime(true), snapshot }], { selection, bot: { name: "Pepper", selection } });
      expect(built.ais[0]?.pick).toBeUndefined();
      expect(built.ais[0]?.meta).toBe("Setup required");
      expect(built.current).toMatchObject({ warning: true, meta: "Setup required" });
      expect(built.groups[0]?.body).toEqual({ kind: "setUp" });
    }
  });

  it("allows picking once signed in", () => {
    const built = menu([claude(), prime(true)]);
    const primeAi = built.ais.find((ai) => ai.instance.instanceId === "prime");
    expect(primeAi?.pick).toBe("agent-default");
    expect(primeAi?.meta).toBeUndefined();
    const primeBody = built.groups.find((group) => group.instance.instanceId === "prime")?.body;
    expect(primeBody?.kind).toBe("models");
    expect(primeBody?.kind === "models" ? primeBody.rows.map((row) => row.option.id) : []).toEqual(["agent-default"]);
  });
});

describe("hidden models", () => {
  afterEach(() => {
    forgetHiddenModelsForTest();
  });

  it("leaves hidden models out of suggestions and search, and lists them separately to bring back", () => {
    const hidden = new Set([hiddenModelKey("claude", "haiku-5"), hiddenModelKey("claude", "opus-5-5")]);
    const built = menu([claude()], { hidden });
    expect(rows(built)).not.toContain("Haiku 5");
    expect(rows(built)).not.toContain("Opus 5.5");
    expect(built.hidden.map((entry) => entry.row.label)).toEqual(expect.arrayContaining(["Haiku 5", "Opus 5.5"]));
    const found = menu([claude()], { hidden, query: "haiku" });
    expect(found.groups.flatMap((group) => group.body.kind === "models" ? group.body.rows.map((row) => row.label) : [])).not.toContain("Haiku 5");
    expect(found.hidden.map((entry) => entry.row.label)).toContain("Haiku 5");
  });

  it("filters the hidden rows by the search query", () => {
    const hidden = new Set([hiddenModelKey("claude", "haiku-5"), hiddenModelKey("claude", "opus-5-5")]);
    const padded = claude({}, [...claudeModels, ...Array.from({ length: 8 }, (_, index) => ({ id: `extra-${index}`, label: `Extra ${index}` }))]);
    const found = menu([padded], { hidden, query: "haiku" });
    expect(found.hidden.map((entry) => entry.row.label)).toEqual(["Haiku 5"]);
    expect(menu([padded], { hidden, query: "sonnet" }).hidden).toEqual([]);
  });

  it("keeps a hidden blocked model in the restore list, still blocked", () => {
    const blocked = claude({}, [{ id: "blocked-1", label: "Blocked 1", orgBlocked: true }, ...claudeModels]);
    const built = menu([blocked], { hidden: new Set([hiddenModelKey("claude", "blocked-1")]) });
    const entry = built.hidden.find((candidate) => candidate.row.label === "Blocked 1");
    expect(entry?.row.blocked).toBe(true);
  });

  it("keeps the selected model visible even when it is hidden, without listing it as hidden", () => {
    const built = menu([claude()], { hidden: new Set([hiddenModelKey("claude", "sonnet-5")]) });
    expect(built.hidden.map((entry) => entry.row.label)).not.toContain("Sonnet 5");
    expect(built.current?.label).toContain("Sonnet 5");
  });
});

describe("custom Claude endpoint", () => {
  // The driver marks every endpoint catalog option `custom`; the picker keeps exactly those.
  const endpoint = claude({ access: "custom" }, [
    { id: "deepseek-chat", label: "deepseek-chat", custom: true },
    { id: "deepseek-reasoner", label: "deepseek-reasoner", custom: true },
  ]);

  it("lists the endpoint's own models and none of Claude's", () => {
    expect(rows(menu([endpoint]), 0)).toEqual(["deepseek-chat", "deepseek-reasoner"]);
  });
});
