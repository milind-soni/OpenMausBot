import type { ModelVariantOption } from "../../contracts.ts";
import type { AcpModelCatalog } from "./model-catalog.ts";

/** A targeted variant read distinguishes a confirmed empty ladder from a model switch that never confirmed. */
export type AcpModelVariantRead =
  | { state: "confirmed"; variants: ModelVariantOption[] }
  | { state: "unconfirmed" }
  | null;

export type AcpModelVariantResolver<Config> = (
  environment: Record<string, string | undefined>,
  config: Config,
  instanceId: string,
  model: string,
  allowEnv?: readonly string[],
) => Promise<AcpModelVariantRead>;

/** Serializes targeted reads of one instance and invalidates their writes when that instance is disposed. */
export function createTargetedModelVariantDiscovery<Config>(input: {
  resolve?: AcpModelVariantResolver<Config>;
  environment(): Record<string, string | undefined>;
  allowEnv?: (env: Record<string, string | undefined>) => readonly string[] | undefined;
  config: Config;
  instanceId: string;
  catalog: Pick<AcpModelCatalog, "mergeVariants">;
  agentDefault?: string;
}): { discover: ((model: string) => Promise<boolean>) | undefined; dispose(): void } {
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;
  const discover = input.resolve === undefined ? undefined : (model: string): Promise<boolean> => {
    if (disposed || input.agentDefault === model) return Promise.resolve(false);
    const run = queue.then(async () => {
      if (disposed) return false;
      try {
        const env = input.environment();
        const allowEnv = input.allowEnv?.(env);
        const read = await (allowEnv === undefined
          ? input.resolve!(env, input.config, input.instanceId, model)
          : input.resolve!(env, input.config, input.instanceId, model, allowEnv));
        return disposed || !read || read.state !== "confirmed" ? false : input.catalog.mergeVariants(model, read.variants);
      } catch {
        return false;
      }
    });
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  return { discover, dispose: () => { disposed = true; } };
}
