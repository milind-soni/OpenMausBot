// The fixed names, states and limits of managed cloud computers (boat.ts reads them; nothing here does any work).

export const READY = new Set(["idle", "ready", "running"]);
export const SLEEPING_BOAT_STATES = new Set(["archived", "archiving"]);
/** Never usable again: `cancelled` is a create that got no machine; its GET answers 404 next. */
export const TERMINAL = new Set(["error", "cancelled"]);
export const DEFAULT_BOAT_TTL_SECONDS = 8 * 60 * 60;
export const TRIAL_BOAT_TTL_SECONDS = 2 * 60 * 60;
export const BOAT_CREATE_IN_PROGRESS_RETRY_DELAYS_MS = [250, 750, 1_500] as const;
export const BOAT_DELETE_OPERATION_POLL_DELAYS_MS = [0, 100, 250, 500, 1_000, 2_000] as const;
export const BOAT_INVENTORY_PAGE_SIZE = 200;
// Bounded: a broken or adversarial cursor must not hold Settings open.
export const MAX_BOAT_INVENTORY_PAGES = 10;
export const LEGACY_MANAGED_BOAT_NAME = /^ogb-[a-z0-9]{1,8}-[a-f0-9]{6}$/;
export const SCOPED_MANAGED_BOAT_NAME = /^ogb-[a-f0-9]{12}-[a-z0-9]{1,8}-[a-f0-9]{6}$/; /** Set aside (boat-set-aside.ts): this installation's, no bot's. */ export const SET_ASIDE_BOAT_NAME = /^ogb-[a-f0-9]{12}-[a-z0-9]{1,8}-[a-f0-9]{6}-set-aside-\d{4}-\d{2}-\d{2}(?:-\d{6})?$/; // A take-back's adds the time (boat-set-aside.ts).
export const BOAT_ID = /^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/;
/** Sandbox.state in v1, plus OpenMausBot's own `removing` for a sandbox whose deletion is under way. */
export const BOAT_STATES = new Set([
  "init", "provisioning", "provisioned", "cloning", "ready", "idle", "running", "archiving", "archived", "error", "cancelled", "removing",
]);
