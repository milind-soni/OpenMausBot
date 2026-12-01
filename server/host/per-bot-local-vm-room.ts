import type { AppConfig } from "../config.ts";
import { containerComputerAction, containerComputerStatus, type LocalVmTarget, type Runtime } from "../container-computer.ts";
import { discoverExistingPerBotLocalVms, freePerBotLocalVmSlot, localVmReplaceable, type LocalVmInventoryBot } from "../local-vm-inventory.ts";
import { keepFirefoxProfileBeforeRemove } from "../local-vm-profiles.ts";
import { localVmMaxInstances, perBotLocalVmLimitProblem } from "../local-vm-settings.ts";

export interface PerBotLocalVmRoomDeps {
  cfg(): AppConfig;
  bots(): LocalVmInventoryBot[];
  lifecycleBusy: Set<string>;
  /** A turn, lease, person in control, open viewer, setup action or "keep running" setting on this desktop. */
  held(target: LocalVmTarget): boolean;
  /** When this server last saw activity on the desktop, in epoch milliseconds; null when it has none. */
  lastActivity(target: LocalVmTarget): number | null;
  removed(target: LocalVmTarget): void;
}

export function createPerBotLocalVmRoom(deps: PerBotLocalVmRoomDeps) {
  const held = (target: LocalVmTarget) => deps.lifecycleBusy.has(target.key) || deps.held(target);

  async function removeToFreeSlot(target: LocalVmTarget, isCurrent: () => boolean): Promise<boolean> {
    if (held(target) || !isCurrent()) return false;
    deps.lifecycleBusy.add(target.key);
    try {
      const lastActivityAt = deps.lastActivity(target);
      const before = await containerComputerStatus(undefined, undefined, target, { probeDesktop: false });
      if (!localVmReplaceable(before, lastActivityAt, Date.now())) return false;
      const unheld = () => !deps.held(target) && isCurrent() && deps.lastActivity(target) === lastActivityAt;
      if (!unheld()) return false;
      await keepFirefoxProfileBeforeRemove(target, before, () => containerComputerAction("stop", undefined, undefined, target, undefined, unheld));
      if (!unheld()) return false;
      await containerComputerAction("remove", undefined, undefined, target, undefined, unheld);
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
    /** Call only while holding the provisioning fence, and only for a create the runtime will accept: it may remove another
     * bot's stopped or idle desktop to make room. Nothing is removed once `isCurrent` turns false. */
    async problem(runtime: Runtime, isCurrent: () => boolean): Promise<string | null> {
      const remaining = await freePerBotLocalVmSlot(await discoverExistingPerBotLocalVms(deps.bots(), runtime), localVmMaxInstances(deps.cfg()), {
        status: (target) => containerComputerStatus(undefined, undefined, target, { probeDesktop: false }),
        held,
        lastActivity: deps.lastActivity,
        remove: (target) => removeToFreeSlot(target, isCurrent),
      });
      return perBotLocalVmLimitProblem(deps.cfg(), remaining);
    },
  };
}
