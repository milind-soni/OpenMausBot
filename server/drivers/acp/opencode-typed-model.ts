import { openCodeRunsTypedModel, typedOpenCodeModel } from "../../../shared/opencode-model-id.ts";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Adds each provider's model ids under that provider's `models` in OPENCODE_CONFIG_CONTENT, keeping every entry the
 * person declared. OpenCode 2.x reads `providers`; older releases read `provider`. */
export function declareOpenCodeModels(env: Record<string, string | undefined>, byProvider: Readonly<Record<string, readonly string[]>>): void {
  const declared = Object.entries(byProvider).filter(([, ids]) => ids.length);
  if (!declared.length) return;
  let config: Record<string, unknown> = {};
  if (env.OPENCODE_CONFIG_CONTENT?.trim()) {
    try {
      const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      config = parsed as Record<string, unknown>;
    } catch {
      return;
    }
  }
  const providers = { ...record(config.providers), ...record(config.provider) };
  for (const [providerId, ids] of declared) {
    const provider = record(providers[providerId]);
    providers[providerId] = { ...provider, models: { ...Object.fromEntries(ids.map((id) => [id, {}])), ...record(provider.models) } };
  }
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, providers, provider: providers });
}

/** The OpenCode id of a model typed by hand, declared to OpenCode for this process when OpenCode can run it, and left
 * undeclared otherwise; undefined for any other id. OpenCode (1.19.4, 2.2.5) refuses `session/set_config_option` for a
 * model its catalog lacks ("model not found"), so an undeclared one runs as any model it no longer offers. */
export function declareTypedOpenCodeModel(
  env: Record<string, string | undefined>,
  savedId: string,
  listed: ReadonlyArray<{ id: string }>,
): string | undefined {
  const model = typedOpenCodeModel(savedId);
  if (!model) return undefined;
  if (!openCodeRunsTypedModel(model, listed)) return model;
  const separator = model.indexOf("/");
  declareOpenCodeModels(env, { [model.slice(0, separator)]: [model.slice(separator + 1)] });
  return model;
}
