import { expect, it } from "vitest";
import manifest from "./local-vm-discovery.json" with { type: "json" };
import { vmDiscovery } from "./local-vm-discovery.ts";

it("pins discovery to the packaged VM server and checks both responses", () => {
  const version = manifest.initialize.serverInfo.version;
  expect(() => vmDiscovery(version + "-other")).toThrow(/version mismatch/);
  const discovery = vmDiscovery(version);
  expect(discovery.matches("initialize", structuredClone(manifest.initialize))).toBe(true);
  expect(discovery.matches("list", structuredClone(manifest.list))).toBe(true);
  expect(discovery.matches("list", { tools: [] })).toBe(false);
  expect(discovery.matches("initialize", manifest.list)).toBe(false);
});
