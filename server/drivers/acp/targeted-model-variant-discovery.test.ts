import { describe, expect, it, vi } from "vitest";

import { createTargetedModelVariantDiscovery, type AcpModelVariantRead } from "./targeted-model-variant-discovery.ts";

describe("createTargetedModelVariantDiscovery", () => {
  const fixture = (read: AcpModelVariantRead | Promise<AcpModelVariantRead>) => {
    const resolve = vi.fn(() => Promise.resolve(read));
    const mergeVariants = vi.fn(() => true);
    const targeted = createTargetedModelVariantDiscovery({
      resolve, environment: () => ({}), config: { cli: "fixture" }, instanceId: "devin",
      catalog: { mergeVariants }, agentDefault: "agent-default",
    });
    return { resolve, mergeVariants, targeted };
  };

  it("merges only confirmed reads, including a confirmed empty ladder", async () => {
    const confirmed = fixture({ state: "confirmed", variants: [] });
    await expect(confirmed.targeted.discover!("model")).resolves.toBe(true);
    expect(confirmed.mergeVariants).toHaveBeenCalledExactlyOnceWith("model", []);

    const unconfirmed = fixture({ state: "unconfirmed" });
    await expect(unconfirmed.targeted.discover!("model")).resolves.toBe(false);
    expect(unconfirmed.mergeVariants).not.toHaveBeenCalled();
  });

  it("invalidates an active read and never starts a queued one after disposal", async () => {
    let finish: ((read: AcpModelVariantRead) => void) | undefined;
    const resolve = vi.fn(() => new Promise<AcpModelVariantRead>((done) => { finish = done; }));
    const mergeVariants = vi.fn(() => true);
    const targeted = createTargetedModelVariantDiscovery({
      resolve, environment: () => ({}), config: { cli: "fixture" }, instanceId: "devin",
      catalog: { mergeVariants },
    });
    const active = targeted.discover!("first");
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    const queued = targeted.discover!("second");
    targeted.dispose();
    finish!({ state: "confirmed", variants: [{ id: "high", label: "High" }] });
    await expect(active).resolves.toBe(false);
    await expect(queued).resolves.toBe(false);
    expect(resolve).toHaveBeenCalledExactlyOnceWith({}, { cli: "fixture" }, "devin", "first");
    expect(mergeVariants).not.toHaveBeenCalled();
  });

  it("forwards computed allowEnv for the same environment snapshot to resolve", async () => {
    const env = { MY_PROVIDER_TOKEN: "secret", FAKE_PRIME_LOG: "/tmp/log" };
    const resolve = vi.fn(async () => ({ state: "confirmed", variants: [{ id: "high", label: "High" }] }) as AcpModelVariantRead);
    const mergeVariants = vi.fn(() => true);
    const targeted = createTargetedModelVariantDiscovery({
      resolve,
      environment: () => env,
      allowEnv: (snapshot) => Object.keys(snapshot),
      config: { cli: "fixture" },
      instanceId: "prime",
      catalog: { mergeVariants },
    });
    await expect(targeted.discover!("model")).resolves.toBe(true);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(env, { cli: "fixture" }, "prime", "model", ["MY_PROVIDER_TOKEN", "FAKE_PRIME_LOG"]);
    expect(mergeVariants).toHaveBeenCalledExactlyOnceWith("model", [{ id: "high", label: "High" }]);
  });
});
