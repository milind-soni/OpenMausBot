import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

/** Keep this computer awake applies while something can reach it: the phone link is running without an error, or the
 * person's other computers may open it over Tailscale. */
export function reachableForKeepAwake(state, share) {
  return (state?.enabled === true && !state.error) || share?.on === true;
}

const SYSTEMD_INHIBIT = "/usr/bin/systemd-inhibit";

/** On Linux, Electron's "prevent-app-suspension" blocker also suspends the X screen saver and DPMS for the whole seat
 * (#8817), so hold sleep with a logind inhibitor instead and let the display blank. Each hold is a systemd-inhibit
 * child wrapping `cat`; closing its stdin ends the child and releases the lock. Without systemd-inhibit (no systemd),
 * fall back to Electron's blocker. */
export function createKeepAwakeBlocker({ electronBlocker, platform = process.platform, launch = spawn, exists = existsSync, log = () => {} }) {
  if (platform !== "linux") return electronBlocker;
  if (!exists(SYSTEMD_INHIBIT)) {
    log("keep awake: systemd-inhibit not found, using Electron's power save blocker");
    return electronBlocker;
  }

  const holds = new Map();
  let nextId = 1;
  return {
    start() {
      const id = nextId++;
      let child;
      try {
        child = launch(SYSTEMD_INHIBIT, [
          "--what=sleep", "--mode=block", "--who=OpenMausBot", "--why=Keep this computer awake",
          "--no-ask-password", "--", "/usr/bin/cat",
        ], { stdio: ["pipe", "ignore", "ignore"] });
      } catch (error) {
        log(`keep awake: systemd-inhibit failed: ${error.message}`);
        return id;
      }

      holds.set(id, child);
      const fail = (reason) => {
        if (!holds.delete(id)) return;
        child.stdin.destroy();
        log(`keep awake: systemd-inhibit failed: ${reason}`);
      };
      child.once("error", (error) => fail(error.message));
      child.once("exit", (code, signal) => fail(signal ? `signal ${signal}` : `exit code ${code}`));
      child.stdin.on("error", (error) => fail(error.message));
      return id;
    },
    isStarted: (id) => holds.has(id),
    stop(id) {
      const child = holds.get(id);
      if (!child) return;
      holds.delete(id);
      child.stdin.end();
    },
  };
}

export function createCompanionKeepAwake(blocker) {
  let blockerId = null;
  return (reachable, keepAwake) => {
    const hold = reachable && keepAwake;
    const started = blockerId !== null && blocker.isStarted(blockerId);
    if (hold && !started) blockerId = blocker.start("prevent-app-suspension");
    if (!hold) {
      if (started) blocker.stop(blockerId);
      blockerId = null;
    }
  };
}
