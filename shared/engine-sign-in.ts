// How an engine is connected, as Settings' provider card decides it: the card (src/components/EngineSetup.tsx) and what a
// bot reads in list_models (server/host/engine-hints.ts) ask the same question here, so the two never disagree.

/** The engine signs in only with an API key saved in the app. Claude's API-key instance counts once Claude Code is
 * installed: until then the card offers the install, not the key. A company-managed engine is set up by its company.
 * A "custom" engine whose key is saved in Settings (MiniMax (API)) counts too, so its card stays to change the key. */
export function keyOnlyEngine(instance: {
  access?: string;
  managed?: unknown;
  driverKind: string;
  install?: { settings?: string };
  snapshot: { version?: string | null };
}): boolean {
  const savedKey = instance.access === "api" || (instance.access === "custom" && instance.install?.settings === "connections");
  if (!savedKey || instance.managed) return false;
  return instance.driverKind !== "claudeAgent" || Boolean(instance.snapshot.version);
}

/** Engines whose sign-in is verified by the driver and never inferred from `access: "custom"` or an installed binary. */
export function requiresVerifiedSignIn(instance: { driverKind: string }): boolean {
  return instance.driverKind === "clineAgent" || instance.driverKind === "fxAgent";
}
