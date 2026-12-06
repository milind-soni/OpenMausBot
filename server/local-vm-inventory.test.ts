import { describe, expect, it, vi } from "vitest";

import {
  discoverExistingPerBotLocalVms,
  discoverExistingPoolLocalVms,
  freePerBotLocalVmSlot,
  LOCAL_VM_REPLACEABLE_AFTER_MS,
  localVmInventoryEntry,
  localVmReplaceable,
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
  const fixture = (desktops: Record<string, Desktop>, held: string[] = [], activity: Record<string, number> = {}) => {
    const removed: string[] = [];
    const byKey = new Map(Object.keys(desktops).map((id) => [perBotLocalVmTarget(id).key, id]));
    const idOf = (target: LocalVmTarget) => byKey.get(target.key)!;
    const deps = {
      status: vi.fn(async (target: LocalVmTarget) => desktops[idOf(target)]),
      held: (target: LocalVmTarget) => held.includes(idOf(target)),
      lastActivity: (target: LocalVmTarget) => activity[idOf(target)] ?? null,
      remove: vi.fn(async (target: LocalVmTarget) => { removed.push(idOf(target)); return true; }),
    };
    return { existing: Object.keys(desktops).map(vm), deps, removed };
  };
  const stopped = (at: string): Desktop => ({ container: "stopped", managed: true, stopped_at: at });
  const running: Desktop = { container: "running", managed: true, stopped_at: null };
  const now = Date.parse("2026-12-01T12:00:00Z");
  const idleFor = (minutes: number) => now - minutes * 60_000;

  it("removes nothing and reads no status while there is room", async () => {
    const { existing, deps, removed } = fixture({ a: stopped("2026-12-01T06:00:00Z") });

    expect(await freePerBotLocalVmSlot(existing, 2, deps)).toBe(1);
    expect(deps.status).not.toHaveBeenCalled();
    expect(removed).toEqual([]);
  });

  it("frees the slot of the desktop stopped longest ago", async () => {
    const { existing, deps, removed } = fixture({
      newer: stopped("2026-12-01T06:00:00Z"),
      older: stopped("2026-12-01T05:00:00Z"),
    });

    expect(await freePerBotLocalVmSlot(existing, 2, deps)).toBe(1);
    expect(removed).toEqual(["older"]);
  });

  it("never removes an unmanaged or held desktop", async () => {
    const { existing, deps, removed } = fixture({
      unmanaged: { container: "stopped", managed: false, stopped_at: "2026-12-01T01:00:00Z" },
      unmanagedRunning: { container: "running", managed: false, stopped_at: null },
      held: stopped("2026-12-01T02:00:00Z"),
      heldRunning: running,
    }, ["held", "heldRunning"], { unmanagedRunning: idleFor(600), heldRunning: idleFor(600) });

    expect(await freePerBotLocalVmSlot(existing, 4, deps, now)).toBe(4);
    expect(removed).toEqual([]);
    expect(deps.status).not.toHaveBeenCalledWith(perBotLocalVmTarget("held"));
    expect(deps.status).not.toHaveBeenCalledWith(perBotLocalVmTarget("heldRunning"));
  });

  it("removes a stopped desktop before any running one, however long that one has been idle", async () => {
    const { existing, deps, removed } = fixture({ idle: running, stopped: stopped("2026-12-01T11:59:00Z") }, [], { idle: idleFor(600) });

    expect(await freePerBotLocalVmSlot(existing, 2, deps, now)).toBe(1);
    expect(removed).toEqual(["stopped"]);
  });

  it("frees the slot of the running desktop idle longest when none is stopped", async () => {
    const { existing, deps, removed } = fixture({ recent: running, oldest: running, older: running }, [],
      { recent: idleFor(10), oldest: idleFor(300), older: idleFor(60) });

    expect(await freePerBotLocalVmSlot(existing, 3, deps, now)).toBe(2);
    expect(removed).toEqual(["oldest"]);
  });

  it("moves to the next running desktop when the one idle longest could not be removed", async () => {
    const { existing, deps, removed } = fixture({ oldest: running, older: running }, [], { oldest: idleFor(300), older: idleFor(60) });
    deps.remove.mockResolvedValueOnce(false);

    expect(await freePerBotLocalVmSlot(existing, 2, deps, now)).toBe(1);
    expect(removed).toEqual(["older"]);
  });

  it("never removes a running desktop with recent activity, as an open preview gives, or with none recorded", async () => {
    const { existing, deps, removed } = fixture({ previewed: running, unknown: running }, [],
      { previewed: now - LOCAL_VM_REPLACEABLE_AFTER_MS + 1 });

    expect(await freePerBotLocalVmSlot(existing, 2, deps, now)).toBe(2);
    expect(removed).toEqual([]);
  });

  it("counts a running desktop as idle once it has had no activity for the full quiet time", () => {
    expect(localVmReplaceable(running, now - LOCAL_VM_REPLACEABLE_AFTER_MS, now)).toBe(true);
    expect(localVmReplaceable(running, now - LOCAL_VM_REPLACEABLE_AFTER_MS + 1, now)).toBe(false);
    expect(localVmReplaceable({ container: "missing", managed: true }, idleFor(600), now)).toBe(false);
    expect(localVmReplaceable(null, idleFor(600), now)).toBe(false);
  });

  it("removes none when the limit was lowered below the desktops that exist", async () => {
    const { existing, deps, removed } = fixture({
      a: stopped("2026-12-01T03:00:00Z"),
      b: stopped("2026-12-01T01:00:00Z"),
      c: stopped("2026-12-01T02:00:00Z"),
    });

    expect(await freePerBotLocalVmSlot(existing, 2, deps)).toBe(3);
    expect(deps.status).not.toHaveBeenCalled();
    expect(removed).toEqual([]);
  });

  const attempted = (deps: ReturnType<typeof fixture>["deps"]) => deps.remove.mock.calls.map(([target]) => target.key);

  it("frees the slot with a newer desktop when the oldest changed or failed before removal", async () => {
    for (const fail of [false, new Error("rm failed")]) {
      const { existing, deps, removed } = fixture({ older: stopped("2026-12-01T01:00:00Z"), newer: stopped("2026-12-01T02:00:00Z") });
      if (fail) deps.remove.mockRejectedValueOnce(fail);
      else deps.remove.mockResolvedValueOnce(false);

      expect(await freePerBotLocalVmSlot(existing, 2, deps)).toBe(1);
      expect(attempted(deps)).toEqual([perBotLocalVmTarget("older").key, perBotLocalVmTarget("newer").key]);
      expect(removed).toEqual(["newer"]);
    }
  });

  it("keeps the slot taken when no desktop could be removed", async () => {
    const { existing, deps, removed } = fixture({ a: stopped("2026-12-01T01:00:00Z"), b: running }, [], { b: idleFor(600) });
    deps.remove.mockResolvedValue(false);

    expect(await freePerBotLocalVmSlot(existing, 2, deps, now)).toBe(2);
    expect(attempted(deps)).toEqual([perBotLocalVmTarget("a").key, perBotLocalVmTarget("b").key]);
    expect(removed).toEqual([]);
  });

  it("skips a desktop whose status cannot be read", async () => {
    const { existing, deps, removed } = fixture({ a: stopped("2026-12-01T01:00:00Z") });
    deps.status.mockRejectedValueOnce(new Error("inspect failed"));

    expect(await freePerBotLocalVmSlot(existing, 1, deps)).toBe(1);
    expect(removed).toEqual([]);
  });
});
