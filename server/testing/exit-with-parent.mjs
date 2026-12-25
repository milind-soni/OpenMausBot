import { isMainThread } from "node:worker_threads";

const CHECK_MS = 1_000;
const SHUTDOWN_MS = 10_000;
const parent = process.ppid;

const parentGone = () => {
  if (process.ppid !== parent) return true;
  // Windows keeps reporting the parent's PID after it exits.
  try {
    process.kill(parent, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
};

if (isMainThread) {
  const watch = setInterval(() => {
    if (!parentGone()) return;
    clearInterval(watch);
    setTimeout(() => process.exit(1), SHUTDOWN_MS).unref();
    process.kill(process.pid, "SIGTERM");
  }, CHECK_MS);
  watch.unref();
}
