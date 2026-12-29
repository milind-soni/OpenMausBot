import { describe, expect, it } from "vitest";
import { accountChoices, environmentModels, readCatalogue } from "./models.ts";

type ModelList = Parameters<typeof accountChoices>[0];

const model = (id: string, more: Record<string, unknown> = {}) => ({ id, name: id, capabilities: { supports: { vision: true }, limits: { max_prompt_tokens: 128_000 } }, ...more });
const choices = (models: unknown[], auto?: unknown) => accountChoices({ models, auto } as ModelList);

describe("the models of an account", () => {
  it("take the larger context window where it costs the same, and offer it beside the usual one where it costs more", () => {
    const windows = (id: string, longPrice: number) => model(id, { billing: { tokenPrices: { inputPrice: 2, outputPrice: 10, maxPromptTokens: 200_000, longContext: { inputPrice: longPrice, maxPromptTokens: 1_000_000 } } } });
    expect(choices([windows("same", 2), windows("dearer", 4), model("plain")])).toMatchObject([
      { id: "same", contextTier: "long_context", contextWindow: 1_000_000 },
      { id: "dearer", contextTier: "default", contextWindow: 200_000 },
      { id: "dearer-long-context", modelId: "dearer", label: "dearer (1M context, costs more)", contextTier: "long_context", contextWindow: 1_000_000 },
      { id: "plain", contextTier: "default", contextWindow: 128_000 },
    ]);
  });

  it("leave out what the organisation turned off", () => {
    expect(choices([model("on", { policy: { state: "enabled" } }), model("off", { policy: { state: "disabled" } })]).map(({ id }) => id)).toEqual(["on"]);
  });

  it("show Fusion once, with the levels the account may use and the one GitHub starts on", () => {
    const tier = (id: string, type: string, enabled = true, pickerVisible = true) => ({ id, type, displayName: id, status: { enabled, pickerVisible } });
    const tiers = [tier("efficiency", "auto"), tier("balance", "auto"), tier("hydrafusion", "fusion"), tier("hydrafusion-max", "fusion", false), tier("preview", "fusion", true, false)];
    const listed = [model("auto"), model("hydrafusion")];
    expect(choices(listed, { defaultTier: "balance", tiers })).toMatchObject([
      { id: "auto", label: "Copilot Fusion", defaultLevel: "balance", levels: [{ id: "efficiency" }, { id: "balance" }, { id: "hydrafusion" }] },
    ]);
    expect(choices(listed, { defaultTier: "balance", tiers: tiers.slice(1, 2) })).toMatchObject([{ id: "auto", label: "Auto", levels: [] }]);
  });
});

describe("a person's own models", () => {
  const COPILOT_PROVIDER_BASE_URL = "http://127.0.0.1:11434/v1";
  const client = (saved: () => unknown) => ({
    rpc: { models: { list: async () => { throw Object.assign(new Error("Not authenticated. Please authenticate first."), { code: -32603 }); } }, providers: { config: { read: async () => saved() } } },
  }) as unknown as Parameters<typeof readCatalogue>[0];
  const saved = { providers: [{ provider: { name: "local", baseUrl: COPILOT_PROVIDER_BASE_URL } }], models: [{ provider: "local", id: "llama", name: "Llama" }] };

  it("come from Copilot's variables in place of its file, as in the CLI", async () => {
    const env = { COPILOT_PROVIDER_BASE_URL, COPILOT_MODEL: "qwen", COPILOT_PROVIDER_HEADERS: "X-Team: maus\nbroken", COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "32000" };
    expect(environmentModels(env)).toEqual({
      providers: [{ provider: { name: "custom", baseUrl: COPILOT_PROVIDER_BASE_URL, headers: { "X-Team": "maus" } } }],
      models: [{ provider: "custom", id: "qwen", name: "qwen", maxPromptTokens: 32_000 }],
    });
    expect((await readCatalogue(client(() => saved), env)).choices).toMatchObject([{ id: "custom/qwen", own: true }]);
    expect((await readCatalogue(client(() => saved), { ...env, COPILOT_PROVIDERS_CONFIG: "/my/providers.json" })).choices).toMatchObject([{ id: "local/llama", own: true }]);
  });

  it("are the usual choice without an account, and a file that does not read leaves the rest working", async () => {
    expect((await readCatalogue(client(() => saved), {})).usual.id).toBe("local/llama");
    expect(await readCatalogue(client(() => { throw new Error("providers.json: apiKey sk-secret"); }), {})).toMatchObject({ choices: [], usual: { id: "auto" }, unlisted: { data: { copilot: "signed_out" } } });
  });
});
