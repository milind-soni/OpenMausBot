/** Driver evidence for this generation only. Symbols stay off the wire and out of persisted events. */
export const partialProviderFailure = Symbol("partialProviderFailure");
export type PartialProviderFailure = number | "timeout";
