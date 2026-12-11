import { assertMaintenanceOpen, maintenanceStatus } from "./discovery-maintenance.ts";
import { createHash } from "node:crypto";
import { CAPTURE_ENV, markCaptureTurn } from "./discovery-capture.ts";
/** A configured Phase2 instance is closed to every turn except one expiring pilot.
 * Parent-only policy: never passed into provider or MCP child environments.
 */
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";

export const PILOT_ENV = "OMB_DISCOVERY_PILOT_TARGET";
const FLAGS = ["OMB_DISCOVERY_BOUNDARY", "OMB_DISCOVERY_ARGUMENTS_JSON"] as const;
const refused = () => new Error("Discovery pilot admission refused; no provider turn started");
function normalized(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const copy = { ...env };
  try {
    const policy = JSON.parse(copy[PILOT_ENV] ?? "null");
    if (policy?.mode === "capture") {
      if (Object.keys(policy).sort().join(",") !== "botId,expiresAt,mode,threadId" || copy[CAPTURE_ENV] !== undefined) throw refused();
      const { mode: _mode, ...target } = policy;
      copy[CAPTURE_ENV] = JSON.stringify(target); delete copy[PILOT_ENV];
    }
  } catch { if (copy[PILOT_ENV]?.includes('"capture"')) throw refused(); }
  return copy;
}

export function pilotChildEnvironment(env: Record<string, string>): Record<string, string> {
  const child = { ...env }; delete child[PILOT_ENV]; delete child[CAPTURE_ENV]; return child;
}
export function discoveryPilotAdmission(driver: string, env: Record<string, string | undefined>,
  turn: Pick<SendTurnInput, "botId" | "threadId">, now = Date.now()): void {
  if (driver !== "antigravityAgent") return;
  env = normalized(env);
  const active = FLAGS.some(flag => env[flag] === "1");
  if (env[CAPTURE_ENV] !== undefined) {
    if (active || env[PILOT_ENV] !== undefined) throw refused();
    validateTarget(env[CAPTURE_ENV], turn, now); return;
  }
  if (!active && env[PILOT_ENV] === undefined) return;
  if (!FLAGS.every(flag => env[flag] === "1") || env.OMB_ANTIGRAVITY_TOOL_DISCOVERY !== "1") throw refused();
  validateTarget(env[PILOT_ENV], turn, now);
}
function validateTarget(raw: string | undefined, turn: Pick<SendTurnInput, "botId" | "threadId">, now: number): void {
  let target: unknown; try { target = JSON.parse(raw ?? ""); } catch { throw refused(); }
  if (!target || typeof target !== "object" || Array.isArray(target)) throw refused();
  const t = target as Record<string, unknown>;
  if (Object.keys(t).sort().join(",") !== "botId,expiresAt,threadId"
    || typeof t.botId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.botId)
    || typeof t.threadId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.threadId)
    || typeof t.expiresAt !== "number" || !Number.isSafeInteger(t.expiresAt)
    || t.expiresAt <= now || t.expiresAt - now > 3_600_000
    || turn.botId !== t.botId || turn.threadId !== t.threadId) throw refused();
}
export function withDiscoveryPilot<I extends Pick<ProviderInstance, "adapter" | "driverKind">>(instance: I,
  environment: Record<string, string | undefined>): I {
  // Copy at construction: caller mutation cannot change a running instance's admission.
  const env = normalized(environment), adapter = instance.adapter;
  const starts = { count: 0 }; loadedStarts.set(instance, starts);
  loadedPolicies.set(instance, env);
  const check = (turn: SendTurnInput) => discoveryPilotAdmission(instance.driverKind, env, turn);
  (instance as { adapter: ProviderInstance["adapter"] }).adapter = {
    ...adapter,
    sendTurn: async input => {
      assertMaintenanceOpen(); check(input);
      if (instance.driverKind === "antigravityAgent" && env[CAPTURE_ENV] !== undefined) {
        if (input.resumeCursor != null || adapter.hasSession(input.threadId)) throw refused();
        markCaptureTurn(input, (JSON.parse(env[CAPTURE_ENV]!) as { expiresAt: number }).expiresAt);
      }
      starts.count++;
      try { return await adapter.sendTurn(input); } finally { starts.count--; }
    },
    ...(adapter.prestart ? { prestart: { ...adapter.prestart,
      start: async (input, waitMs) => { assertMaintenanceOpen(); check(input); if (env[CAPTURE_ENV] !== undefined) throw refused(); starts.count++; try { return await adapter.prestart!.start(input, waitMs); } finally { starts.count--; } },
    } } : {}),
  };
  return instance;
}

const loadedPolicies = new WeakMap<object, Record<string, string | undefined>>();
export function discoveryPilotStatus(instance: Pick<ProviderInstance, "driverKind">) {
  if (instance.driverKind !== "antigravityAgent") return undefined;
  const env = loadedPolicies.get(instance) ?? {};
  const target = (key: string) => { try { const t = JSON.parse(env[key] ?? "null"); return t && typeof t.botId === "string" && typeof t.threadId === "string" && Number.isSafeInteger(t.expiresAt)
    ? { hash: createHash("sha256").update(JSON.stringify([t.botId, t.threadId, t.expiresAt])).digest("hex"), expiresAt: t.expiresAt } : null; } catch { return null; } };
  const pilot = target(PILOT_ENV), capture = target(CAPTURE_ENV);
  return { schemaVersion: 1, capability: "discovery-pilot-v1", active: env.OMB_DISCOVERY_BOUNDARY === "1" || env.OMB_DISCOVERY_ARGUMENTS_JSON === "1",
    targetHash: pilot?.hash ?? null, expiresAt: pilot?.expiresAt ?? null,
    flags: { boundary: env.OMB_DISCOVERY_BOUNDARY === "1", argumentsJson: env.OMB_DISCOVERY_ARGUMENTS_JSON === "1" },
    capture: { enabled: env[CAPTURE_ENV] !== undefined, targetHash: capture?.hash ?? null } };
}

const loadedStarts = new WeakMap<object, { count: number }>();
export function discoveryMaintenanceStatus(instance: object) { return { ...maintenanceStatus(), starting: loadedStarts.get(instance)?.count ?? 0 }; }
