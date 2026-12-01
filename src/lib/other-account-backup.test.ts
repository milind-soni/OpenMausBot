import { describe, expect, it } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { otherAccountBackup } from "./other-account-backup";

const account = (instanceId: string, driverKind: string, models: string[], patch: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId, driverKind, displayName: instanceId,
  snapshot: { state: "available", authenticated: true },
  models: { default: models[0] ?? "", options: models.map((id) => ({ id, label: id })) },
  ...patch,
}) as InstanceInfo;

const work = account("claude-work", "claudeAgent", ["claude-opus-5", "claude-sonnet-5"]);
const home = account("claude-home", "claudeAgent", ["claude-opus-5"]);
const codex = account("codex", "codex", ["claude-opus-5"]);
const bot = (fallback?: Bot["fallback"], model = "claude-opus-5"): Pick<Bot, "modelSelection" | "fallback"> =>
  ({ modelSelection: { instanceId: "claude-work", model }, ...(fallback ? { fallback } : {}) });

describe("the one-tap backup on the bot's other account", () => {
  it("offers another account of the same provider with the bot's model", () => {
    expect(otherAccountBackup(bot(), [work, codex, home])).toEqual({ instance: home, model: "claude-opus-5" });
  });

  it("uses the main account's default when the bot follows it", () => {
    expect(otherAccountBackup(bot(undefined, ""), [work, home])?.model).toBe("claude-opus-5");
  });

  it("offers nothing when the other account is already a backup or the list is full", () => {
    expect(otherAccountBackup(bot([{ instanceId: "claude-home", model: "claude-opus-5" }]), [work, home])).toBeUndefined();
    const full = Array.from({ length: 5 }, (_, at) => ({ instanceId: `x${at}`, model: "m" }));
    expect(otherAccountBackup(bot(full), [work, home])).toBeUndefined();
  });

  it("offers nothing from another provider, a signed-out or blocked account, or one without the model", () => {
    expect(otherAccountBackup(bot(), [work, codex])).toBeUndefined();
    expect(otherAccountBackup(bot(), [work, { ...home, snapshot: { state: "available", authenticated: false } }])).toBeUndefined();
    expect(otherAccountBackup(bot(), [work, { ...home, snapshot: { state: "unavailable" } }])).toBeUndefined();
    expect(otherAccountBackup(bot(), [work, { ...home, policy: { organizationName: "Org", reason: "off" } }])).toBeUndefined();
    expect(otherAccountBackup(bot(undefined, "claude-sonnet-5"), [work, home])).toBeUndefined();
    const blocked = { default: "claude-opus-5", options: [{ id: "claude-opus-5", label: "Opus", orgBlocked: true as const }] };
    expect(otherAccountBackup(bot(), [work, { ...home, models: blocked }])).toBeUndefined();
  });
});
