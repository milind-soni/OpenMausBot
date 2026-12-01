import type { AppConfig } from "../config.ts";
import { containerComputerAction, containerComputerStatus, type LocalVmTarget, type Runtime } from "../container-computer.ts";
import { discoverExistingPerBotLocalVms, reclaimStoppedPerBotLocalVms, type LocalVmInventoryBot } from "../local-vm-inventory.ts";
import { keepFirefoxProfileBeforeRemove } from "../local-vm-profiles.ts";
import { localVmMaxInstances, perBotLocalVmLimitProblem } from "../local-vm-settings.ts";

export interface PerBotLocalVmRoomDeps {
  cfg(): AppConfig;
  bots(): LocalVmInventoryBot[];
  lifecycleBusy: Set<string>;
  /** A turn, lease, person in control, setup action or "keep running" setting on this desktop. */
  held(target: LocalVmTarget): boolean;
  removed(target: LocalVmTarget): void;
}

export function createPerBotLocalVmRoom(deps: PerBotLocalVmRoomDeps) {
  const held = (target: LocalVmTarget) => deps.lifecycleBusy.has(target.key) || deps.held(target);

  async function removeStopped(target: LocalVmTarget): Promise<boolean> {
    if (held(target)) return false;
    deps.lifecycleBusy.add(target.key);
    try {
      const before = await containerComputerStatus(undefined, undefined, target, { probeDesktop: false });
      if (before.container !== "stopped" || !before.managed) return false;
      await keepFirefoxProfileBeforeRemove(target, before, () => containerComputerAction("stop", undefined, undefined, target));
      await containerComputerAction("remove", undefined, undefined, target);
    } finally {
      deps.lifecycleBusy.delete(target.key);
    }
    deps.removed(target);
    return true;
  }

  return {
    async count(runtime: Runtime): Promise<number> {
      return (await discoverExistingPerBotLocalVms(deps.bots(), runtime)).length;
    },
    /** Call only while holding the provisioning fence: it may remove another bot's stopped desktop to make room. */
    async problem(runtime: Runtime): Promise<string | null> {
      const remaining = await reclaimStoppedPerBotLocalVms(await discoverExistingPerBotLocalVms(deps.bots(), runtime), localVmMaxInstances(deps.cfg()), {
        status: (target) => containerComputerStatus(undefined, undefined, target, { probeDesktop: false }),
        held,
        remove: removeStopped,
      });
      return perBotLocalVmLimitProblem(deps.cfg(), remaining);
    },
  };
}
