import { describe, expect, it, vi } from "vitest";

import {
  discoverExistingPerBotLocalVms,
  discoverExistingPoolLocalVms,
  localVmInventoryEntry,
  reclaimStoppedPerBotLocalVms,
  shouldArmLocalVmIdle,
  type ExistingPerBotLocalVm,
} from "./local-vm-inventory.ts";
import {
  perBotLocalVmTarget,
  poolLocalVmTarget,
  type ContainerComputerStatus,
  type LocalVmTarget,
} from "./container-computer.ts";

describe("Local VM inventory", () => {
  it("finds existing VMs even after their bots move away from Local VM", async () => {
    const bots = [
      { id: "vm", name: "VM bot", computer: "vm" as const },
      { id: "cloud", name: "Cloud bot", computer: "cloud" as const },
      { id: "off", name: "Off bot", computer: "off" as const },
      { id: "auto", name: "Auto bot" },
    ];
    const existingNames = new Set([
      perBotLocalVmTarget("cloud").containerName,
      perBotLocalVmTarget("off").containerName,
    ]);
    const exists = vi.fn(async (_runtime, target) => existingNames.has(target.containerName));

    const found = await discoverExistingPerBotLocalVms(bots, "docker", exists);

    expect(found.map(({ bot }) => bot.id)).toEqual(["cloud", "off"]);
    expect(exists).toHaveBeenCalledTimes(4);
  });

  it("publishes only the safe allow-listed fields and omits missing VMs", () => {
    const status = {
      container: "running",
      managed: true,
      ready: true,
      problem: null,
      viewer_url: "http://127.0.0.1:5000/vnc.html#password=secret",
      workspace_path: "/Users/person/.openmausbot/vm-homes/private",
      commands: { remove: "docker rm private-container" },
    } as unknown as ContainerComputerStatus;

    const entry = localVmInventoryEntry(
      { id: "bot-1", name: "Research", computer: "cloud" },
      status,
      true,
    );

    expect(entry).toEqual({
      botId: "bot-1",
      name: "Research",
      destination: "cloud",
      container: "running",
      managed: true,
      ready: true,
      problem: null,
      inUse: true,
    });
    expect(JSON.stringify(entry)).not.toMatch(/secret|workspace|command|target/i);
    expect(localVmInventoryEntry(
      { id: "bot-2", name: "Missing" },
      { ...status, container: "missing" } as ContainerComputerStatus,
      false,
    )).toBeNull();
  });

  it("arms idle cleanup only for a running container with verified ownership", () => {
    expect(shouldArmLocalVmIdle({ container: "running", managed: true })).toBe(true);
    expect(shouldArmLocalVmIdle({ container: "running", managed: false })).toBe(false);
    expect(shouldArmLocalVmIdle({ container: "stopped", managed: true })).toBe(false);
    expect(shouldArmLocalVmIdle(null)).toBe(false);
  });

  it("discovers pool seats by container name across the whole seat range", async () => {
    const existingNames = new Set([poolLocalVmTarget(0).containerName]);
    const exists = vi.fn(async (_runtime, target) => existingNames.has(target.containerName));

    const found = await discoverExistingPoolLocalVms(3, "docker", exists);

    expect(found).toEqual([poolLocalVmTarget(0)]);
    expect(exists).toHaveBeenCalledTimes(3);
  });

  it("clamps a nonsensical pool seat count to at least one probe", async () => {
    const exists = vi.fn(async () => false);

    const found = await discoverExistingPoolLocalVms(0, "docker", exists);

    expect(found).toEqual([]);
    expect(exists).toHaveBeenCalledTimes(1);
  });
});

describe("reclaiming a per-bot desktop slot", () => {
  type Desktop = Pick<ContainerComputerStatus, "container" | "managed" | "stopped_at">;
  const vm = (id: string): ExistingPerBotLocalVm => ({ bot: { id, name: id }, target: perBotLocalVmTarget(id) });
  const fixture = (desktops: Record<string, Desktop>, held: string[] = []) => {
    const removed: string[] = [];
    const byKey = new Map(Object.keys(desktops).map((id) => [perBotLocalVmTarget(id).key, id]));
    const idOf = (target: LocalVmTarget) => byKey.get(target.key)!;
    const deps = {
      status: vi.fn(async (target: LocalVmTarget) => desktops[idOf(target)]),
      held: (target: LocalVmTarget) => held.includes(idOf(target)),
      remove: vi.fn(async (target: LocalVmTarget) => { removed.push(idOf(target)); return true; }),
    };
    return { existing: Object.keys(desktops).map(vm), deps, removed };
  };
  const stopped = (at: string): Desktop => ({ container: "stopped", managed: true, stopped_at: at });

  it("removes nothing and reads no status while there is room", async () => {
    const { existing, deps, removed } = fixture({ a: stopped("2026-12-01T06:00:00Z") });

    expect(await reclaimStoppedPerBotLocalVms(existing, 2, deps)).toBe(1);
    expect(deps.status).not.toHaveBeenCalled();
    expect(removed).toEqual([]);
  });

  it("frees the slot of the desktop stopped longest ago", async () => {
    const { existing, deps, removed } = fixture({
      newer: stopped("2026-12-01T06:00:00Z"),
      older: stopped("2026-12-01T05:00:00Z"),
    });

    expect(await reclaimStoppedPerBotLocalVms(existing, 2, deps)).toBe(1);
    expect(removed).toEqual(["older"]);
  });

  it("never removes a running, unmanaged or held desktop", async () => {
    const { existing, deps, removed } = fixture({
      running: { container: "running", managed: true, stopped_at: null },
      unmanaged: { container: "stopped", managed: false, stopped_at: "2026-12-01T01:00:00Z" },
      held: stopped("2026-12-01T02:00:00Z"),
    }, ["held"]);

    expect(await reclaimStoppedPerBotLocalVms(existing, 3, deps)).toBe(3);
    expect(removed).toEqual([]);
    expect(deps.status).not.toHaveBeenCalledWith(perBotLocalVmTarget("held"));
  });

  it("removes none when too few are reclaimable to get under a lowered limit", async () => {
    const { existing, deps, removed } = fixture({
      a: stopped("2026-12-01T01:00:00Z"),
      b: { container: "running", managed: true, stopped_at: null },
      c: stopped("2026-12-01T02:00:00Z"),
    });

    expect(await reclaimStoppedPerBotLocalVms(existing, 1, deps)).toBe(3);
    expect(removed).toEqual([]);
  });

  it("removes enough to get under a lowered limit", async () => {
    const { existing, deps, removed } = fixture({
      a: stopped("2026-12-01T03:00:00Z"),
      b: stopped("2026-12-01T01:00:00Z"),
      c: stopped("2026-12-01T02:00:00Z"),
    });

    expect(await reclaimStoppedPerBotLocalVms(existing, 2, deps)).toBe(1);
    expect(removed).toEqual(["b", "c"]);
  });

  const attempted = (deps: ReturnType<typeof fixture>["deps"]) => deps.remove.mock.calls.map(([target]) => target.key);

  it("frees the slot with a newer desktop when the oldest changed or failed before removal", async () => {
    for (const fail of [false, new Error("rm failed")]) {
      const { existing, deps, removed } = fixture({ older: stopped("2026-12-01T01:00:00Z"), newer: stopped("2026-12-01T02:00:00Z") });
      if (fail) deps.remove.mockRejectedValueOnce(fail);
      else deps.remove.mockResolvedValueOnce(false);

      expect(await reclaimStoppedPerBotLocalVms(existing, 2, deps)).toBe(1);
      expect(attempted(deps)).toEqual([perBotLocalVmTarget("older").key, perBotLocalVmTarget("newer").key]);
      expect(removed).toEqual(["newer"]);
    }
  });

  it("stops removing once the remaining desktops cannot free the slot", async () => {
    const { existing, deps, removed } = fixture({
      a: stopped("2026-12-01T01:00:00Z"),
      b: { container: "running", managed: true, stopped_at: null },
      c: stopped("2026-12-01T02:00:00Z"),
    });
    deps.remove.mockResolvedValueOnce(false);

    expect(await reclaimStoppedPerBotLocalVms(existing, 2, deps)).toBe(3);
    expect(attempted(deps)).toEqual([perBotLocalVmTarget("a").key]);
    expect(removed).toEqual([]);
  });

  it("skips a desktop whose status cannot be read", async () => {
    const { existing, deps, removed } = fixture({ a: stopped("2026-12-01T01:00:00Z") });
    deps.status.mockRejectedValueOnce(new Error("inspect failed"));

    expect(await reclaimStoppedPerBotLocalVms(existing, 1, deps)).toBe(1);
    expect(removed).toEqual([]);
  });
});
