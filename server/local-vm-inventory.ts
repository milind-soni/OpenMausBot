import {
  containerComputerExists,
  perBotLocalVmTarget,
  poolLocalVmTarget,
  type ContainerComputerStatus,
  type LocalVmTarget,
  type Runtime,
} from "./container-computer.ts";

export type LocalVmDestination = "auto" | "cloud" | "vm" | "local" | "browser" | "off";

export interface LocalVmInventoryBot {
  id: string;
  name: string;
  computer?: Exclude<LocalVmDestination, "auto">;
}

export interface ExistingPerBotLocalVm {
  bot: LocalVmInventoryBot;
  target: LocalVmTarget;
}

export interface LocalVmInventoryEntry {
  botId: string;
  name: string;
  destination: LocalVmDestination;
  container: "running" | "stopped";
  managed: boolean;
  ready: boolean;
  problem: string | null;
  inUse: boolean;
}

/** Idle cleanup is destructive: a derived name alone is not ownership without OpenMausBot's verified labels. */
export function shouldArmLocalVmIdle(
  status: Pick<ContainerComputerStatus, "container" | "managed"> | null,
): boolean {
  return status?.container === "running" && status.managed;
}

/** Bot destination is deliberately irrelevant: a VM stays visible after its bot moves elsewhere. */
export async function discoverExistingPerBotLocalVms(
  bots: LocalVmInventoryBot[],
  runtime: Runtime,
  exists: (
    runtime: Runtime,
    target: LocalVmTarget,
  ) => Promise<boolean> = containerComputerExists,
): Promise<ExistingPerBotLocalVm[]> {
  const candidates = [...new Map(bots.map((bot) => {
    const target = perBotLocalVmTarget(bot.id);
    return [target.key, { bot, target }] as const;
  })).values()];
  const existing = await Promise.all(
    candidates.map(({ target }) => exists(runtime, target)),
  );
  return candidates.filter((_, index) => existing[index]);
}

/** A running desktop counts as idle only after this long without activity: an open Computer panel's preview counts as
 * activity at least every 30 seconds. */
export const LOCAL_VM_REPLACEABLE_AFTER_MS = 2 * 60_000;

type ReplaceableStatus = Pick<ContainerComputerStatus, "container" | "managed">;

/** Whether a desktop no one holds may be removed to free its slot: one with OpenMausBot's verified labels that is stopped,
 * or running with no activity this server recorded for `LOCAL_VM_REPLACEABLE_AFTER_MS`. A running desktop with no
 * recorded activity is not replaceable. */
export function localVmReplaceable(status: ReplaceableStatus | null, lastActivityAt: number | null, now: number): boolean {
  if (!status?.managed) return false;
  if (status.container === "stopped") return true;
  return status.container === "running" && lastActivityAt !== null && now - lastActivityAt >= LOCAL_VM_REPLACEABLE_AFTER_MS;
}

export interface PerBotLocalVmSlotDeps {
  status(target: LocalVmTarget): Promise<ReplaceableStatus & Pick<ContainerComputerStatus, "stopped_at">>;
  held(target: LocalVmTarget): boolean;
  /** When this server last saw activity on the desktop, in epoch milliseconds; null when it has none. */
  lastActivity(target: LocalVmTarget): number | null;
  remove(target: LocalVmTarget): Promise<boolean>;
}

/** Removal is destructive and cannot be undone: only a replaceable desktop that no turn, lease, person or lifecycle action
 * holds is ever removed, and only when removing one frees the slot. Stopped desktops go first, the one stopped longest
 * ago first, then running ones, the one idle longest first. A limit lowered below the desktops that exist stays the
 * person's to resolve. Returns how many desktops remain. */
export async function freePerBotLocalVmSlot(
  existing: ExistingPerBotLocalVm[],
  max: number,
  deps: PerBotLocalVmSlotDeps,
  now = Date.now(),
): Promise<number> {
  if (existing.length !== max) return existing.length;
  const unheld = existing.filter(({ target }) => !deps.held(target));
  const statuses = await Promise.all(unheld.map(({ target }) => deps.status(target).catch(() => null)));
  const stoppedAt = (at: string | null | undefined) => (at && Date.parse(at)) || Number.POSITIVE_INFINITY;
  const candidates = unheld
    .map(({ target }, index) => ({ target, status: statuses[index], lastActivityAt: deps.lastActivity(target) }))
    .filter(({ status, lastActivityAt }) => localVmReplaceable(status, lastActivityAt, now));
  const order = ({ status, lastActivityAt }: (typeof candidates)[number]) =>
    status?.container === "stopped" ? [0, stoppedAt(status.stopped_at)] : [1, lastActivityAt ?? 0];
  candidates.sort((a, b) => {
    const [groupA, atA] = order(a), [groupB, atB] = order(b);
    return groupA - groupB || atA - atB;
  });
  for (const { target } of candidates) {
    if (await deps.remove(target).catch(() => false)) return existing.length - 1;
  }
  return existing.length;
}

export async function discoverExistingPoolLocalVms(
  seatCount: number,
  runtime: Runtime,
  exists: (
    runtime: Runtime,
    target: LocalVmTarget,
  ) => Promise<boolean> = containerComputerExists,
): Promise<LocalVmTarget[]> {
  const seats = Math.max(1, Math.floor(seatCount));
  const targets = Array.from({ length: seats }, (_, seat) => poolLocalVmTarget(seat));
  const existing = await Promise.all(targets.map((target) => exists(runtime, target)));
  return targets.filter((_, index) => existing[index]);
}

/** An explicit allow-list: never viewer passwords or URLs, host paths, runtime commands or target hashes. */
export function localVmInventoryEntry(
  bot: LocalVmInventoryBot,
  status: ContainerComputerStatus,
  inUse: boolean,
): LocalVmInventoryEntry | null {
  if (status.container === "missing") return null;
  return {
    botId: bot.id,
    name: bot.name,
    destination: bot.computer ?? "auto",
    container: status.container,
    managed: status.managed,
    ready: status.ready,
    problem: status.problem,
    inUse,
  };
}
