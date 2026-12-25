// CI runs test files side by side on vitest's workers, and a suite's ports are only probed, never reserved. So a port's
// low bits name the worker that may use it: two workers never pick the same port, whatever range each asks for. Two
// slots each, because a harness also listens one above its own port. Outside a worker a port stays as it was picked.
const SLOTS = 32;

// On a Boat VM the Linux shards run side by side as lanes of one machine (scripts/ci-linux-lanes.mjs), each with
// workers 1..n of its own: OMB_TEST_WORKER_BASE numbers a lane's workers after every lane before it, and the slots
// widen so that all of them (8 shards of 4, the evals and the packaged server) fit. A lane's command outside a worker
// (`pnpm eval`) counts as its first worker: a lane runs its commands one after another.
const LANE_SLOTS = 128;

export function forWorker(
  port: number,
  poolId: string | undefined = process.env.VITEST_POOL_ID,
  laneBase: string | undefined = process.env.OMB_TEST_WORKER_BASE,
): number {
  const base = laneBase === undefined || laneBase === "" ? NaN : Number(laneBase);
  const inLane = Number.isSafeInteger(base) && base >= 0;
  const pool = Number(poolId);
  const id = Number.isSafeInteger(pool) && pool >= 1 ? pool : inLane ? 1 : 0;
  if (id < 1) return port;
  const slots = inLane ? LANE_SLOTS : SLOTS;
  return port - (port % slots) + ((inLane ? base + id - 1 : id - 1) % (slots / 2)) * 2;
}

/** Linux lends the ports from here up to outgoing connections, so one a suite picks there may be taken. */
const LENT_FROM = 32_768;

/** A random port of this worker in `from`..`from + span`, for a suite that has no time to probe. */
export function workerPort(from: number, span: number): number {
  if (from + span > LENT_FROM) throw new Error(`pick test ports below ${LENT_FROM}, not up to ${from + span}`);
  return forWorker(from + Math.floor(Math.random() * span));
}
