import fs from "node:fs";
import path from "node:path";

export const ROUTINE_WAKE_POLL_MS = 60_000;
/** Kept after the last work ends, so back-to-back turns share one hold. */
export const ROUTINE_WAKE_GRACE_MS = 60_000;
/** The server posts this (server/bots-working.ts) when its first bot starts working and when its last one stops. */
export const WORK_CHANGED = "openmausbot:work-changed";

const RETRY_MS = 60_000;
const RETRY_MAX_MS = 10 * 60_000;
/** systemd-inhibit starts, then exits, where logind refuses it: a hold counts as taken once it has lasted this long. */
const TAKEN_MS = 5_000;

/** Keeps the system from idle-sleeping while letting the display turn off. */
export const ROUTINE_WAKE_BLOCKER = "prevent-app-suspension";

export function routineWakeDecision({ enabled, onBattery, status }) {
  if (!enabled) return { hold: false, reason: "off", at: null };
  if (!status || status.hold !== true) return { hold: false, reason: "idle", at: null };
  if (status.reason === "running") return { hold: true, reason: "running", at: null };
  if (onBattery) return { hold: false, reason: "battery", at: null };
  return { hold: true, reason: "due", at: typeof status.at === "number" ? status.at : null };
}

const settingsFile = (userData) => path.join(userData, "routine-wake.json");

export function routineWakeSettings(userData) {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(userData), "utf8"));
    return { keepAwake: parsed?.keepAwake !== false };
  } catch {
    return { keepAwake: true };
  }
}

export function rememberRoutineWake(userData, keepAwake) {
  const file = settingsFile(userData);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify({ keepAwake: keepAwake !== false }, null, 2));
    fs.renameSync(temporary, file);
  } catch {
    try {
      fs.unlinkSync(temporary);
    } catch {
    }
  }
}

/**
 * Holds the computer awake while bots work here, on any power, and for an automation due soon, on power only.
 *
 * `deps`:
 * - fetchStatus(): Promise<{hold, reason?, at?} | null> — the server's answer, null when unreachable
 * - isOnBattery(): boolean
 * - blocker: { start(type): id, stop(id), isStarted(id): boolean }
 * - settings(): { keepAwake: boolean }
 * - log(line)
 */
export function createRoutineWakeHold(deps) {
  const now = deps.now ?? (() => performance.now());
  let blockerId = null;
  let heldFor = null;
  let startedAt = 0;
  let failures = 0;
  let retryAt = 0;
  let timer = null;
  let graceTimer = null;
  let graceOver = false;
  let pollGeneration = 0;
  let asked = 0;
  let applied = 0;
  let last = { hold: false, reason: "idle", at: null };

  const holding = () => blockerId !== null && deps.blocker.isStarted(blockerId);

  /** Forgets a hold the computer refused or ended by itself, and sets when to ask again. */
  const dropLost = () => {
    if (blockerId === null || holding()) return;
    blockerId = null;
    failures++;
    retryAt = failures === 1 ? 0 : now() + Math.min(RETRY_MS * 2 ** (failures - 2), RETRY_MAX_MS);
  };

  const acquire = (decision) => {
    dropLost();
    if (holding()) {
      if (now() - startedAt >= TAKEN_MS) failures = 0;
      return;
    }
    if (failures > 0 && now() < retryAt) return;
    blockerId = deps.blocker.start(ROUTINE_WAKE_BLOCKER);
    startedAt = now();
    if (failures === 0) deps.log?.(`routine wake: requested an awake hold (${decision.reason}${decision.at ? ` at ${new Date(decision.at).toISOString()}` : ""})`);
  };

  const release = (reason) => {
    dropLost();
    if (blockerId === null) return;
    deps.blocker.stop(blockerId);
    blockerId = null;
    deps.log?.(`routine wake: released (${reason})`);
  };

  const endGrace = () => {
    clearTimeout(graceTimer);
    graceTimer = null;
    graceOver = false;
  };

  const apply = (decision) => {
    if (decision.hold) {
      endGrace();
      heldFor = decision.reason;
      acquire(decision);
      last = decision;
      return;
    }
    const lingers = decision.reason === "idle" || (decision.reason === "battery" && heldFor === "running");
    if (holding() && lingers && !graceOver) {
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          graceOver = true;
          void poll();
        }, deps.graceMs ?? ROUTINE_WAKE_GRACE_MS);
        graceTimer.unref?.();
      }
      last = { hold: true, reason: "finishing", at: null };
      return;
    }
    endGrace();
    release(decision.reason);
    last = decision;
  };

  const poll = async () => {
    const generation = pollGeneration;
    const order = ++asked;
    const status = await Promise.resolve()
      .then(() => deps.fetchStatus())
      .catch(() => null);
    if (generation !== pollGeneration || order < applied) return state();
    applied = order;
    apply(routineWakeDecision({ enabled: deps.settings().keepAwake, onBattery: deps.isOnBattery(), status }));
    return state();
  };

  const state = () => ({ ...last, keepAwake: deps.settings().keepAwake, onBattery: deps.isOnBattery() });

  return {
    start() {
      if (timer) return;
      void poll();
      timer = setInterval(() => void poll(), deps.pollMs ?? ROUTINE_WAKE_POLL_MS);
      timer.unref?.();
    },
    stop() {
      pollGeneration++;
      if (timer) clearInterval(timer);
      timer = null;
      failures = 0;
      apply({ hold: false, reason: "stopped", at: null });
    },
    /** A private message from the server; true when it was this one. */
    receive(message) {
      if (message?.type !== WORK_CHANGED) return false;
      if (timer) void poll();
      return true;
    },
    poll,
    state,
    holding,
  };
}
