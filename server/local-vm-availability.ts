import type { ContainerComputerStatus } from "./container-computer.ts";

const DESKTOP_WAIT_MS = 90_000;
const DESKTOP_POLL_MS = 2_000;

export function canProbeLocalVmDesktop(status: ContainerComputerStatus): boolean {
  // Kubernetes uses cluster networking; Docker/Podman require loopback.
  const networkOk = status.runtime === "kubernetes" ? status.network === "cluster" : status.network === "loopback";
  return status.container === "running" && status.imageMatches && status.managed &&
    networkOk && status.security === "hardened" && status.persistence === "durable";
}

function canWaitForLocalVm(status: ContainerComputerStatus): boolean {
  return canProbeLocalVmDesktop(status) ||
    (status.runtime === "kubernetes" && status.problem === "Kubernetes Computer is provisioning");
}

export async function waitForLocalVmDesktop(
  status: ContainerComputerStatus,
  probe: () => Promise<ContainerComputerStatus>,
  isCurrent: () => boolean,
): Promise<ContainerComputerStatus> {
  const deadline = Date.now() + DESKTOP_WAIT_MS;
  while (isCurrent() && !status.ready && status.image && canWaitForLocalVm(status)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ...status, problem: `Timed out waiting for the Local VM desktop. ${status.problem ?? ""}`.trim() };
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(remaining, DESKTOP_POLL_MS)));
    if (!isCurrent()) break;
    if (Date.now() < deadline) status = await probe();
  }
  return status;
}

// Whether this server can give a bot a Local VM: a supported container runtime is installed on the host. A runtime
// whose daemon is down still counts, since a turn that needs the VM starts a stopped Podman machine itself. The answer
// is kept, so the tools a conversation is listed do not change from turn to turn; while it is "no" it is read again at
// most once a minute, so a runtime installed later shows up without a restart.
export interface LocalVmRuntimeStatus {
  available?: readonly string[];
  daemonUp?: boolean;
}

const RECHECK_MS = 60_000;

/** The first check starts at once, so the answer is known before the first turn lists its tools. */
export function createLocalVmAvailability(probe: () => Promise<LocalVmRuntimeStatus>, now: () => number = Date.now) {
  let usable = true;
  let checkedAt = 0;
  let checking = false;
  const check = () => {
    if (checking) return;
    checking = true;
    checkedAt = now();
    void probe()
      .then((status) => {
        const available = Array.isArray(status?.available) ? status.available : null;
        if (available) usable = available.length > 0;
      })
      .catch(() => {})
      .finally(() => { checking = false; });
  };
  check();
  return {
    available: () => {
      if (!usable && now() - checkedAt >= RECHECK_MS) check();
      return usable;
    },
  };
}
