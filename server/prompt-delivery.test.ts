import { describe, expect, it } from "vitest";

import type { ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import { promptDeliveryFor } from "./prompt-delivery.ts";

const instance = (driverKind: string, acp: boolean) => ({
  driverKind,
  adapter: {
    capabilities: { sessionModelSwitch: "unsupported" as const, ...(acp ? { acp: true as const } : {}) },
  },
}) as unknown as Pick<ProviderInstance, "driverKind" | "adapter">;

const snapshot = (version: string | null | undefined, nativeCli = false): Pick<ProviderSnapshot, "version" | "nativeCli"> => ({
  version: version ?? undefined,
  ...(nativeCli ? { nativeCli: true as const } : {}),
});

describe("prompt delivery priority", () => {
  it("reports system delivery for drivers that send the standing instructions as system instructions", () => {
    expect(promptDeliveryFor(instance("claudeAgent", false), undefined)).toBe("system");
    expect(promptDeliveryFor(instance("codex", false), snapshot("0.50.0"))).toBe("system");
  });

  it("reports OpenCode's system route only on a verified version and falls back otherwise", () => {
    expect(promptDeliveryFor(instance("opencodeGo", true), snapshot("2.3.2"))).toBe("system");
    expect(promptDeliveryFor(instance("opencodeGo", true), snapshot("opencode v2.4.6"))).toBe("system");
    expect(promptDeliveryFor(instance("opencodeGo", true), snapshot("2.3.1"))).toBe("user");
    expect(promptDeliveryFor(instance("opencodeGo", true), snapshot("1.19.4"))).toBe("user");
    expect(promptDeliveryFor(instance("opencodeGo", true), undefined)).toBe("user");
  });

  it("reports Antigravity's system route only for the native CLI that advertises it", () => {
    expect(promptDeliveryFor(instance("antigravityAgent", true), snapshot("1.5.16", true))).toBe("system");
    expect(promptDeliveryFor(instance("antigravityAgent", true), snapshot("1.5.14", true))).toBe("system");
    expect(promptDeliveryFor(instance("antigravityAgent", true), snapshot("1.5.13", true))).toBe("user");
    expect(promptDeliveryFor(instance("antigravityAgent", true), snapshot("1.5.16", false))).toBe("user");
  });

  it("reports user-message priority for other ACP engines with no verified system route", () => {
    expect(promptDeliveryFor(instance("customAcp", true), snapshot("1.0.0"))).toBe("user");
    expect(promptDeliveryFor(instance("grokAgent", true), snapshot("1.0.0"))).toBe("user");
    expect(promptDeliveryFor(instance("grokBuild", true), snapshot("1.0.0"))).toBe("user");
  });
});
