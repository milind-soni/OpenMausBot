import { expect, it, vi } from "vitest";
import { ProviderRegistry } from "../harness/registry.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { claudeRefreshHooks } from "./status.ts";

it("updates the recovered engine's stored readiness without resuming parked messages", async () => {
  let authenticated = false;
  const fake = makeFakeDriver({ get answer() { return { state: "available" as const, authenticated }; } });
  const registry = new ProviderRegistry([fake.driver]);
  await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
  await registry.describe();
  expect(registry.lastSnapshot("a")?.authenticated).toBe(false);
  const resume = vi.fn();
  registry.onSignedIn(resume);
  const forgetAuthentication = vi.fn(() => { authenticated = true; });
  Object.assign(registry.get("a")!, { forgetAuthentication });
  const signedIn = vi.fn(() => true);
  await claudeRefreshHooks(registry, { signedIn }).renewed("a", 123);
  expect(signedIn).toHaveBeenCalledWith("a", 123);
  expect(forgetAuthentication).toHaveBeenCalledOnce();
  expect(registry.lastSnapshot("a")?.authenticated).toBe(true);
  expect(registry.lastSnapshot("b")?.authenticated).toBe(false);
  expect(resume).not.toHaveBeenCalled();
});

it("leaves readiness alone when a newer sign-out supersedes the check", async () => {
  const refreshAfterRenewal = vi.fn();
  const hooks = claudeRefreshHooks({ get: () => null, refreshAfterRenewal }, { signedIn: () => false });
  await hooks.renewed("a", 123);
  expect(refreshAfterRenewal).not.toHaveBeenCalled();
});
