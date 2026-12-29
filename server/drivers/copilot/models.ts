// The models a Copilot account offers, plus the person's own from Copilot's `providers.json` or its COPILOT_PROVIDER_*
// variables, as the choices OpenMausBot's picker shows and what each one sends.
import type { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";
import { asBridgeError, within, type BridgeError, type CopilotFailure } from "./sdk.ts";

export const AUTO = "auto";
/** The larger window of a model that charges more for it is a choice of its own. */
const LONG_CONTEXT = "-long-context";

type ModelList = Awaited<ReturnType<CopilotClient["rpc"]["models"]["list"]>>;
type Model = ModelList["models"][number];
type AutoTier = NonNullable<ModelList["auto"]>["tiers"][number];
export type OwnModels = Awaited<ReturnType<CopilotClient["rpc"]["providers"]["config"]["read"]>>;
type AddedProviders = NonNullable<Parameters<CopilotSession["rpc"]["provider"]["add"]>[0]["providers"]>;

export interface ModelLevel { id: string; label: string }

export interface ModelChoice {
  /** What OpenMausBot saves for a bot. */
  id: string;
  label: string;
  modelId: string;
  /** Always sent: left out, Copilot takes the larger window even where it costs more. */
  contextTier: "default" | "long_context";
  /** Auto's own levels, or the reasoning efforts of the model. */
  levels: ModelLevel[];
  defaultLevel?: string;
  contextWindow?: number;
  images: boolean;
  /** From the person's own provider: works without a GitHub sign-in. */
  own?: true;
}

const EFFORT_LABELS: Record<string, string> = {
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max",
};
const PRICES = ["inputPrice", "outputPrice", "cacheReadPrice", "cacheWritePrice", "cacheWrite1hPrice"] as const;

const formatTokens = (tokens: number) => tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toFixed(1))}M` : `${Math.round(tokens / 1_000)}K`;

/** Copilot lists Fusion's higher levels as models too, but runs them as levels of Auto. */
const isFusionLevel = (id: string) => id.startsWith("hydrafusion");

function windows(model: Model): { standard?: number; long?: number; longIsFree: boolean } {
  const prices = model.billing?.tokenPrices;
  const standard = prices?.maxPromptTokens, long = prices?.longContext?.maxPromptTokens;
  if (standard === undefined || long === undefined || long <= standard) return { standard: model.capabilities.limits?.max_prompt_tokens, longIsFree: false };
  return { standard, long, longIsFree: PRICES.every((price) => (prices?.longContext?.[price] ?? prices?.[price]) === prices?.[price]) };
}

/** "Claude Haiku 4.5 · 0.33x": what one prompt costs in premium requests, on plans that count them. */
function modelLabel(model: Model): string {
  const multiplier = model.billing?.multiplier;
  return multiplier === undefined || model.id === AUTO ? model.name : `${model.name} · ${multiplier}x`;
}

function autoChoice(tiers: AutoTier[], defaultTier: string | undefined): Pick<ModelChoice, "label" | "levels" | "defaultLevel"> {
  const shown = tiers.filter((tier) => tier.status?.pickerVisible !== false && (tier.type === "auto" || tier.type === "fusion"));
  // Copilot still calls the model Auto where it runs as Fusion, and leaves the renaming to its clients.
  const fusion = shown.some((tier) => tier.type === "fusion");
  const usable = shown.filter((tier) => tier.status?.enabled === true);
  const levels = usable.length < (fusion ? 1 : 2) ? [] : usable.map((tier) => ({ id: tier.id, label: tier.displayName.trim() || tier.id }));
  const preferred = levels.find((level) => level.id === defaultTier) ?? levels[0];
  return { label: fusion ? "Copilot Fusion" : "Auto", levels, ...(preferred ? { defaultLevel: preferred.id } : {}) };
}

/** Auto is listed only for an account that has it. */
export function accountChoices(list: ModelList): ModelChoice[] {
  return list.models.flatMap((model): ModelChoice[] => {
    if (model.policy?.state === "disabled" || isFusionLevel(model.id)) return [];
    const { standard, long, longIsFree } = windows(model);
    const base = {
      modelId: model.id,
      levels: (model.supportedReasoningEfforts ?? []).map((id) => ({ id, label: EFFORT_LABELS[id] ?? id })),
      ...(model.defaultReasoningEffort ? { defaultLevel: model.defaultReasoningEffort } : {}),
      images: model.capabilities.supports?.vision !== false,
    };
    if (model.id === AUTO) return [{ ...base, id: AUTO, contextTier: "default", ...autoChoice(list.auto?.tiers ?? [], list.auto?.defaultTier) }];
    const label = modelLabel(model);
    const window = longIsFree ? long : standard;
    const usual: ModelChoice = { ...base, id: model.id, label, contextTier: longIsFree ? "long_context" : "default", ...(window ? { contextWindow: window } : {}) };
    return long === undefined || longIsFree
      ? [usual]
      : [usual, { ...base, id: `${model.id}${LONG_CONTEXT}`, label: `${label} (${formatTokens(long)} context, costs more)`, contextTier: "long_context", contextWindow: long }];
  });
}

const ownModelId = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

export function ownChoices(own: OwnModels): ModelChoice[] {
  return own.models.map((model) => {
    const contextWindow = model.maxPromptTokens ?? model.capabilities?.limits?.max_prompt_tokens;
    return {
      id: ownModelId(model), modelId: ownModelId(model), label: model.name?.trim() || ownModelId(model),
      contextTier: "default", levels: [], images: model.capabilities?.supports?.vision !== false, own: true,
      ...(contextWindow ? { contextWindow } : {}),
    };
  });
}

/** The one provider the CLI reads from its environment; the runtime behind the SDK leaves these to its host. As in the
 * CLI, they stand in for `providers.json` unless COPILOT_PROVIDERS_CONFIG names a file. */
export function environmentModels(env: NodeJS.ProcessEnv): OwnModels | null {
  const read = (name: string) => env[name]?.trim() || undefined;
  const tokens = (name: string) => {
    const value = Number(read(name));
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  };
  const set = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const baseUrl = read("COPILOT_PROVIDER_BASE_URL");
  if (!baseUrl || read("COPILOT_PROVIDERS_CONFIG")) return null;
  const modelId = read("COPILOT_PROVIDER_MODEL_ID");
  const id = read("COPILOT_MODEL") ?? modelId;
  const vision = read("COPILOT_PROVIDER_VISION");
  const apiVersion = read("COPILOT_PROVIDER_AZURE_API_VERSION");
  const headers = Object.fromEntries((read("COPILOT_PROVIDER_HEADERS") ?? "").split(/\r?\n|\\n/u).flatMap((line) => {
    const colon = line.indexOf(":");
    return colon < 1 ? [] : [[line.slice(0, colon).trim(), line.slice(colon + 1).trim()]];
  }));
  const provider = set({
    name: "custom", baseUrl,
    type: read("COPILOT_PROVIDER_TYPE"), wireApi: read("COPILOT_PROVIDER_WIRE_API"), transport: read("COPILOT_PROVIDER_TRANSPORT"),
    apiKey: read("COPILOT_PROVIDER_API_KEY"), apiKeyCommand: read("COPILOT_PROVIDER_API_KEY_COMMAND"), bearerToken: read("COPILOT_PROVIDER_BEARER_TOKEN"),
    azure: apiVersion ? { apiVersion } : undefined, headers: Object.keys(headers).length ? headers : undefined,
  });
  const model = id && set({
    provider: "custom", id, name: id, modelId, wireModel: read("COPILOT_PROVIDER_WIRE_MODEL"),
    maxPromptTokens: tokens("COPILOT_PROVIDER_MAX_PROMPT_TOKENS"), maxOutputTokens: tokens("COPILOT_PROVIDER_MAX_OUTPUT_TOKENS"),
    capabilities: vision ? { supports: { vision: vision.toLowerCase() === "true" } } : undefined,
  });
  return { providers: [{ provider }], models: model ? [model] : [] } as unknown as OwnModels;
}

export async function readOwnModels(client: CopilotClient, env: NodeJS.ProcessEnv): Promise<OwnModels> {
  const own = environmentModels(env);
  if (own) return own;
  try {
    return await client.rpc.providers.config.read();
  } catch {
    // The reason stays out of the log: it can quote the file, which holds API keys.
    process.stderr.write("copilot: the saved model providers could not be read\n");
    return { providers: [], models: [] };
  }
}

/** Adds the provider of one of the person's own models to a session: Copilot takes it no other way, and only once. */
export async function addOwnModel(session: CopilotSession, own: OwnModels, id: string, added: Set<string>): Promise<void> {
  const model = own.models.find((candidate) => ownModelId(candidate) === id);
  if (!model || added.has(id)) return;
  const provider = added.has(model.provider) ? undefined : own.providers.find((entry) => entry.provider.name === model.provider)?.provider;
  await session.rpc.provider.add({ providers: (provider ? [provider] : []) as AddedProviders, models: [model] });
  added.add(id).add(model.provider);
}

/** Everything a chat can run on. */
export interface ModelCatalogue {
  choices: ModelChoice[];
  /** Why the account's models are not among them. What a chat names is then tried as it is. */
  unlisted?: BridgeError;
  /** What a chat runs that names no model. */
  usual: ModelChoice;
  own: OwnModels;
}

const AUTO_LEVELS = ["efficiency", "balance", "intelligence", "hydrafusion", "hydrafusion-max"];

/** A choice from before that no list confirms: Copilot says itself when it lacks the model or its level. */
export function unlistedChoice(id: string): ModelChoice {
  const auto = id === AUTO, long = id.endsWith(LONG_CONTEXT);
  return {
    id, modelId: long ? id.slice(0, -LONG_CONTEXT.length) : id, label: auto ? "Auto" : id, contextTier: long ? "long_context" : "default",
    levels: (auto ? AUTO_LEVELS : Object.keys(EFFORT_LABELS)).map((level) => ({ id: level, label: EFFORT_LABELS[level] ?? level })), images: true,
  };
}

/** A chat waits no longer for the account's list: it runs the model it names. */
const LIST_WAIT_MS = 10_000;

export async function readCatalogue(client: CopilotClient, env: NodeJS.ProcessEnv): Promise<ModelCatalogue> {
  let unlisted: BridgeError | undefined;
  const listing = within(client.rpc.models.list({}), LIST_WAIT_MS, "GitHub Copilot did not list its models in time.");
  const [account, own] = await Promise.all([
    listing.then(accountChoices, (error: unknown) => {
      unlisted = asBridgeError(error);
      return [];
    }),
    readOwnModels(client, env),
  ]);
  const choices = [...account, ...ownChoices(own)];
  // Without an account that has Copilot only the person's own models run; one whose list did not come most likely has Auto.
  const complete = !unlisted || ["signed_out", "account_refused"].includes(unlisted.data?.copilot as CopilotFailure);
  return { choices, ...(unlisted ? { unlisted } : {}), usual: choices.find(({ id }) => id === AUTO) ?? (complete ? choices[0] : undefined) ?? unlistedChoice(AUTO), own };
}

/** What the person's company set for a model, for whatever the person left at its default. */
export interface CompanyModel { model?: string; level?: string; contextTier?: string }

const FUSION_TIERS: Record<string, string> = { standard: "balance", high: "hydrafusion", max: "hydrafusion-max" };

export function companyModel(settings: unknown): CompanyModel {
  const values = settings !== null && typeof settings === "object" ? settings as Record<string, unknown> : {};
  const read = (name: string) => typeof values[name] === "string" && values[name] ? values[name] : undefined;
  const model = read("model"), contextTier = read("contextTier");
  const tier = read("fusionTier") ? FUSION_TIERS[read("fusionTier")!] : read("autoTier");
  const level = model === AUTO ? tier : read("effortLevel");
  return { ...(model ? { model } : {}), ...(level ? { level } : {}), ...(contextTier ? { contextTier } : {}) };
}

/** Runs the session on a choice, at one of its levels or its own default. */
export async function switchModel(session: CopilotSession, choice: ModelChoice, level: string | undefined, company: CompanyModel): Promise<void> {
  const managed = company.model === choice.modelId ? company : {};
  const wanted = level ?? managed.level;
  const auto = choice.modelId === AUTO;
  // Copilot runs the higher Fusion levels only in its experimental mode.
  if (auto && wanted && isFusionLevel(wanted)) await session.rpc.options.update({ experiments: { enableExperimentalMode: true } });
  const { status } = await session.rpc.model.switchTo({
    modelId: choice.modelId,
    contextTier: choice.contextTier === "default" && managed.contextTier === "long_context" ? "long_context" : choice.contextTier,
    // Left out, the previous model's effort would stay.
    reasoningEffort: auto ? null : wanted ?? null,
    ...(auto ? { autoTier: wanted ?? null } : {}),
    // Without a decision, a conversation too large for the new model stays on the old one.
    compactionDecision: "compact",
  });
  if (status !== "applied" && status !== "unchanged") throw new Error("GitHub Copilot did not switch to the chosen model.");
}
