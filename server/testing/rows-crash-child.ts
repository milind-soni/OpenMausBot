// A child process for server/registry-rows-faults.test.ts: opens the Store on OMB_DATA_DIR, starts the thread rows, and
// kills itself (SIGKILL) just before a row COMMIT: after a JSON rename ("save") or inside the first backfill ("backfill").
const { Store } = await import("../store.ts");
const { activeThreadRows } = await import("../registry-dual.ts");
const { rowFaults } = await import("../registry-rows.ts");
const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
const mode = process.argv[2];
const store = new Store(selection);
if (mode === "backfill") {
  rowFaults.beforeCommit = () => process.kill(process.pid, "SIGKILL");
  activeThreadRows()!.start();
} else {
  activeThreadRows()!.start();
  const bot = store.bots[0]!;
  rowFaults.beforeCommit = () => process.kill(process.pid, "SIGKILL");
  store.renameTask(bot.id, bot.tasks![0]!.threadId, "Renamed just before the crash");
}
console.log("not killed");
